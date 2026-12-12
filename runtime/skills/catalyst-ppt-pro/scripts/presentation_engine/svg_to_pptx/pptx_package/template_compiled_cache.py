"""Persistent cache for hydrated template SVG XML.

Boundary: deterministic standalone PPTX export infrastructure. It stores and
restores validated XML parse results keyed by exact local file state; it does
not author slides, select layouts, relax template validation, or call Catalyst
product services.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from pathlib import Path
import tempfile
from typing import Iterable


SCHEMA = "catalyst.template-compiled-parse-cache.v1"
PAYLOAD_STORE_RELATIVE = Path("templates") / "native_payloads.json.gz"


def _file_state(path: Path) -> dict[str, str]:
    resolved = path.resolve()
    digest = hashlib.sha256()
    with resolved.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return {
        "path": str(resolved),
        "sha256": digest.hexdigest(),
    }


def _payload_store_for(svg_path: Path) -> Path | None:
    start = svg_path.resolve().parent
    for base in (start, *start.parents):
        candidate = base / PAYLOAD_STORE_RELATIVE
        if candidate.is_file():
            return candidate.resolve()
    return None


def _entry_state(svg_path: Path) -> dict[str, object]:
    payload_store = _payload_store_for(svg_path)
    return {
        "svg": _file_state(svg_path),
        "payload_store": (
            _file_state(payload_store) if payload_store is not None else None
        ),
    }


def _load_document(cache_path: Path) -> dict[str, object]:
    try:
        with gzip.open(cache_path, "rt", encoding="utf-8") as stream:
            payload = json.load(stream)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {"schema": SCHEMA, "entries": {}}
    if not isinstance(payload, dict) or payload.get("schema") != SCHEMA:
        return {"schema": SCHEMA, "entries": {}}
    entries = payload.get("entries")
    if not isinstance(entries, dict):
        return {"schema": SCHEMA, "entries": {}}
    return payload


def load_compiled_roots(
    cache_path: Path,
    svg_paths: Iterable[Path],
) -> tuple[dict[Path, str], dict[str, int]]:
    """Return fresh cached XML strings without opening the source SVG bodies."""
    unique = sorted({path.resolve() for path in svg_paths}, key=str)
    stats = {
        "requested": len(unique),
        "hits": 0,
        "misses": 0,
        "invalid_entries": 0,
    }
    if not cache_path.is_file():
        stats["misses"] = len(unique)
        return {}, stats
    document = _load_document(cache_path)
    raw_entries = document.get("entries")
    entries = raw_entries if isinstance(raw_entries, dict) else {}
    restored: dict[Path, str] = {}
    for path in unique:
        entry = entries.get(str(path))
        if not isinstance(entry, dict):
            stats["misses"] += 1
            continue
        xml = entry.get("xml")
        state = entry.get("state")
        try:
            current_state = _entry_state(path)
        except OSError:
            stats["misses"] += 1
            stats["invalid_entries"] += 1
            continue
        if not isinstance(xml, str) or state != current_state:
            stats["misses"] += 1
            stats["invalid_entries"] += 1
            continue
        restored[path] = xml
        stats["hits"] += 1
    return restored, stats


def persist_compiled_roots(
    cache_path: Path,
    roots: dict[Path, str],
) -> dict[str, int]:
    """Atomically merge current hydrated roots into one compressed cache file."""
    document = _load_document(cache_path) if cache_path.is_file() else {
        "schema": SCHEMA,
        "entries": {},
    }
    raw_entries = document.get("entries")
    entries = raw_entries if isinstance(raw_entries, dict) else {}
    written = 0
    for path, xml in sorted(roots.items(), key=lambda item: str(item[0])):
        resolved = path.resolve()
        try:
            state = _entry_state(resolved)
        except OSError:
            continue
        value = {"state": state, "xml": xml}
        if entries.get(str(resolved)) != value:
            entries[str(resolved)] = value
            written += 1
    if written == 0 and cache_path.is_file():
        return {"entries": len(entries), "written": 0}
    payload = {"schema": SCHEMA, "entries": entries}
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            prefix=f".{cache_path.name}.",
            suffix=".tmp",
            dir=cache_path.parent,
            delete=False,
        ) as temporary:
            temporary_path = Path(temporary.name)
        with gzip.open(temporary_path, "wt", encoding="utf-8") as stream:
            json.dump(payload, stream, ensure_ascii=False, separators=(",", ":"))
        os.replace(temporary_path, cache_path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()
    return {"entries": len(entries), "written": written}
