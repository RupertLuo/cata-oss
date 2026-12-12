#!/usr/bin/env python3
"""Shared evidence contracts for deterministic Catalyst PPT gates.

Boundary: deterministic standalone Skill validation support. It validates
content hashes, project-contained paths, and quality-report schemas; it does
not author slides, make business judgments, or touch Catalyst product state.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Iterable

from scripts.presentation_engine.schema_identity import accepted_schemas, product_schema

QUALITY_REPORT_SCHEMA = product_schema("svg-quality-report.v1")
QUALITY_REPORT_SCHEMAS = accepted_schemas("svg-quality-report.v1")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json_object(path: Path) -> tuple[dict[str, Any] | None, list[str]]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        return None, [f"invalid JSON report {path}: {exc}"]
    if not isinstance(value, dict):
        return None, [f"JSON report root must be an object: {path}"]
    return value, []


def project_file(project: Path, value: object) -> Path | None:
    """Resolve one project-relative regular-file path without allowing escape."""
    if not isinstance(value, str) or not value.strip():
        return None
    raw = Path(value)
    if raw.is_absolute():
        return None
    resolved = (project.resolve() / raw).resolve()
    try:
        resolved.relative_to(project.resolve())
    except ValueError:
        return None
    return resolved


def quality_report_failures(
    report: dict[str, Any],
    *,
    expected_stage: str,
    expected_files: Iterable[Path],
    require_zero_warnings: bool = True,
) -> list[str]:
    """Validate a quality report against exact current source bytes.

    The upstream quality checker has historically omitted a top-level status,
    so absence remains compatible. If a status is present, only ``passed`` is
    releasable. Unknown/partial/blocked states always fail closed.
    """
    failures: list[str] = []
    files = list(expected_files)
    if report.get("schema") not in QUALITY_REPORT_SCHEMAS:
        failures.append("quality report schema is invalid")
    if report.get("stage") != expected_stage:
        failures.append(
            f"quality report stage is {report.get('stage')!r}, expected {expected_stage!r}"
        )
    status = report.get("status")
    if status is not None and status != "passed":
        failures.append(f"quality report status is not releasable: {status!r}")

    summary = report.get("summary")
    if not isinstance(summary, dict):
        failures.append("quality report summary is missing or invalid")
    else:
        if summary.get("errors") != 0:
            failures.append("quality report does not prove zero errors")
        warning_count = summary.get("warnings")
        if require_zero_warnings and warning_count != 0:
            failures.append("quality report does not prove zero unresolved warnings")

    fingerprint = report.get("source_fingerprint")
    if not isinstance(fingerprint, dict):
        failures.append("quality report source fingerprint is missing")
        return failures
    if fingerprint.get("algorithm") != "sha256":
        failures.append("quality report source fingerprint algorithm is not sha256")
    if fingerprint.get("file_count") != len(files):
        failures.append("quality report source file count is stale")
    entries = fingerprint.get("files")
    if not isinstance(entries, list):
        failures.append("quality report source file list is missing")
        return failures
    recorded: dict[str, str] = {}
    duplicate_names: set[str] = set()
    for item in entries:
        if not isinstance(item, dict):
            failures.append("quality report contains an invalid source entry")
            continue
        name = item.get("file")
        digest = item.get("sha256")
        if not isinstance(name, str) or not isinstance(digest, str):
            failures.append("quality report contains an incomplete source entry")
            continue
        if name in recorded:
            duplicate_names.add(name)
        recorded[name] = digest
    if duplicate_names:
        failures.append(
            "quality report contains duplicate source entries: "
            + ", ".join(sorted(duplicate_names))
        )
    expected_names = {path.name for path in files}
    if set(recorded) != expected_names:
        failures.append("quality report source roster does not match current SVG files")
    for path in files:
        if not path.is_file() or recorded.get(path.name) != sha256_file(path):
            failures.append(f"quality report is stale for {path.name}")
    return failures


def validate_quality_report_path(
    path: Path,
    *,
    expected_stage: str,
    expected_files: Iterable[Path],
    require_zero_warnings: bool = True,
) -> tuple[dict[str, Any] | None, list[str]]:
    report, failures = read_json_object(path)
    if report is None:
        return None, failures
    failures.extend(
        quality_report_failures(
            report,
            expected_stage=expected_stage,
            expected_files=expected_files,
            require_zero_warnings=require_zero_warnings,
        )
    )
    return report, failures
