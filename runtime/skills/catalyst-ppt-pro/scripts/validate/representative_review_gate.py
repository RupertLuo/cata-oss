#!/usr/bin/env python3
"""Validate the three-page representative review before long-deck scaling.

Boundary: deterministic standalone Skill validation. It verifies review
artifacts and explicit approval; it does not create previews or infer approval.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any


SCHEMA = "catalyst.representative-review-gate.v1"
REVIEW_SCHEMA = "catalyst.representative-review.v1"
ARCHETYPES = {"principle", "route", "comparison"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def project_file(project: Path, value: object) -> Path | None:
    if not isinstance(value, str) or not value.strip() or Path(value).is_absolute():
        return None
    path = (project / value).resolve()
    try:
        path.relative_to(project)
    except ValueError:
        return None
    return path


def planned_content_pages(project: Path) -> int:
    try:
        plan = json.loads((project / "deck_plan.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return 0
    structural = {"cover", "agenda", "section-divider", "section", "closing", "appendix-divider"}
    return sum(
        isinstance(slide, dict) and str(slide.get("role", "")) not in structural
        for slide in plan.get("slides", [])
    )


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    count = planned_content_pages(project)
    if count < 10:
        return {
            "schema": SCHEMA, "status": "not-applicable", "project": str(project),
            "planned_content_pages": count, "failures": [],
        }
    failures: list[str] = []
    review_path = project / "analysis" / "representative_review.json"
    try:
        review = json.loads(review_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        review = {}
        failures.append(f"missing or invalid representative review: {exc}")
    if review.get("schema") != REVIEW_SCHEMA:
        failures.append("representative review schema is invalid")
    if review.get("status") != "approved":
        failures.append("representative review has not been explicitly approved")
    if not isinstance(review.get("user_confirmation"), str) or not review["user_confirmation"].strip():
        failures.append("representative review lacks explicit user confirmation evidence")
    pages = review.get("pages")
    if not isinstance(pages, list) or len(pages) != 3:
        failures.append("representative review must contain exactly three pages")
        pages = []
    seen: set[str] = set()
    for item in pages:
        if not isinstance(item, dict):
            failures.append("representative review page must be an object")
            continue
        archetype = str(item.get("archetype", ""))
        seen.add(archetype)
        artifact = project_file(project, item.get("artifact"))
        if artifact is None or not artifact.is_file():
            failures.append(f"representative {archetype} artifact is missing or unsafe")
        elif item.get("sha256") != sha256(artifact):
            failures.append(f"representative {archetype} artifact hash is stale")
        for key in ("density_status", "font_status", "craft_status", "benchmark_status"):
            if item.get(key) != "passed":
                failures.append(f"representative {archetype} {key} did not pass")
    if seen != ARCHETYPES:
        failures.append("representative pages must cover principle, route, and comparison")
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "planned_content_pages": count,
        "review_sha256": sha256(review_path) if review_path.is_file() else None,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate representative-page approval.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "representative_review_gate_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst representative review gate: {report['status']}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
