# Boundary: deterministic Skill-side OOXML package safety; validates ZIP structure before parsing and owns no presentation judgment.

from __future__ import annotations

import io
import os
import stat
import threading
import zipfile
from pathlib import Path, PurePosixPath
from typing import BinaryIO, Iterable


OOXML_PRECHECK_VERSION = "OOXML_PRECHECK_V1"
MAX_ENTRY_COUNT = 10_000
MAX_ENTRY_SIZE = 256 * 1024 * 1024
MAX_TOTAL_SIZE = 1024 * 1024 * 1024
MAX_COMPRESSION_RATIO = 200
_READ_CHUNK_SIZE = 1024 * 1024
_CACHE_LIMIT = 64
_validated_paths: dict[tuple[object, ...], None] = {}
_cache_lock = threading.Lock()


class OoxmlPreflightError(ValueError):
    """The input is not a safe OOXML ZIP package."""


def validate_zip_infos(infos: Iterable[zipfile.ZipInfo]) -> tuple[zipfile.ZipInfo, ...]:
    entries = tuple(infos)
    if len(entries) > MAX_ENTRY_COUNT:
        raise OoxmlPreflightError("OOXML package has too many entries")
    names: set[str] = set()
    total_size = 0
    for info in entries:
        name = info.filename
        _validate_entry_name(name)
        if name in names:
            raise OoxmlPreflightError(f"OOXML package contains duplicate entry: {name}")
        names.add(name)
        mode = (info.external_attr >> 16) & 0xFFFF
        if mode and stat.S_ISLNK(mode):
            raise OoxmlPreflightError(f"OOXML package contains a symbolic link: {name}")
        if info.file_size < 0 or info.compress_size < 0:
            raise OoxmlPreflightError(f"OOXML entry has invalid declared sizes: {name}")
        if info.file_size > MAX_ENTRY_SIZE:
            raise OoxmlPreflightError(f"OOXML entry exceeds the size limit: {name}")
        if info.file_size and (
            info.compress_size == 0
            or info.file_size > info.compress_size * MAX_COMPRESSION_RATIO
        ):
            raise OoxmlPreflightError(f"OOXML entry exceeds the compression-ratio limit: {name}")
        total_size += info.file_size
        if total_size > MAX_TOTAL_SIZE:
            raise OoxmlPreflightError("OOXML package exceeds the total expanded-size limit")
    return entries


def preflight_ooxml(
    source: str | os.PathLike[str] | bytes | bytearray | BinaryIO,
    *,
    require_powerpoint: bool = False,
) -> None:
    path_key = _path_cache_key(source)
    cache_key = (*path_key, require_powerpoint) if path_key is not None else None
    if cache_key is not None:
        with _cache_lock:
            if cache_key in _validated_paths:
                return
    opened_source: object = io.BytesIO(source) if isinstance(source, (bytes, bytearray)) else source
    try:
        with zipfile.ZipFile(opened_source, "r") as package:
            infos = validate_zip_infos(package.infolist())
            names = {info.filename for info in infos}
            if require_powerpoint and not {
                "[Content_Types].xml",
                "ppt/presentation.xml",
            }.issubset(names):
                raise OoxmlPreflightError("PowerPoint package is missing required OOXML parts")
            for info in infos:
                if info.is_dir():
                    if info.file_size != 0:
                        raise OoxmlPreflightError(
                            f"OOXML directory has a non-zero declared size: {info.filename}"
                        )
                    continue
                actual_size = 0
                with package.open(info, "r") as member:
                    while True:
                        chunk = member.read(_READ_CHUNK_SIZE)
                        if not chunk:
                            break
                        actual_size += len(chunk)
                        if actual_size > info.file_size or actual_size > MAX_ENTRY_SIZE:
                            raise OoxmlPreflightError(
                                f"OOXML entry expands beyond its declaration: {info.filename}"
                            )
                if actual_size != info.file_size:
                    raise OoxmlPreflightError(
                        f"OOXML entry size does not match its declaration: {info.filename}"
                    )
    except OoxmlPreflightError:
        raise
    except (OSError, RuntimeError, zipfile.BadZipFile, zipfile.LargeZipFile) as exc:
        raise OoxmlPreflightError(f"OOXML package validation failed: {exc}") from exc
    if cache_key is not None:
        with _cache_lock:
            if len(_validated_paths) >= _CACHE_LIMIT:
                _validated_paths.pop(next(iter(_validated_paths)))
            _validated_paths[cache_key] = None


def open_validated_ooxml(
    path: str | os.PathLike[str],
    *,
    require_powerpoint: bool = True,
) -> zipfile.ZipFile:
    preflight_ooxml(path, require_powerpoint=require_powerpoint)
    return zipfile.ZipFile(path, "r")


def _validate_entry_name(name: str) -> None:
    if not name or "\x00" in name or "\\" in name or name.startswith("/"):
        raise OoxmlPreflightError(f"OOXML entry has an unsafe path: {name!r}")
    if len(name) >= 2 and name[1] == ":":
        raise OoxmlPreflightError(f"OOXML entry has a drive-qualified path: {name!r}")
    candidate = name[:-1] if name.endswith("/") else name
    if not candidate:
        raise OoxmlPreflightError("OOXML entry has an empty normalized path")
    raw_parts = candidate.split("/")
    if any(part in {"", ".", ".."} for part in raw_parts):
        raise OoxmlPreflightError(f"OOXML entry has an unsafe normalized path: {name!r}")
    path = PurePosixPath(candidate)
    if path.is_absolute() or any(part == ".." for part in path.parts):
        raise OoxmlPreflightError(f"OOXML entry escapes the package root: {name!r}")


def _path_cache_key(source: object) -> tuple[object, ...] | None:
    if not isinstance(source, (str, os.PathLike, Path)):
        return None
    path = Path(source).resolve(strict=True)
    metadata = path.stat()
    return (
        str(path),
        metadata.st_dev,
        metadata.st_ino,
        metadata.st_size,
        metadata.st_mtime_ns,
        metadata.st_ctime_ns,
    )
