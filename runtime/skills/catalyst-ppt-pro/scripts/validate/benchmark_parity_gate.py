#!/usr/bin/env python3
"""Compare authored slides with an explicitly locked project quality benchmark.

Boundary: deterministic standalone Skill validation. It measures SVG text
surface and planned composition diversity; it does not choose benchmarks,
author content, or modify Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from typing import Any


SCHEMA = "catalyst.benchmark-parity-report.v1"
PROFILE_SCHEMA = "catalyst.benchmark-profile.v1"
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
TEXT_RE = re.compile(r">([^<>]+)<")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def svg_metrics(path: Path) -> dict[str, int]:
    text = path.read_text(encoding="utf-8", errors="ignore")
    fragments = [re.sub(r"\s+", "", item) for item in TEXT_RE.findall(text)]
    fragments = [item for item in fragments if item]
    return {
        "nonspace_chars": sum(len(item) for item in fragments),
        "text_elements": len(re.findall(r"<(?:text|tspan)\b", text)),
    }


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    profile_path = project / "analysis" / "benchmark_profile.json"
    spec_path = project / "presentation_spec.json"
    required = False
    if spec_path.is_file():
        spec = load(spec_path)
        benchmark = spec.get("quality_benchmark")
        required = isinstance(benchmark, dict) and benchmark.get("required") is True
    if not profile_path.is_file():
        if required:
            failures.append("quality benchmark is required but benchmark_profile.json is missing")
        return {
            "schema": SCHEMA,
            "status": "failed" if failures else "not-applicable",
            "project": str(project),
            "required": required,
            "pages": [],
            "failures": failures,
        }
    try:
        profile = load(profile_path)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        profile = {}
        failures.append(f"invalid benchmark profile: {exc}")
    if profile.get("schema") != PROFILE_SCHEMA:
        failures.append("benchmark profile schema is invalid")
    source = profile.get("source_reference")
    if not isinstance(source, dict) or not source.get("sha256"):
        failures.append("benchmark profile needs a fingerprinted source_reference")
    thresholds = profile.get("thresholds")
    if not isinstance(thresholds, dict):
        thresholds = {}
        failures.append("benchmark profile thresholds are missing")
    min_chars = thresholds.get("minimum_nonspace_chars")
    min_text = thresholds.get("minimum_text_elements")
    if not isinstance(min_chars, int) or min_chars < 1:
        failures.append("minimum_nonspace_chars must be a positive integer")
        min_chars = 1
    if not isinstance(min_text, int) or min_text < 1:
        failures.append("minimum_text_elements must be a positive integer")
        min_text = 1
    plan_path = project / "deck_plan.json"
    try:
        plan = load(plan_path)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        plan = {}
        failures.append(f"invalid deck_plan for benchmark parity: {exc}")
    slides = plan.get("slides") if isinstance(plan.get("slides"), list) else []
    pages: list[dict[str, Any]] = []
    for index, slide in enumerate(slides, start=1):
        if not isinstance(slide, dict) or str(slide.get("role", "")) in STRUCTURAL_ROLES:
            continue
        page = f"P{index:02d}"
        svg = project / "svg_output" / f"{page}.svg"
        if not svg.is_file():
            failures.append(f"missing benchmark SVG: {page}")
            continue
        metrics = svg_metrics(svg)
        page_failures: list[str] = []
        if metrics["nonspace_chars"] < min_chars:
            page_failures.append(
                f"nonspace chars {metrics['nonspace_chars']} < {min_chars}"
            )
        if metrics["text_elements"] < min_text:
            page_failures.append(
                f"text elements {metrics['text_elements']} < {min_text}"
            )
        if page_failures:
            failures.extend(f"{page}: {item}" for item in page_failures)
        pages.append({
            "page": page,
            "status": "failed" if page_failures else "passed",
            **metrics,
            "svg_sha256": sha256(svg),
        })
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "required": required,
        "profile_sha256": sha256(profile_path),
        "pages": pages,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate project benchmark parity.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "benchmark_parity_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst benchmark parity gate: {report['status']}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
