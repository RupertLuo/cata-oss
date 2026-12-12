from __future__ import annotations

import hashlib
import io
import json
import os
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path


from scripts.funasr_release import (
    ReleaseValidationError,
    build_manifest,
    verify_archive,
    verify_package_tree,
    verify_zip_archive,
)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class FunAsrManifestTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self._temporary_directory.cleanup)
        self.root = Path(self._temporary_directory.name)
        self.package = self.root / "funasr-portable-mac-arm64"
        (self.package / "lib").mkdir(parents=True)
        (self.package / "licenses").mkdir()

        for executable in ("funasr", "funasr-nano-sidecar"):
            path = self.package / executable
            path.write_bytes(f"{executable}-binary".encode())
            path.chmod(0o755)
        (self.package / "config.json").write_text("{}\n", encoding="utf-8")
        (self.package / "lib" / "libfunasr.dylib").write_bytes(b"dylib")
        (self.package / "licenses" / "FunASR-LICENSE.txt").write_text(
            "license\n", encoding="utf-8"
        )
        self.archive = self.root / "funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz"
        self.archive.write_bytes(b"archive")

    def test_build_manifest_inventories_the_complete_package(self) -> None:
        manifest = build_manifest(
            package_root=self.package,
            archive=self.archive,
            version="0.1.0-rc.2",
            source_commit="a" * 40,
            platform="darwin-arm64",
        )

        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["version"], "0.1.0-rc.2")
        self.assertEqual(manifest["source_commit"], "a" * 40)
        self.assertEqual(manifest["platform"], "darwin-arm64")
        self.assertEqual(manifest["package_root"], self.package.name)
        self.assertEqual(manifest["archive"]["name"], self.archive.name)
        self.assertEqual(manifest["archive"]["bytes"], self.archive.stat().st_size)
        self.assertEqual(manifest["archive"]["sha256"], _sha256(self.archive))
        paths = [entry["path"] for entry in manifest["files"]]
        self.assertEqual(paths, sorted(paths, key=str.casefold))
        self.assertFalse(any(path.startswith("models/") for path in paths))
        for entry in manifest["files"]:
            path = self.package / entry["path"]
            self.assertEqual(entry["bytes"], path.stat().st_size)
            self.assertEqual(entry["sha256"], _sha256(path))

    def test_missing_required_file_is_rejected(self) -> None:
        (self.package / "funasr-nano-sidecar").unlink()

        with self.assertRaisesRegex(ReleaseValidationError, "funasr-nano-sidecar"):
            verify_package_tree(self.package, "darwin-arm64")

    def test_bundled_models_are_rejected(self) -> None:
        model = self.package / "models" / "nano" / "model.onnx"
        model.parent.mkdir(parents=True)
        model.write_bytes(b"model")

        with self.assertRaisesRegex(ReleaseValidationError, "must not bundle models"):
            verify_package_tree(self.package, "darwin-arm64")

    def test_unknown_platform_is_rejected(self) -> None:
        with self.assertRaisesRegex(ReleaseValidationError, "expected one of"):
            verify_package_tree(self.package, "linux-x64")

    def test_read_only_macos_regular_file_is_rejected(self) -> None:
        library = self.package / "lib" / "libfunasr.dylib"
        library.chmod(0o444)

        with self.assertRaisesRegex(ReleaseValidationError, "owner-writable"):
            verify_package_tree(self.package, "darwin-arm64")


class FunAsrArchiveTests(FunAsrManifestTests):
    def _write_archive(self, extra_members: list[tarfile.TarInfo] | None = None) -> None:
        with tarfile.open(self.archive, "w:gz") as archive:
            archive.add(self.package, arcname=self.package.name)
            for member in extra_members or []:
                payload = b"extra" if member.isreg() else None
                if payload is not None:
                    member.size = len(payload)
                    archive.addfile(member, io.BytesIO(payload))
                else:
                    archive.addfile(member)

    def _manifest(self) -> dict:
        return build_manifest(
            package_root=self.package,
            archive=self.archive,
            version="0.1.0-rc.2",
            source_commit="b" * 40,
            platform="darwin-arm64",
        )

    def test_verified_archive_round_trip(self) -> None:
        self._write_archive()
        verify_archive(archive=self.archive, manifest=self._manifest())

    def test_absolute_entry_is_rejected(self) -> None:
        self._write_archive([tarfile.TarInfo("/tmp/escape")])
        with self.assertRaisesRegex(ReleaseValidationError, "unsafe archive member"):
            verify_archive(archive=self.archive, manifest=self._manifest())

    def test_parent_traversal_is_rejected(self) -> None:
        self._write_archive([tarfile.TarInfo(f"{self.package.name}/../escape")])
        with self.assertRaisesRegex(ReleaseValidationError, "unsafe archive member"):
            verify_archive(archive=self.archive, manifest=self._manifest())

    def test_escaping_symlink_is_rejected(self) -> None:
        symlink = tarfile.TarInfo(f"{self.package.name}/lib/escape.dylib")
        symlink.type = tarfile.SYMTYPE
        symlink.linkname = "../../../outside"
        self._write_archive([symlink])
        with self.assertRaisesRegex(ReleaseValidationError, "unsafe archive link"):
            verify_archive(archive=self.archive, manifest=self._manifest())

    def test_multiple_package_roots_are_rejected(self) -> None:
        self._write_archive([tarfile.TarInfo("other-root/file")])
        with self.assertRaisesRegex(ReleaseValidationError, "package root"):
            verify_archive(archive=self.archive, manifest=self._manifest())

    def test_archive_size_mismatch_is_rejected(self) -> None:
        self._write_archive()
        manifest = self._manifest()
        manifest["archive"]["bytes"] += 1
        with self.assertRaisesRegex(ReleaseValidationError, "archive length mismatch"):
            verify_archive(archive=self.archive, manifest=manifest)

    def test_archive_hash_mismatch_is_rejected(self) -> None:
        self._write_archive()
        manifest = self._manifest()
        manifest["archive"]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ReleaseValidationError, "archive hash mismatch"):
            verify_archive(archive=self.archive, manifest=manifest)


class MacPackagingScriptTests(unittest.TestCase):
    def test_formal_runner_prepares_the_login_keychain_before_packaging(self) -> None:
        workflow = (
            Path(__file__).parents[2] / ".github" / "workflows" / "package-macos.yml"
        ).read_text(encoding="utf-8")
        prepare = workflow.find("Prepare formal signing keychain")
        build = workflow.find("Build and verify package")

        self.assertGreaterEqual(prepare, 0)
        self.assertGreater(build, prepare)
        self.assertIn("if: inputs.formal_release", workflow)
        self.assertIn(
            "FUNASR_MACOS_KEYCHAIN_PASSWORD: ${{ secrets.FUNASR_MACOS_KEYCHAIN_PASSWORD }}",
            workflow,
        )
        self.assertIn("security unlock-keychain", workflow)
        self.assertIn("security set-key-partition-list", workflow)
        self.assertIn("security find-identity", workflow)

    def test_relocates_both_supported_fun_asr_install_names(self) -> None:
        script = (
            Path(__file__).parents[1] / "build-package-macos.sh"
        ).read_text(encoding="utf-8")

        self.assertIn(
            "-change @rpath/libfunasr.dylib @loader_path/lib/libfunasr.dylib",
            script,
        )
        self.assertIn(
            "-change @loader_path/libfunasr.dylib @loader_path/lib/libfunasr.dylib",
            script,
        )

    def test_formal_release_signs_every_macho_before_building_manifest(self) -> None:
        script = (
            Path(__file__).parents[1] / "build-package-macos.sh"
        ).read_text(encoding="utf-8")
        signing = script.find(
            'codesign --force --options runtime --timestamp --sign "$SIGNING_IDENTITY"'
        )
        manifest = script.find("python3 scripts/funasr_release.py build")

        self.assertIn("APPLE_SIGNING_IDENTITY", script)
        self.assertIn("--allow-unsigned-internal", script)
        self.assertGreaterEqual(signing, 0)
        self.assertGreater(manifest, signing)

    def test_normalizes_regular_file_permissions_before_archiving(self) -> None:
        script = (
            Path(__file__).parents[1] / "build-package-macos.sh"
        ).read_text(encoding="utf-8")
        normalization = script.find('find "$STAGE" -type f -exec chmod u+w {} +')
        archive = script.find('tar -C "$ARTIFACTS" -czf "$ARCHIVE"')

        self.assertGreaterEqual(normalization, 0)
        self.assertGreater(archive, normalization)


def _write_pe_x64(path: Path, machine: int = 0x8664) -> None:
    payload = bytearray(128)
    payload[0:2] = b"MZ"
    payload[0x3C:0x40] = (64).to_bytes(4, "little")
    payload[64:68] = b"PE\0\0"
    payload[68:70] = machine.to_bytes(2, "little")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)


class WindowsReleaseTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self._temporary_directory.cleanup)
        self.root = Path(self._temporary_directory.name)
        self.package = self.root / "catalyst-funasr"
        (self.package / "bin").mkdir(parents=True)
        (self.package / "licenses").mkdir()
        self.required_native = [
            "catalyst-funasr.exe",
            "funasr.dll",
            "onnxruntime.dll",
            "glog.dll",
            "yaml-cpp.dll",
            "avcodec-62.dll",
            "avformat-62.dll",
            "avutil-60.dll",
            "swresample-6.dll",
            "abseil_dll.dll",
            "msvcp140.dll",
            "msvcp140_atomic_wait.dll",
            "vcruntime140.dll",
            "vcruntime140_1.dll",
        ]
        self.required_nano_native = [
            "catalyst-funasr-nano-sidecar.exe",
            "sherpa-onnx-c-api.dll",
            "onnxruntime.dll",
            "msvcp140.dll",
            "msvcp140_atomic_wait.dll",
            "vcruntime140.dll",
            "vcruntime140_1.dll",
        ]
        for name in self.required_native:
            _write_pe_x64(self.package / "bin" / name)
        for name in self.required_nano_native:
            _write_pe_x64(self.package / "bin" / "nano" / name)
        (self.package / "config.json").write_text(
            '{"models_dir":"models","output_dir":"artifacts"}\n', encoding="utf-8"
        )
        (self.package / "licenses" / "FunASR-LICENSE.txt").write_text(
            "license\n", encoding="utf-8"
        )
        self.archive = self.root / "funasr-runtime-windows-x64-0.1.0-rc.3.zip"

    def _write_archive(self, extras: dict[str, bytes] | None = None) -> None:
        with zipfile.ZipFile(self.archive, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in sorted(self.package.rglob("*")):
                if path.is_file():
                    archive.write(path, f"{self.package.name}/{path.relative_to(self.package).as_posix()}")
            for name, payload in (extras or {}).items():
                archive.writestr(name, payload)

    def _manifest(self) -> dict:
        return build_manifest(
            package_root=self.package,
            archive=self.archive,
            version="0.1.0-rc.3",
            source_commit="b" * 40,
            source_revision="c" * 40,
            platform="windows-x64",
        )

    def test_windows_tree_requires_exact_x64_runtime_layout(self) -> None:
        inventory = verify_package_tree(self.package, "windows-x64")
        self.assertIn("bin/catalyst-funasr.exe", [entry["path"] for entry in inventory])

        (self.package / "bin" / "onnxruntime.dll").unlink()
        with self.assertRaisesRegex(ReleaseValidationError, "onnxruntime.dll"):
            verify_package_tree(self.package, "windows-x64")

    def test_windows_runtime_tree_rejects_bundled_models(self) -> None:
        model = self.package / "models" / "nano" / "model.onnx"
        model.parent.mkdir(parents=True)
        model.write_bytes(b"model")
        with self.assertRaisesRegex(ReleaseValidationError, "must not bundle models"):
            verify_package_tree(self.package, "windows-x64")

    def test_windows_tree_requires_webrtc_runtime_dependency(self) -> None:
        (self.package / "bin" / "abseil_dll.dll").unlink()

        with self.assertRaisesRegex(ReleaseValidationError, "abseil_dll.dll"):
            verify_package_tree(self.package, "windows-x64")

    def test_windows_tree_rejects_non_x64_pe(self) -> None:
        _write_pe_x64(self.package / "bin" / "funasr.dll", machine=0x014C)
        with self.assertRaisesRegex(ReleaseValidationError, "PE x64"):
            verify_package_tree(self.package, "windows-x64")

    @unittest.skipUnless(os.name == "nt", "NTFS alternate streams are Windows-only")
    def test_windows_tree_rejects_alternate_data_streams(self) -> None:
        (self.package / "bin" / "catalyst-funasr.exe:secret").write_bytes(b"forbidden")
        with self.assertRaisesRegex(ReleaseValidationError, "ADS"):
            verify_package_tree(self.package, "windows-x64")

    def test_windows_manifest_records_canonical_entrypoint_and_revision(self) -> None:
        self._write_archive()
        manifest = self._manifest()
        self.assertEqual(manifest["package_root"], "catalyst-funasr")
        self.assertEqual(manifest["entrypoint"], "bin/catalyst-funasr.exe")
        self.assertEqual(manifest["source_commit"], "b" * 40)
        self.assertEqual(manifest["source_revision"], "c" * 40)

    def test_windows_zip_round_trip(self) -> None:
        self._write_archive()
        verify_zip_archive(archive=self.archive, manifest=self._manifest())

    def test_windows_zip_rejects_unsafe_names_ads_and_extra_files(self) -> None:
        for name in [
            "/absolute.exe",
            "C:/absolute.exe",
            "catalyst-funasr/../escape.exe",
            "catalyst-funasr/bin/catalyst-funasr.exe:secret",
        ]:
            with self.subTest(name=name):
                self._write_archive({name: b"extra"})
                with self.assertRaisesRegex(ReleaseValidationError, "unsafe ZIP member"):
                    verify_zip_archive(archive=self.archive, manifest=self._manifest())

    def test_windows_zip_rejects_links_reparse_points_and_size_bombs(self) -> None:
        self._write_archive()
        with zipfile.ZipFile(self.archive, "a") as archive:
            link = zipfile.ZipInfo("catalyst-funasr/bin/link.dll")
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(link, "funasr.dll")
        with self.assertRaisesRegex(ReleaseValidationError, "link or reparse"):
            verify_zip_archive(archive=self.archive, manifest=self._manifest())

        self._write_archive()
        with zipfile.ZipFile(self.archive, "a") as archive:
            reparse = zipfile.ZipInfo("catalyst-funasr/bin/reparse.dll")
            reparse.external_attr = 0x400
            archive.writestr(reparse, b"value")
        with self.assertRaisesRegex(ReleaseValidationError, "link or reparse"):
            verify_zip_archive(archive=self.archive, manifest=self._manifest())

        self._write_archive({"catalyst-funasr/models/compression-bomb.bin": b"\0" * (2 * 1024 * 1024)})
        with self.assertRaisesRegex(ReleaseValidationError, "compression ratio"):
            verify_zip_archive(archive=self.archive, manifest=self._manifest())


class WindowsPackagingScriptTests(unittest.TestCase):
    def test_runtime_packagers_do_not_stage_models(self) -> None:
        root = Path(__file__).parents[2]
        windows = (root / "scripts" / "build-package.ps1").read_text(encoding="utf-8")
        macos = (root / "scripts" / "build-package-macos.sh").read_text(encoding="utf-8")

        for forbidden in ("$stageModels", "$requiredNanoModels", "models/manifest.json"):
            self.assertNotIn(forbidden, windows)
        for forbidden in ("$STAGE/models", "STAGE_MODELS", "models/manifest.json"):
            self.assertNotIn(forbidden, macos)

    def test_release_preset_and_scripts_use_the_canonical_windows_contract(self) -> None:
        root = Path(__file__).parents[2]
        presets = json.loads((root / "CMakePresets.json").read_text(encoding="utf-8"))
        self.assertIn(
            "windows-x64-release",
            [preset["name"] for preset in presets["configurePresets"]],
        )
        self.assertIn(
            "windows-x64-release",
            [preset["name"] for preset in presets["buildPresets"]],
        )
        self.assertIn(
            "windows-x64-release",
            [preset["name"] for preset in presets["testPresets"]],
        )
        windows_preset = next(
            preset
            for preset in presets["configurePresets"]
            if preset["name"] == "windows-x64-release"
        )
        self.assertEqual(
            windows_preset["cacheVariables"]["FUNASR_BUILD_NANO_SIDECAR"], "ON"
        )

        build = (root / "scripts" / "build-package.ps1").read_text(encoding="utf-8")
        for required in [
            "windows-x64",
            "catalyst-funasr",
            "bin/catalyst-funasr.exe",
            "catalyst-funasr-nano-sidecar.exe",
            "sherpa-onnx-c-api.dll",
            "funasr-release-manifest-windows-x64.json",
            "funasr_release.py",
        ]:
            self.assertIn(required, build)

        verify = (root / "scripts" / "verify-package.ps1").read_text(encoding="utf-8")
        for required in ["ArchivePath", "dumpbin", "System32", "verify-tree"]:
            self.assertIn(required, verify)
        self.assertNotIn("& $executable devices --config", verify)
        self.assertIn("$pwsh = (Get-Process -Id $PID).Path", verify)
        self.assertIn("@('file', 'realtime')", verify)

        serve = (root / "scripts" / "test-serve-process.ps1").read_text(encoding="utf-8")
        self.assertIn("ArchivePath", serve)

    def test_windows_sherpa_sdk_is_hash_pinned(self) -> None:
        root = Path(__file__).parents[2]
        lock = json.loads((root / "deps" / "sherpa-nano.lock.json").read_text(encoding="utf-8"))
        wheel = lock["sherpaOnnx"]["windowsX64CoreWheel"]
        self.assertEqual(
            wheel["sha256"],
            "0a6949cf0fd83adb9fbcfdf5c27b8907a57f7b48626db703c7f6037be9b61764",
        )
        bootstrap = (root / "scripts" / "bootstrap-sherpa-nano-windows.ps1").read_text(
            encoding="utf-8"
        )
        for required in [
            "windowsX64CoreWheel",
            "Get-FileHash",
            "sherpa-onnx-c-api.lib",
            "assets",
            "silero_vad.onnx",
            "encoder_adaptor.int8.onnx",
        ]:
            self.assertIn(required, bootstrap)

        build = (root / "scripts" / "build-package.ps1").read_text(encoding="utf-8")
        self.assertNotIn(".deps/sherpa-nano-windows/models", build)
        self.assertNotIn("runtime = 'funasr-nano'", build)
        self.assertNotIn("Copy-Item -LiteralPath (Join-Path $appRoot 'models')", build)

    def test_manifest_signing_uses_only_the_protected_windows_runner(self) -> None:
        root = Path(__file__).parents[2]
        workflow = (root / ".github" / "workflows" / "sign-release-manifest.yml").read_text(
            encoding="utf-8"
        )
        for required in [
            "runs-on: [self-hosted, Windows, X64, catalyst-signing]",
            "CATALYST_SKILL_SIGNING_PRIVATE_KEY",
            "scripts/sign-release-manifest.mjs",
            "persist-credentials: false",
        ]:
            self.assertIn(required, workflow)
        self.assertNotIn("runs-on: windows-latest", workflow)


class MacOSPackagingWorkflowTests(unittest.TestCase):
    def _validate_version(self, version: str) -> subprocess.CompletedProcess[str]:
        root = Path(__file__).parents[2]
        return subprocess.run(
            [sys.executable, str(root / "scripts" / "validate_semver_prerelease.py"), version],
            capture_output=True,
            check=False,
            text=True,
        )

    def test_semver_prerelease_validator_accepts_canonical_versions(self) -> None:
        for version in [
            "0.1.0-rc.12",
            "1.0.0-alpha-beta",
            "10.20.30-alpha-1.beta2",
            "1.0.0-0A",
            "1.0.0-x-y-z.--",
        ]:
            with self.subTest(version=version):
                result = self._validate_version(version)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_semver_prerelease_validator_rejects_noncanonical_versions(self) -> None:
        for version in [
            "01.2.3-rc.1",
            "1.02.3-rc.1",
            "1.2.03-rc.1",
            "1.2.3-01",
            "1.2.3-rc..1",
            "1.2.3-rc.",
            "1.2.3",
            "v1.2.3-rc.1",
            "1.2.3-rc.1+build.5",
        ]:
            with self.subTest(version=version):
                result = self._validate_version(version)
                self.assertNotEqual(result.returncode, 0)

    def test_manual_packaging_is_bounded_verified_and_downloadable(self) -> None:
        root = Path(__file__).parents[2]
        workflow_path = root / ".github" / "workflows" / "package-macos.yml"
        self.assertTrue(workflow_path.is_file(), "manual macOS packaging workflow is missing")
        workflow = workflow_path.read_text(encoding="utf-8")
        for required in [
            "workflow_dispatch:",
            "package_version:",
            "required: true",
            "runs-on: [self-hosted, macOS, ARM64, catalyst-funasr]",
            "permissions:\n  contents: write",
            "persist-credentials: false",
            'python3 scripts/validate_semver_prerelease.py "$PACKAGE_VERSION"',
            'PERSISTENT_CAMPPLUS="$FUNASR_DEPS_ROOT/../models/campplus"',
            'test -f "$PERSISTENT_CAMPPLUS/model.onnx"',
            'cp -R "$PERSISTENT_CAMPPLUS" models/campplus',
            "scripts/build-package-macos.sh",
            "--allow-unsigned-internal",
            "scripts/funasr_release.py verify",
            '[binary, "--help"]',
            '[binary, "finish-live", "--help"]',
            "timeout=60",
            "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
        ]:
            self.assertIn(required, workflow)
        self.assertNotIn("pull_request:", workflow)
        self.assertNotIn("${{ inputs.package_version }}", workflow.split("run: |", 1)[1])

    def test_uploads_only_fresh_exact_verified_files(self) -> None:
        root = Path(__file__).parents[2]
        workflow = (root / ".github" / "workflows" / "package-macos.yml").read_text(
            encoding="utf-8"
        )
        upload = workflow.split("- name: Upload verified package", 1)[1]
        self.assertNotIn("*", upload)
        self.assertIn("${{ steps.stage.outputs.archive_path }}", upload)
        self.assertIn("${{ steps.stage.outputs.manifest_path }}", upload)
        for required in [
            "id: stage",
            'UPLOAD_ROOT="$RUNNER_TEMP/funasr-package-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
            'if [[ -e "$UPLOAD_ROOT" ]]',
            'STAGED_ARCHIVE="$UPLOAD_ROOT/funasr-runtime-darwin-arm64-$PACKAGE_VERSION.tar.gz"',
            'STAGED_MANIFEST="$UPLOAD_ROOT/funasr-release-manifest-darwin-arm64.json"',
            'cmp -s "$ARCHIVE" "$STAGED_ARCHIVE"',
            'cmp -s "$MANIFEST" "$STAGED_MANIFEST"',
            'archive_path=%s\\n',
            'manifest_path=%s\\n',
        ]:
            self.assertIn(required, workflow)

    def test_formal_package_publishes_directly_without_actions_artifact_storage(self) -> None:
        root = Path(__file__).parents[2]
        workflow = (root / ".github" / "workflows" / "package-macos.yml").read_text(
            encoding="utf-8"
        )
        artifact_upload = workflow.split("- name: Upload verified package", 1)[1]
        publish_marker = "- name: Publish verified formal package"
        self.assertIn(publish_marker, workflow)
        publish = workflow.split(publish_marker, 1)[1]

        self.assertIn("if: ${{ !inputs.formal_release }}", artifact_upload)
        self.assertIn("if: inputs.formal_release", publish)
        self.assertIn("GITHUB_TOKEN: ${{ github.token }}", publish)
        self.assertIn('RELEASE_TAG="v$PACKAGE_VERSION"', publish)
        self.assertIn("python3 scripts/publish_macos_release.py", publish)
        self.assertIn('--repository "$GITHUB_REPOSITORY"', publish)
        self.assertIn('--tag "$RELEASE_TAG"', publish)
        self.assertIn('--commit "$GITHUB_SHA"', publish)
        self.assertIn('--archive "$ARCHIVE"', publish)
        self.assertIn('--manifest "$MANIFEST"', publish)
        self.assertNotIn("gh ", publish)
        self.assertNotIn("actions/upload-artifact", publish)

    def test_manual_packaging_has_an_explicit_formal_developer_id_mode(self) -> None:
        root = Path(__file__).parents[2]
        workflow = (root / ".github" / "workflows" / "package-macos.yml").read_text(
            encoding="utf-8"
        )
        for required in [
            "formal_release:",
            "type: boolean",
            "default: false",
            "FORMAL_RELEASE: ${{ inputs.formal_release }}",
            "APPLE_SIGNING_IDENTITY: ${{ vars.FUNASR_MACOS_SIGNING_IDENTITY }}",
            "APPLE_TEAM_ID: ${{ vars.FUNASR_MACOS_SIGNING_TEAM_ID }}",
            'if [[ "$FORMAL_RELEASE" == "true" ]]',
            'bash scripts/build-package-macos.sh --version "$PACKAGE_VERSION"',
        ]:
            self.assertIn(required, workflow)


if __name__ == "__main__":
    unittest.main()
