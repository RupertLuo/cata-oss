"""Verify that a desktop Runtime component archive contains model data only."""

from __future__ import annotations

import argparse
import hashlib
import json
import stat
import zipfile
from pathlib import Path, PurePosixPath

EXECUTABLE_SUFFIXES = {".app", ".bat", ".cmd", ".com", ".dll", ".dylib", ".exe", ".node", ".ps1", ".pyd", ".sh", ".so"}
EXECUTABLE_MAGICS = {
    b"\x7fELF", b"\xca\xfe\xba\xbe", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe",
    b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf",
}


def digest_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def canonical(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def safe_path(value: str) -> str:
    path = PurePosixPath(value)
    if path.is_absolute() or any(part in ("", ".", "..") for part in path.parts):
        raise ValueError("component archive contains an unsafe path")
    return value


def verify(
    archive_path: Path,
    platform: str,
    component: str,
    content_id: str,
    archive_sha256: str,
) -> dict[str, object]:
    if platform not in {"windows-x64", "darwin-arm64"} or component != "funasr":
        raise ValueError("data-only component identity is invalid")
    if len(content_id) != 64 or any(char not in "0123456789abcdef" for char in content_id):
        raise ValueError("component content identity is invalid")
    if len(archive_sha256) != 64 \
            or any(char not in "0123456789abcdef" for char in archive_sha256) \
            or digest_file(archive_path) != archive_sha256:
        raise ValueError("component archive identity is invalid")
    with zipfile.ZipFile(archive_path, "r") as archive:
        infos = archive.infolist()
        if not infos or len({safe_path(info.filename) for info in infos}) != len(infos):
            raise ValueError("component archive is empty or duplicated")
        by_name = {info.filename: info for info in infos}
        manifest_info = by_name.get("component-manifest.json")
        if manifest_info is None:
            raise ValueError("component manifest is missing")
        manifest_bytes = archive.read(manifest_info)
        manifest = json.loads(manifest_bytes)
        if canonical(manifest) != manifest_bytes or hashlib.sha256(manifest_bytes).hexdigest() != content_id:
            raise ValueError("component manifest identity is invalid")
        if manifest.get("schemaVersion") != 1 or manifest.get("component") != component or manifest.get("platform") != platform:
            raise ValueError("component manifest metadata is invalid")
        files = manifest.get("files")
        if not isinstance(files, list) or not files:
            raise ValueError("component manifest has no files")
        expected = {"component-manifest.json"}
        total = 0
        for record in files:
            relative = safe_path(record.get("path", ""))
            if relative in expected or record.get("executable") is not False:
                raise ValueError("component manifest file record is invalid")
            expected.add(relative)
            info = by_name.get(relative)
            if info is None or info.is_dir() or stat.S_IMODE(info.external_attr >> 16) & 0o111:
                raise ValueError("component archive contains executable metadata")
            expected_length = record.get("length")
            if not isinstance(expected_length, int) or isinstance(expected_length, bool) \
                    or expected_length < 0 or info.file_size != expected_length:
                raise ValueError("component file identity is invalid")
            if Path(relative).suffix.lower() in EXECUTABLE_SUFFIXES:
                raise ValueError("component archive contains an executable file type")
            digest = hashlib.sha256()
            length = 0
            magic = b""
            with archive.open(info) as source:
                while chunk := source.read(1024 * 1024):
                    if len(magic) < 4:
                        magic = (magic + chunk)[:4]
                    length += len(chunk)
                    if length > expected_length:
                        raise ValueError("component file identity is invalid")
                    digest.update(chunk)
            if length != expected_length or record.get("sha256") != digest.hexdigest():
                raise ValueError("component file identity is invalid")
            if magic[:2] == b"MZ" or magic in EXECUTABLE_MAGICS:
                raise ValueError("component archive contains an executable payload")
            total += length
        if set(by_name) != expected:
            raise ValueError("component archive inventory differs from its manifest")
    return {
        "schemaVersion": 1,
        "platform": platform,
        "component": component,
        "contentId": content_id,
        "archiveSha256": archive_sha256,
        "fileCount": len(files),
        "unpackedLength": total,
        "kind": "data-only",
        "verified": True,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True)
    parser.add_argument("--platform", required=True)
    parser.add_argument("--component", required=True)
    parser.add_argument("--content-id", required=True)
    parser.add_argument("--archive-sha256", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    report = verify(
        Path(args.archive), args.platform, args.component, args.content_id, args.archive_sha256,
    )
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
