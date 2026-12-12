#!/usr/bin/env python3
"""Validate declared finance-page corpus coverage and concentration.

Boundary: deterministic standalone Skill validation. It checks manifest counts,
duplicates, family coverage, and source concentration only; it does not classify
slides, judge financial quality, or copy private source content.
"""

from __future__ import annotations

import argparse
from collections import Counter
import json
from pathlib import Path
from typing import Any


def validate(plan: dict[str, Any], stage: str) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    families = plan.get("families")
    targets = plan.get("targets", {}).get(stage, {})
    if not isinstance(families, list) or not families:
        return {
            "schema_version": 1,
            "status": "failed",
            "stage": stage,
            "failures": ["manifest must contain a non-empty families array"],
            "warnings": [],
        }

    page_field = "seed_pages" if stage == "seed" else "seed_pages_and_candidates"
    minimum_total = int(targets.get("minimum_total", 0))
    minimum_per_family = int(targets.get("minimum_per_family", 0))
    desired_per_family = int(targets.get("desired_per_family", minimum_per_family))
    max_source_share = float(targets.get("max_source_share", 1.0))

    all_pages: list[str] = []
    family_results: list[dict[str, Any]] = []
    for family in families:
        family_id = family.get("family")
        pages = family.get(page_field)
        if not isinstance(family_id, str) or not family_id:
            failures.append("every family must have a non-empty family id")
            continue
        if not isinstance(pages, list):
            failures.append(f"family '{family_id}' missing list '{page_field}'")
            pages = []
        invalid = [ref for ref in pages if not isinstance(ref, str) or ":" not in ref]
        if invalid:
            failures.append(f"family '{family_id}' contains invalid page references: {invalid}")
        valid_pages = [ref for ref in pages if isinstance(ref, str) and ":" in ref]
        count = len(valid_pages)
        if count < minimum_per_family:
            failures.append(
                f"family '{family_id}' has {count} page(s); minimum for stage '{stage}' is {minimum_per_family}"
            )
        elif count < desired_per_family:
            warnings.append(
                f"family '{family_id}' has {count} page(s); desired coverage is {desired_per_family}"
            )
        all_pages.extend(valid_pages)
        family_results.append({"family": family_id, "count": count})

    duplicates = sorted(ref for ref, count in Counter(all_pages).items() if count > 1)
    if duplicates:
        failures.append(f"page references assigned to multiple primary families: {duplicates}")

    unique_pages = sorted(set(all_pages))
    if len(unique_pages) < minimum_total:
        failures.append(
            f"stage '{stage}' has {len(unique_pages)} unique pages; minimum total is {minimum_total}"
        )

    source_counts = Counter(ref.split(":", 1)[0] for ref in unique_pages)
    concentration: dict[str, float] = {}
    for source, count in source_counts.items():
        share = count / len(unique_pages) if unique_pages else 0.0
        concentration[source] = round(share, 4)
        if share > max_source_share:
            warnings.append(
                f"source '{source}' contributes {share:.1%}; target maximum is {max_source_share:.1%}"
            )

    return {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "stage": stage,
        "page_field": page_field,
        "unique_page_count": len(unique_pages),
        "family_results": family_results,
        "source_counts": dict(sorted(source_counts.items())),
        "source_share": dict(sorted(concentration.items())),
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate finance corpus coverage metadata.")
    parser.add_argument("manifest", type=Path, help="Path to corpus coverage JSON")
    parser.add_argument("--stage", choices=("seed", "projected"), default="projected")
    parser.add_argument("--json", action="store_true", help="Print the full JSON report")
    args = parser.parse_args()

    manifest_path = args.manifest.resolve()
    plan = json.loads(manifest_path.read_text(encoding="utf-8"))
    report = validate(plan, args.stage)
    report["manifest"] = str(manifest_path)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT corpus coverage gate: {report['status']} ({args.stage})")
        for item in report.get("family_results", []):
            print(f"- {item['family']}: {item['count']}")
        for warning in report.get("warnings", []):
            print(f"WARNING: {warning}")
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
