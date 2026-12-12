"""Package one verified staged desktop Runtime component into an immutable ZIP."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
import stat
import sys
import zipfile
from pathlib import Path, PurePosixPath


FIXED_TIMESTAMP = (2026, 1, 1, 0, 0, 0)
COMPONENTS = {
    "darwin-arm64": {"funasr"},
    "windows-x64": {"funasr"},
}
PREFIXES = {
    "funasr": "funasr/models",
}
TOOL_ROLES = {
    "identity": {
        "component-matrix", "component-planner", "identity-contract", "input-generator", "planner-cli",
    },
    "materializer": {"dependency-lock", "funasr-release-policy", "materialize-wrapper", "package-manifest"},
    "packager": {"dependency-lock", "package-manifest", "package-wrapper", "zip-packager"},
    "publisher": {
        "activation-policy", "dependency-lock", "fragment-finalizer", "oss-contract",
        "oss-implementation", "package-manifest", "publish-coordinator", "workflow-contract",
    },
    "stager": {"component-stager"},
    "verifier": {"data-only-verifier", "evidence-wrapper"},
}


def canonical(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def digest_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def require_digest(value: str, label: str) -> str:
    if len(value) != 64 or any(character not in "0123456789abcdef" for character in value):
        raise ValueError(f"{label} is not a lowercase SHA-256 digest")
    return value


def portable_json(value: object) -> bool:
    if isinstance(value, str):
        return value.isascii()
    if value is None or isinstance(value, bool):
        return True
    if isinstance(value, int):
        return -(2**53 - 1) <= value <= 2**53 - 1
    if isinstance(value, list):
        return all(portable_json(item) for item in value)
    if isinstance(value, dict):
        return all(isinstance(key, str) and key.isascii() and portable_json(item)
                   for key, item in value.items())
    return False


def valid_locked_asset(value: object) -> bool:
    return isinstance(value, dict) and set(value) == {"url", "name", "length", "sha256"} \
        and isinstance(value["url"], str) and value["url"].startswith("https://") \
        and isinstance(value["name"], str) and bool(value["name"]) \
        and isinstance(value["length"], int) and not isinstance(value["length"], bool) \
        and value["length"] > 0 and isinstance(value["sha256"], str) \
        and len(value["sha256"]) == 64 \
        and all(character in "0123456789abcdef" for character in value["sha256"])


def valid_locked_source(value: object, platform: str) -> bool:
    fields = {
        "releaseTag", "version", "sourceCommit", "packageRoot", "sourceRevision", "archive",
        "manifest", "payload",
    }
    if platform == "windows-x64":
        fields.add("signature")
    return isinstance(value, dict) and set(value) == fields and value.get("payload") == "models-only" \
        and all(isinstance(value.get(field), str) and bool(value[field])
                for field in ("releaseTag", "version", "packageRoot")) \
        and all(isinstance(value.get(field), str) and len(value[field]) == 40
                and all(character in "0123456789abcdef" for character in value[field])
                for field in ("sourceCommit", "sourceRevision")) \
        and valid_locked_asset(value.get("archive")) and valid_locked_asset(value.get("manifest")) \
        and (platform != "windows-x64" or valid_locked_asset(value.get("signature")))


def inventory(root: Path) -> list[tuple[str, Path]]:
    result: list[tuple[str, Path]] = []
    for directory, directories, files in os.walk(root, followlinks=False):
        directory_path = Path(directory)
        for name in directories:
            if (directory_path / name).is_symlink():
                raise ValueError("component contains a directory symlink")
        for name in files:
            candidate = directory_path / name
            relative = candidate.relative_to(root).as_posix()
            pure = PurePosixPath(relative)
            if pure.is_absolute() or any(part in ("", ".", "..") for part in pure.parts):
                raise ValueError("component path is unsafe")
            resolved = candidate.resolve(strict=True)
            try:
                resolved.relative_to(root)
            except ValueError as error:
                raise ValueError("component symlink escaped the verified tree") from error
            if not resolved.is_file():
                raise ValueError("component contains a non-ordinary file")
            result.append((relative, candidate))
    result.sort(key=lambda entry: entry[0].encode("utf-8"))
    if not result:
        raise ValueError("component is empty")
    return result


def record(relative: str, source: Path) -> dict[str, object]:
    metadata = source.stat()
    return {
        "path": relative,
        "length": metadata.st_size,
        "sha256": digest_file(source),
        "executable": False,
    }


def reject_executable_payload(relative: str, source: Path) -> None:
    if Path(relative).suffix.lower() in {".app", ".bat", ".cmd", ".com", ".dll", ".dylib", ".exe", ".ps1", ".sh", ".so"}:
        raise ValueError(f"model component contains executable file type: {relative}")
    with source.open("rb") as handle:
        magic = handle.read(4)
    if magic[:2] == b"MZ" or magic == b"\x7fELF" or magic in {
        b"\xca\xfe\xba\xbe", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
        b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf",
    }:
        raise ValueError(f"model component contains executable payload: {relative}")


def entry(relative: str, mode: int) -> zipfile.ZipInfo:
    value = zipfile.ZipInfo(relative, date_time=FIXED_TIMESTAMP)
    value.create_system = 3
    value.external_attr = ((stat.S_IFREG | stat.S_IMODE(mode)) & 0xFFFF) << 16
    value.compress_type = zipfile.ZIP_DEFLATED
    return value


def stream(archive: zipfile.ZipFile, info: zipfile.ZipInfo, source: io.BufferedIOBase) -> None:
    with archive.open(info, "w") as destination:
        shutil.copyfileobj(source, destination, length=1024 * 1024)


def package(args: argparse.Namespace) -> dict[str, object]:
    if args.platform not in COMPONENTS or args.component not in COMPONENTS[args.platform]:
        raise ValueError("platform/component selection is invalid")
    fingerprint = require_digest(args.input_fingerprint, "input fingerprint")
    source_identity = require_digest(args.source_identity, "source identity")
    source_root = Path(args.source_root).resolve(strict=True)
    output = Path(args.output).resolve(strict=False)
    if output.exists():
        raise ValueError("component output already exists")
    entries = sorted(path.name for path in source_root.iterdir())
    if entries != ["component-input.json", args.component]:
        raise ValueError("staged root must contain only the component and component-input.json")
    input_document = json.loads((source_root / "component-input.json").read_text("utf-8"))
    if set(input_document) != {
        "schemaVersion", "platform", "component", "lockedSource", "toolManifest", "toolchain",
        "signingPolicy", "archivePolicy",
    } or input_document.get("schemaVersion") != 2 \
            or input_document.get("platform") != args.platform \
            or input_document.get("component") != args.component:
        raise ValueError("staged component input document is invalid")
    tool_manifest = input_document.get("toolManifest")
    if not isinstance(tool_manifest, dict) or set(tool_manifest) != set(TOOL_ROLES):
        raise ValueError("staged component tool manifest is invalid")
    for group, tools in tool_manifest.items():
        if not isinstance(tools, dict) or set(tools) != TOOL_ROLES[group] \
                or any(not isinstance(value, str) or len(value) != 64
                       or any(character not in "0123456789abcdef" for character in value)
                       for value in tools.values()):
            raise ValueError("staged component tool manifest is invalid")
    if not valid_locked_source(input_document.get("lockedSource"), args.platform) \
            or input_document.get("toolchain") != {
                "node": "24.14.0", "python": "3.12.13", "target": args.platform,
            } or input_document.get("signingPolicy") != {
                "executableContent": False, "scheme": "none",
            } or input_document.get("archivePolicy") != {
                "compression": "deflate-6", "format": "zip", "memberOrder": "utf8-bytewise",
                "timestamp": "2026-01-01T00:00:00Z",
            } or not portable_json(input_document):
        raise ValueError("staged component input document is invalid")
    calculated_fingerprint = hashlib.sha256(
        b"catalyst-desktop-component-input-v2\0" + canonical(input_document).encode("utf-8")
    ).hexdigest()
    calculated_source = hashlib.sha256(
        b"catalyst-desktop-component-source-v2\0"
        + canonical(input_document.get("lockedSource")).encode("utf-8")
    ).hexdigest()
    if calculated_fingerprint != fingerprint or calculated_source != source_identity:
        raise ValueError("staged component input/source identity differs")

    members = inventory(source_root / args.component / "models")
    for relative, source in members:
        reject_executable_payload(relative, source)
    records = [record(relative, source) for relative, source in members]
    manifest = {
        "schemaVersion": 1,
        "component": args.component,
        "platform": args.platform,
        "files": records,
    }
    manifest_bytes = (canonical(manifest) + "\n").encode("utf-8")
    content_id = digest_bytes(manifest_bytes)
    component_root = output / args.component / content_id
    component_root.mkdir(parents=True)
    archive_path = component_root / f"{content_id}.zip"
    with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
        stream(archive, entry("component-manifest.json", 0o644), io.BytesIO(manifest_bytes))
        for relative, source in members:
            with source.open("rb") as handle:
                stream(archive, entry(relative, 0o644), handle)
    component = {
        "name": args.component,
        "inputFingerprint": fingerprint,
        "sourceIdentity": source_identity,
        "sourcePrefix": PREFIXES[args.component],
        "contentId": content_id,
        "archive": archive_path.relative_to(output).as_posix(),
        "length": archive_path.stat().st_size,
        "sha256": digest_file(archive_path),
        "manifestSha256": content_id,
        "fileCount": len(records),
        "unpackedLength": sum(source.stat().st_size for _, source in members),
    }
    descriptor: dict[str, object] = {
        "schemaVersion": 2,
        "platform": args.platform,
        "components": [component],
    }
    (output / "desktop-runtime-components.json").write_text(
        json.dumps(descriptor, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    return descriptor


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--platform", required=True)
    result.add_argument("--component", required=True)
    result.add_argument("--source-root", required=True)
    result.add_argument("--output", required=True)
    result.add_argument("--input-fingerprint", required=True)
    result.add_argument("--source-identity", required=True)
    return result


if __name__ == "__main__":
    try:
        sys.stdout.write(json.dumps(package(parser().parse_args()), separators=(",", ":")) + "\n")
    except (OSError, ValueError, json.JSONDecodeError, zipfile.BadZipFile) as error:
        print(f"single desktop Runtime component packaging failed: {error}", file=sys.stderr)
        raise SystemExit(1) from error
