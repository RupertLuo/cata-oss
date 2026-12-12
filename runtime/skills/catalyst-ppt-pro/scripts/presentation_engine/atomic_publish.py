"""Atomic publication for deterministic PPT Pro artifacts.

Boundary: frozen standalone Skill deterministic storage utility. This module
owns file publication and capacity-error classification only; it does not
author content or interact with Catalyst product state.
"""

from __future__ import annotations

import errno
import json
import os
import shutil
import uuid
from pathlib import Path


_CAPACITY_ERRNOS = {
    errno.ENOSPC,
    getattr(errno, "EDQUOT", 122),
}
_CAPACITY_WINERRORS = {112, 1295, 1816}


class StorageCapacityError(OSError):
    """Terminal, retryable-after-cleanup local storage failure."""

    code = "ppt_pro_storage_full"
    action = "Free local disk space or quota, then retry the export."

    def __init__(self, destination: Path, cause: OSError) -> None:
        super().__init__(
            cause.errno,
            f"PPT Pro could not publish {destination}: local storage is full",
            str(destination),
        )
        self.destination = destination
        self.__cause__ = cause


def _is_capacity_error(error: OSError) -> bool:
    return error.errno in _CAPACITY_ERRNOS or getattr(error, "winerror", None) in _CAPACITY_WINERRORS


def _raise_typed(error: OSError, destination: Path) -> None:
    if _is_capacity_error(error):
        raise StorageCapacityError(destination, error) from error
    raise error


def _same_filesystem_parent(source: Path, destination: Path) -> bool:
    try:
        return source.parent.stat().st_dev == destination.parent.stat().st_dev
    except OSError:
        return False


def publish_file_atomically(source: Path, destination: Path) -> None:
    """Publish a complete candidate without exposing a partial destination.

    The source remains available when publication fails. If the candidate is
    on another filesystem, it is first copied and fsynced into a private sibling
    of the destination so the final replacement is still atomic.
    """

    source = Path(source)
    destination = Path(destination)
    staging: Path | None = None
    candidate = source
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not _same_filesystem_parent(source, destination):
            staging = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.part")
            with source.open("rb") as reader, staging.open("xb") as writer:
                shutil.copyfileobj(reader, writer, length=1024 * 1024)
                writer.flush()
                os.fsync(writer.fileno())
            candidate = staging
        else:
            with source.open("rb+") as candidate_stream:
                os.fsync(candidate_stream.fileno())
        os.replace(candidate, destination)
    except OSError as error:
        if staging is not None:
            try:
                staging.unlink(missing_ok=True)
            except OSError:
                pass
        _raise_typed(error, destination)


def _fsync_parent_best_effort(path: Path) -> None:
    """Persist a directory entry when the host exposes a syncable directory fd."""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError:
        return
    try:
        os.fsync(descriptor)
    except OSError:
        # Windows and some network filesystems do not expose directory fsync.
        pass
    finally:
        os.close(descriptor)


def write_json_atomically(destination: Path, payload: object) -> None:
    """Durably replace one JSON authority without exposing partial state."""
    destination = Path(destination)
    staging = destination.with_name(
        f".{destination.name}.{uuid.uuid4().hex}.part"
    )
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        encoded = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode(
            "utf-8"
        )
        with staging.open("xb") as writer:
            writer.write(encoded)
            writer.flush()
            os.fsync(writer.fileno())
        os.replace(staging, destination)
        _fsync_parent_best_effort(destination.parent)
    except OSError as error:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        _raise_typed(error, destination)
