#!/usr/bin/env python3
"""Cache deterministic existing-deck analysis artifacts by source SHA-256.

Boundary: deterministic standalone Skill cache. It copies only task-local
analysis artifacts and never parses presentations, calls product services, or
chooses a revision strategy.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import time


SCHEMA = "catalyst.ppt-source-analysis-cache.v1"
TOOL_VERSION = "2026-08-05.1"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def project_file(project: Path, value: str) -> Path:
    raw = Path(value)
    if raw.is_absolute():
        raise ValueError(f"artifact must be project-relative: {value}")
    resolved = (project / raw).resolve()
    try:
        resolved.relative_to(project)
    except ValueError as exc:
        raise ValueError(f"artifact escapes project: {value}") from exc
    return resolved


def cache_root(project: Path, source_hash: str) -> Path:
    return project / "analysis" / "source-analysis-cache" / source_hash / TOOL_VERSION


def store(project: Path, source: Path, artifacts: list[str]) -> dict[str, object]:
    project = project.resolve()
    source = source.resolve()
    try:
        source.relative_to(project)
    except ValueError as exc:
        raise ValueError("source must already be staged inside the task project") from exc
    source_hash = sha256(source)
    root = cache_root(project, source_hash)
    if root.exists():
        raise RuntimeError("source analysis cache entry already exists")
    staging = root.with_name(root.name + ".part")
    if staging.exists():
        shutil.rmtree(staging)
    stored = staging / "artifacts"
    stored.mkdir(parents=True, exist_ok=False)
    try:
        entries: list[dict[str, object]] = []
        for index, relative in enumerate(artifacts, start=1):
            artifact = project_file(project, relative)
            if not artifact.is_file():
                raise RuntimeError(f"analysis artifact is missing: {relative}")
            staged = stored / f"{index:03d}-{artifact.name}"
            final_cached = root / "artifacts" / staged.name
            shutil.copy2(artifact, staged)
            entries.append({
                "project_path": relative,
                "sha256": sha256(artifact),
                "cached_path": str(final_cached.relative_to(project)),
            })
        receipt = {
            "schema": SCHEMA,
            "tool_version": TOOL_VERSION,
            "source_sha256": source_hash,
            "source_size_bytes": source.stat().st_size,
            "stored_at_ns": time.time_ns(),
            "artifacts": entries,
        }
        staged_receipt = staging / "receipt.json"
        staged_receipt.write_text(
            json.dumps(receipt, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        staging.rename(root)
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    path = root / "receipt.json"
    return {"status": "stored", "source_sha256": source_hash, "receipt": str(path)}


def lookup(
    project: Path,
    source: Path,
    artifacts: list[str] | None = None,
) -> dict[str, object]:
    project = project.resolve()
    source = source.resolve()
    try:
        source.relative_to(project)
    except ValueError as exc:
        raise ValueError("source must already be staged inside the task project") from exc
    source_hash = sha256(source)
    path = cache_root(project, source_hash) / "receipt.json"
    if not path.is_file():
        return {"status": "miss", "source_sha256": source_hash, "reason": "not-found"}
    payload = json.loads(path.read_text(encoding="utf-8"))
    if (
        not isinstance(payload, dict)
        or payload.get("schema") != SCHEMA
        or payload.get("tool_version") != TOOL_VERSION
        or payload.get("source_sha256") != source_hash
    ):
        return {"status": "miss", "source_sha256": source_hash, "reason": "stale-receipt"}
    entries = payload.get("artifacts")
    if not isinstance(entries, list):
        return {"status": "miss", "source_sha256": source_hash, "reason": "invalid-roster"}
    by_path = {
        entry.get("project_path"): entry
        for entry in entries
        if isinstance(entry, dict) and isinstance(entry.get("project_path"), str)
    }
    if not by_path:
        return {"status": "miss", "source_sha256": source_hash, "reason": "invalid-roster"}
    requested = artifacts or sorted(by_path)
    if artifacts and set(artifacts) != set(by_path):
        return {"status": "miss", "source_sha256": source_hash, "reason": "roster-changed"}
    for relative in requested:
        entry = by_path[relative]
        cached = project_file(project, str(entry.get("cached_path") or ""))
        if not cached.is_file() or entry.get("sha256") != sha256(cached):
            return {"status": "miss", "source_sha256": source_hash, "reason": "cache-corrupt"}
    for relative in requested:
        entry = by_path[relative]
        destination = project_file(project, relative)
        cached = project_file(project, str(entry["cached_path"]))
        if not destination.is_file() or sha256(destination) != entry.get("sha256"):
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(cached, destination)
    return {"status": "hit", "source_sha256": source_hash, "receipt": str(path)}


def main() -> int:
    parser = argparse.ArgumentParser(description="Reuse deterministic existing-PPT analysis.")
    parser.add_argument("action", choices=("lookup", "store"))
    parser.add_argument("project", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument(
        "--artifact",
        action="append",
        default=[],
        help="Project-relative artifact path. Required for store; lookup may reuse the stored roster.",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        project = args.project.resolve()
        source = args.source.resolve()
        if not source.is_file():
            raise ValueError("source is required")
        if args.action == "store" and not args.artifact:
            raise ValueError("store requires at least one --artifact")
        result = (
            lookup(project, source, args.artifact)
            if args.action == "lookup"
            else store(project, source, args.artifact)
        )
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        result = {"status": "failed", "error": str(exc)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT source analysis cache: {result['status']}")
        if result.get("error"):
            print(f"ERROR: {result['error']}")
    return 0 if result["status"] in {"hit", "miss", "stored"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
