#!/usr/bin/env python3
"""Build and verify hash-pinned FunASR Runtime release metadata."""

from __future__ import annotations

import hashlib
import argparse
import json
import os
import posixpath
import re
import stat
import struct
import sys
import tarfile
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any, Sequence


SUPPORTED_PLATFORMS = ("darwin-arm64", "windows-x64")
DARWIN_REQUIRED_FILES = (
    "funasr",
    "funasr-nano-sidecar",
    "config.json",
)
WINDOWS_REQUIRED_FILES = (
    "bin/catalyst-funasr.exe",
    "bin/nano/catalyst-funasr-nano-sidecar.exe",
    "bin/nano/sherpa-onnx-c-api.dll",
    "bin/nano/onnxruntime.dll",
    "bin/nano/msvcp140.dll",
    "bin/nano/msvcp140_atomic_wait.dll",
    "bin/nano/vcruntime140.dll",
    "bin/nano/vcruntime140_1.dll",
    "bin/funasr.dll",
    "bin/onnxruntime.dll",
    "bin/glog.dll",
    "bin/yaml-cpp.dll",
    "bin/avcodec-62.dll",
    "bin/avformat-62.dll",
    "bin/avutil-60.dll",
    "bin/swresample-6.dll",
    "bin/abseil_dll.dll",
    "bin/msvcp140.dll",
    "bin/msvcp140_atomic_wait.dll",
    "bin/vcruntime140.dll",
    "bin/vcruntime140_1.dll",
    "config.json",
)
WINDOWS_ENTRYPOINT = "bin/catalyst-funasr.exe"
WINDOWS_REPARSE_POINT = 0x400
MAX_ZIP_ENTRIES = 20_000
MAX_ZIP_FILE_BYTES = 2 * 1024 * 1024 * 1024
MAX_ZIP_TOTAL_BYTES = 4 * 1024 * 1024 * 1024
MAX_ZIP_COMPRESSION_RATIO = 200
class ReleaseValidationError(ValueError):
    """Raised when a release tree or asset violates the release contract."""


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _is_safe_relative_path(value: str) -> bool:
    path = PurePosixPath(value)
    return bool(value) and not path.is_absolute() and ".." not in path.parts


def _require_contained_symlinks(package_root: Path) -> None:
    resolved_root = package_root.resolve(strict=True)
    for path in sorted(package_root.rglob("*")):
        if not path.is_symlink():
            continue
        try:
            resolved = path.resolve(strict=True)
            resolved.relative_to(resolved_root)
        except (FileNotFoundError, RuntimeError, ValueError) as error:
            relative = path.relative_to(package_root).as_posix()
            raise ReleaseValidationError(
                f"package symlink escapes or is broken: {relative}"
            ) from error


def _is_pe_x64(path: Path) -> bool:
    try:
        with path.open("rb") as handle:
            if handle.read(2) != b"MZ":
                return False
            handle.seek(0x3C)
            pe_offset = struct.unpack("<I", handle.read(4))[0]
            handle.seek(pe_offset)
            return handle.read(4) == b"PE\0\0" and struct.unpack(
                "<H", handle.read(2)
            )[0] == 0x8664
    except (OSError, EOFError, struct.error):
        return False


def _windows_stream_names(path: Path) -> list[str]:
    if os.name != "nt":
        return ["::$DATA"]
    import ctypes
    from ctypes import wintypes

    class StreamData(ctypes.Structure):
        _fields_ = [
            ("stream_size", ctypes.c_longlong),
            ("stream_name", wintypes.WCHAR * 296),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    find_first = kernel32.FindFirstStreamW
    find_first.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(StreamData), wintypes.DWORD]
    find_first.restype = wintypes.HANDLE
    find_next = kernel32.FindNextStreamW
    find_next.argtypes = [wintypes.HANDLE, ctypes.POINTER(StreamData)]
    find_next.restype = wintypes.BOOL
    find_close = kernel32.FindClose
    find_close.argtypes = [wintypes.HANDLE]
    find_close.restype = wintypes.BOOL

    data = StreamData()
    handle = find_first(str(path), 0, ctypes.byref(data), 0)
    if handle == wintypes.HANDLE(-1).value:
        raise OSError(ctypes.get_last_error(), f"cannot enumerate streams: {path}")
    names: list[str] = []
    try:
        names.append(data.stream_name)
        while find_next(handle, ctypes.byref(data)):
            names.append(data.stream_name)
        error = ctypes.get_last_error()
        if error != 38:  # ERROR_HANDLE_EOF
            raise OSError(error, f"cannot enumerate streams: {path}")
    finally:
        find_close(handle)
    return names


def _require_windows_filesystem_contract(package_root: Path) -> None:
    for path in [package_root, *sorted(package_root.rglob("*"))]:
        metadata = path.lstat()
        attributes = getattr(metadata, "st_file_attributes", 0)
        if path.is_symlink() or attributes & WINDOWS_REPARSE_POINT:
            raise ReleaseValidationError(
                f"Windows package contains a link or reparse point: {path}"
            )
        if path.is_file():
            relative = path.relative_to(package_root).as_posix()
            if ":" in relative:
                raise ReleaseValidationError(f"Windows package contains ADS: {relative}")
            streams = _windows_stream_names(path)
            if streams != ["::$DATA"]:
                raise ReleaseValidationError(f"Windows package contains ADS: {relative}")


def verify_package_tree(package_root: Path, platform: str) -> list[dict[str, Any]]:
    """Validate a staged portable tree and return its sorted regular-file inventory."""

    package_root = Path(package_root)
    if platform not in SUPPORTED_PLATFORMS:
        raise ReleaseValidationError(
            f"unsupported platform {platform!r}; expected one of {SUPPORTED_PLATFORMS}"
        )
    if not package_root.is_dir() or package_root.is_symlink():
        raise ReleaseValidationError(f"package root is not a directory: {package_root}")
    if platform == "windows-x64":
        _require_windows_filesystem_contract(package_root)
    else:
        _require_contained_symlinks(package_root)
        for path in sorted(package_root.rglob("*")):
            if path.is_file() and not path.is_symlink() and not (
                path.stat().st_mode & stat.S_IWUSR
            ):
                relative = path.relative_to(package_root).as_posix()
                raise ReleaseValidationError(
                    f"macOS package regular file is not owner-writable: {relative}"
                )

    required_files = (
        WINDOWS_REQUIRED_FILES if platform == "windows-x64" else DARWIN_REQUIRED_FILES
    )
    for relative in required_files:
        path = package_root / relative
        if not path.is_file() or path.is_symlink():
            raise ReleaseValidationError(f"required package file is missing: {relative}")
    if platform == "windows-x64":
        for path in sorted(package_root.rglob("*")):
            if not path.is_file() or path.suffix.lower() not in {".exe", ".dll"}:
                continue
            relative = path.relative_to(package_root).as_posix()
            if path.suffix.lower() == ".dll" and not relative.startswith("bin/"):
                raise ReleaseValidationError(
                    f"Windows DLL is outside the controlled bin directory: {relative}"
                )
            if not _is_pe_x64(path):
                raise ReleaseValidationError(f"Windows native file is not PE x64: {relative}")
    else:
        for executable in ("funasr", "funasr-nano-sidecar"):
            if not os.access(package_root / executable, os.X_OK):
                raise ReleaseValidationError(
                    f"required executable is not executable: {executable}"
                )
        if not any(
            path.is_file() and not path.is_symlink()
            for path in (package_root / "lib").rglob("*.dylib")
        ):
            raise ReleaseValidationError("package contains no native libraries under lib/")
    if not any(
        path.is_file() and not path.is_symlink()
        for path in (package_root / "licenses").rglob("*")
    ):
        raise ReleaseValidationError("package contains no license notices")
    models_root = package_root / "models"
    if models_root.exists() or models_root.is_symlink():
        raise ReleaseValidationError("runtime package must not bundle models")

    inventory = []
    for path in sorted(package_root.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        inventory.append(
            {
                "path": path.relative_to(package_root).as_posix(),
                "bytes": path.stat().st_size,
                "sha256": _sha256(path),
            }
        )
    return inventory


def build_manifest(
    *,
    package_root: Path,
    archive: Path,
    version: str,
    source_commit: str,
    platform: str,
    source_revision: str | None = None,
) -> dict[str, Any]:
    """Construct release metadata after validating the package and archive inputs."""

    package_root = Path(package_root)
    archive = Path(archive)
    if not archive.is_file() or archive.is_symlink():
        raise ReleaseValidationError(f"archive is not a regular file: {archive}")
    if not version or any(character.isspace() for character in version):
        raise ReleaseValidationError("release version must be a non-empty token")
    if len(source_commit) != 40 or any(c not in "0123456789abcdef" for c in source_commit):
        raise ReleaseValidationError("source commit must be a lowercase 40-character SHA-1")
    source_revision = source_revision or source_commit
    if len(source_revision) != 40 or any(c not in "0123456789abcdef" for c in source_revision):
        raise ReleaseValidationError("source revision must be a lowercase 40-character SHA-1")
    files = verify_package_tree(package_root, platform)
    return {
        "schema_version": 1,
        "version": version,
        "source_commit": source_commit,
        "source_revision": source_revision,
        "platform": platform,
        "package_root": package_root.name,
        "entrypoint": WINDOWS_ENTRYPOINT if platform == "windows-x64" else "funasr",
        "archive": {
            "name": archive.name,
            "bytes": archive.stat().st_size,
            "sha256": _sha256(archive),
        },
        "files": files,
    }


def _validated_zip_path(name: str) -> PurePosixPath:
    if (
        not name
        or "\\" in name
        or "\0" in name
        or ":" in name
        or re.match(r"^[A-Za-z]:", name)
    ):
        raise ReleaseValidationError(f"unsafe ZIP member: {name!r}")
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "." in path.parts:
        raise ReleaseValidationError(f"unsafe ZIP member: {name!r}")
    normalized = path.as_posix()
    if name.rstrip("/") != normalized:
        raise ReleaseValidationError(f"unsafe ZIP member: {name!r}")
    return path


def _zip_member_is_link_or_reparse(member: zipfile.ZipInfo) -> bool:
    unix_mode = member.external_attr >> 16
    return (
        stat.S_ISLNK(unix_mode)
        or bool(member.external_attr & WINDOWS_REPARSE_POINT)
        or bool(unix_mode & WINDOWS_REPARSE_POINT)
    )


def verify_zip_archive(*, archive: Path, manifest: dict[str, Any]) -> None:
    """Verify a bounded Windows ZIP without extracting untrusted entries."""

    archive = Path(archive)
    if not archive.is_file() or archive.is_symlink():
        raise ReleaseValidationError(f"archive is not a regular file: {archive}")
    archive_metadata = manifest.get("archive")
    if not isinstance(archive_metadata, dict):
        raise ReleaseValidationError("release manifest archive metadata is invalid")
    if archive_metadata.get("name") != archive.name:
        raise ReleaseValidationError("archive name mismatch")
    if archive_metadata.get("bytes") != archive.stat().st_size:
        raise ReleaseValidationError("archive length mismatch")
    if archive_metadata.get("sha256") != _sha256(archive):
        raise ReleaseValidationError("archive hash mismatch")
    if manifest.get("platform") != "windows-x64":
        raise ReleaseValidationError("ZIP verification requires windows-x64")
    if manifest.get("entrypoint") != WINDOWS_ENTRYPOINT:
        raise ReleaseValidationError("Windows release entrypoint is invalid")

    package_root = manifest.get("package_root")
    if not isinstance(package_root, str) or len(PurePosixPath(package_root).parts) != 1:
        raise ReleaseValidationError("release manifest package root is invalid")
    expected_entries = manifest.get("files")
    if not isinstance(expected_entries, list):
        raise ReleaseValidationError("release manifest file inventory is invalid")
    expected: dict[str, tuple[int, str]] = {}
    for index, entry in enumerate(expected_entries):
        if not isinstance(entry, dict):
            raise ReleaseValidationError(f"release manifest file entry {index} is invalid")
        relative = entry.get("path")
        length = entry.get("bytes")
        digest = entry.get("sha256")
        if (
            not isinstance(relative, str)
            or not _is_safe_relative_path(relative)
            or ":" in relative
            or not isinstance(length, int)
            or length < 0
            or not isinstance(digest, str)
            or len(digest) != 64
        ):
            raise ReleaseValidationError(f"release manifest file entry {index} is invalid")
        if relative in expected:
            raise ReleaseValidationError(f"duplicate release manifest path: {relative}")
        expected[relative] = (length, digest)

    actual: dict[str, tuple[int, str]] = {}
    total_bytes = 0
    try:
        with zipfile.ZipFile(archive, "r") as handle:
            members = handle.infolist()
            if len(members) > MAX_ZIP_ENTRIES:
                raise ReleaseValidationError("ZIP contains too many entries")
            seen_names: set[str] = set()
            for member in members:
                path = _validated_zip_path(member.filename)
                normalized = path.as_posix()
                if normalized in seen_names:
                    raise ReleaseValidationError(f"duplicate ZIP member: {normalized}")
                seen_names.add(normalized)
                if not path.parts or path.parts[0] != package_root:
                    raise ReleaseValidationError(
                        f"archive contains an unexpected package root: {member.filename!r}"
                    )
                if _zip_member_is_link_or_reparse(member):
                    raise ReleaseValidationError(
                        f"ZIP contains a link or reparse point: {member.filename!r}"
                    )
                if member.flag_bits & 0x1:
                    raise ReleaseValidationError("encrypted ZIP members are not allowed")
                if member.compress_type not in {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}:
                    raise ReleaseValidationError("unsupported ZIP compression method")
                if member.is_dir():
                    continue
                if member.file_size > MAX_ZIP_FILE_BYTES:
                    raise ReleaseValidationError("ZIP member exceeds size limit")
                total_bytes += member.file_size
                if total_bytes > MAX_ZIP_TOTAL_BYTES:
                    raise ReleaseValidationError("ZIP exceeds total size limit")
                if (
                    member.file_size > 1024 * 1024
                    and member.file_size / max(member.compress_size, 1)
                    > MAX_ZIP_COMPRESSION_RATIO
                ):
                    raise ReleaseValidationError("ZIP member exceeds compression ratio limit")

            for member in members:
                if member.is_dir():
                    continue
                path = PurePosixPath(member.filename)
                relative = PurePosixPath(*path.parts[1:]).as_posix()
                if not relative or relative in actual:
                    raise ReleaseValidationError(
                        f"duplicate or invalid ZIP file: {member.filename!r}"
                    )
                digest = hashlib.sha256()
                length = 0
                with handle.open(member, "r") as extracted:
                    for chunk in iter(lambda: extracted.read(1024 * 1024), b""):
                        length += len(chunk)
                        if length > member.file_size or length > MAX_ZIP_FILE_BYTES:
                            raise ReleaseValidationError("ZIP member exceeds declared size")
                        digest.update(chunk)
                if length != member.file_size:
                    raise ReleaseValidationError("ZIP member length mismatch")
                actual[relative] = (length, digest.hexdigest())
    except (zipfile.BadZipFile, OSError) as error:
        raise ReleaseValidationError("archive is not a valid ZIP file") from error

    if actual != expected:
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        changed = sorted(
            path for path in set(actual) & set(expected) if actual[path] != expected[path]
        )
        raise ReleaseValidationError(
            f"archive inventory mismatch; missing={missing}, extra={extra}, changed={changed}"
        )


def write_manifest(manifest: dict[str, Any], destination: Path) -> None:
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )


def _validated_archive_path(name: str) -> PurePosixPath:
    if not name or "\\" in name:
        raise ReleaseValidationError(f"unsafe archive member: {name!r}")
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "." in path.parts:
        raise ReleaseValidationError(f"unsafe archive member: {name!r}")
    normalized = path.as_posix()
    if name.rstrip("/") != normalized:
        raise ReleaseValidationError(f"unsafe archive member: {name!r}")
    return path


def _validate_archive_link(member: tarfile.TarInfo, package_root: str) -> None:
    linkname = member.linkname
    if not linkname or "\\" in linkname or PurePosixPath(linkname).is_absolute():
        raise ReleaseValidationError(f"unsafe archive link: {member.name!r}")
    if member.issym():
        resolved = posixpath.normpath(
            posixpath.join(posixpath.dirname(member.name), linkname)
        )
    else:
        resolved = posixpath.normpath(linkname)
    resolved_path = PurePosixPath(resolved)
    if (
        resolved_path.is_absolute()
        or ".." in resolved_path.parts
        or not resolved_path.parts
        or resolved_path.parts[0] != package_root
    ):
        raise ReleaseValidationError(f"unsafe archive link: {member.name!r}")


def verify_archive(*, archive: Path, manifest: dict[str, Any]) -> None:
    """Verify an archive without extracting untrusted entries to the filesystem."""

    if manifest.get("platform") == "windows-x64":
        verify_zip_archive(archive=archive, manifest=manifest)
        return

    archive = Path(archive)
    if not archive.is_file() or archive.is_symlink():
        raise ReleaseValidationError(f"archive is not a regular file: {archive}")
    archive_metadata = manifest.get("archive")
    if not isinstance(archive_metadata, dict):
        raise ReleaseValidationError("release manifest archive metadata is invalid")
    if archive_metadata.get("name") != archive.name:
        raise ReleaseValidationError("archive name mismatch")
    if archive_metadata.get("bytes") != archive.stat().st_size:
        raise ReleaseValidationError("archive length mismatch")
    if archive_metadata.get("sha256") != _sha256(archive):
        raise ReleaseValidationError("archive hash mismatch")

    package_root = manifest.get("package_root")
    if (
        not isinstance(package_root, str)
        or not _is_safe_relative_path(package_root)
        or len(PurePosixPath(package_root).parts) != 1
    ):
        raise ReleaseValidationError("release manifest package root is invalid")
    expected_entries = manifest.get("files")
    if not isinstance(expected_entries, list):
        raise ReleaseValidationError("release manifest file inventory is invalid")
    expected: dict[str, tuple[int, str]] = {}
    for index, entry in enumerate(expected_entries):
        if not isinstance(entry, dict):
            raise ReleaseValidationError(f"release manifest file entry {index} is invalid")
        relative = entry.get("path")
        length = entry.get("bytes")
        digest = entry.get("sha256")
        if (
            not isinstance(relative, str)
            or not _is_safe_relative_path(relative)
            or not isinstance(length, int)
            or length < 0
            or not isinstance(digest, str)
            or len(digest) != 64
        ):
            raise ReleaseValidationError(f"release manifest file entry {index} is invalid")
        if relative in expected:
            raise ReleaseValidationError(f"duplicate release manifest path: {relative}")
        expected[relative] = (length, digest)

    actual: dict[str, tuple[int, str]] = {}
    try:
        with tarfile.open(archive, "r:gz") as handle:
            members = handle.getmembers()
            for member in members:
                path = _validated_archive_path(member.name)
                if not path.parts or path.parts[0] != package_root:
                    raise ReleaseValidationError(
                        f"archive contains an unexpected package root: {member.name!r}"
                    )
                if member.ischr() or member.isblk() or member.isfifo():
                    raise ReleaseValidationError(
                        f"unsupported special archive member: {member.name!r}"
                    )
                if member.issym() or member.islnk():
                    _validate_archive_link(member, package_root)

            for member in members:
                if not member.isfile():
                    continue
                path = PurePosixPath(member.name)
                relative = PurePosixPath(*path.parts[1:]).as_posix()
                if not relative or relative in actual:
                    raise ReleaseValidationError(
                        f"duplicate or invalid archive file: {member.name!r}"
                    )
                extracted = handle.extractfile(member)
                if extracted is None:
                    raise ReleaseValidationError(
                        f"archive file cannot be read: {member.name!r}"
                    )
                digest = hashlib.sha256()
                length = 0
                for chunk in iter(lambda: extracted.read(1024 * 1024), b""):
                    length += len(chunk)
                    digest.update(chunk)
                actual[relative] = (length, digest.hexdigest())
    except (tarfile.TarError, OSError) as error:
        raise ReleaseValidationError("archive is not a valid gzip tar file") from error

    if actual != expected:
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        changed = sorted(
            path
            for path in set(actual) & set(expected)
            if actual[path] != expected[path]
        )
        raise ReleaseValidationError(
            f"archive inventory mismatch; missing={missing}, extra={extra}, changed={changed}"
        )


def _load_release_manifest(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as error:
        raise ReleaseValidationError(f"release manifest is invalid: {path}") from error
    if not isinstance(value, dict) or value.get("schema_version") != 1:
        raise ReleaseValidationError("unsupported release manifest schema")
    return value


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    build = subparsers.add_parser("build", help="build a release manifest")
    build.add_argument("--package-root", type=Path, required=True)
    build.add_argument("--archive", type=Path, required=True)
    build.add_argument("--version", required=True)
    build.add_argument("--source-commit", required=True)
    build.add_argument("--source-revision")
    build.add_argument("--platform", required=True)
    build.add_argument("--output", type=Path, required=True)
    verify = subparsers.add_parser("verify", help="verify a release archive")
    verify.add_argument("--archive", type=Path, required=True)
    verify.add_argument("--manifest", type=Path, required=True)
    verify_tree = subparsers.add_parser("verify-tree", help="verify an extracted package tree")
    verify_tree.add_argument("--package-root", type=Path, required=True)
    verify_tree.add_argument("--platform", required=True)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    arguments = parser.parse_args(argv)
    try:
        if arguments.command == "build":
            manifest = build_manifest(
                package_root=arguments.package_root,
                archive=arguments.archive,
                version=arguments.version,
                source_commit=arguments.source_commit,
                source_revision=arguments.source_revision,
                platform=arguments.platform,
            )
            write_manifest(manifest, arguments.output)
            return 0
        if arguments.command == "verify-tree":
            verify_package_tree(arguments.package_root, arguments.platform)
            return 0
        manifest = _load_release_manifest(arguments.manifest)
        verify_archive(archive=arguments.archive, manifest=manifest)
        return 0
    except ReleaseValidationError as error:
        print(f"FunASR release validation failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
