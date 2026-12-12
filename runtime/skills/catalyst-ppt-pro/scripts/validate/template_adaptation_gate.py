#!/usr/bin/env python3
"""Validate deterministic candidates for adapting existing slides to a target template.

Boundary: standalone Skill validation. It checks fingerprints, inherited
structure, editability, rasterization and brand separation; it does not select
layouts, approve visual judgment, author slides, or touch Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
from typing import Any
import xml.etree.ElementTree as ET


SCHEMA = "catalyst.template-adaptation-report.v1"
PLAN_SCHEMA = "catalyst.template-adaptation-plan.v1"
REVIEW_SCHEMA = "catalyst.template-adaptation-review.v1"


def load_planner():
    path = Path(__file__).resolve().parents[1] / "plan" / "template_adaptation_plan.py"
    spec = importlib.util.spec_from_file_location("template_adaptation_plan_for_gate", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load template adaptation planner: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PLANNER = load_planner()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def element_by_id(root: ET.Element, element_id: str) -> list[ET.Element]:
    return [elem for elem in root.iter() if elem.get("id") == element_id]


def local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def numeric(element: ET.Element, name: str, default: float = 0.0) -> float:
    raw = element.get(name)
    try:
        return float(raw) if raw is not None else default
    except ValueError:
        return default


def full_slide_rasters(
    root: ET.Element,
    parents: dict[ET.Element, ET.Element],
) -> list[str]:
    findings: list[str] = []
    for elem in root.iter():
        if local(elem.tag) != "image":
            continue
        if effective_layer(elem, parents) in {"master", "layout"}:
            continue
        x = numeric(elem, "x")
        y = numeric(elem, "y")
        width = numeric(elem, "width")
        height = numeric(elem, "height")
        if x <= 2 and y <= 2 and width >= 1276 and height >= 716:
            findings.append(elem.get("id") or "(image without id)")
    return findings


def resolve_asset(svg: Path, href: str) -> Path | None:
    if not href or href.startswith(("data:", "http://", "https://", "#")):
        return None
    return (svg.parent / href).resolve()


def effective_layer(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
) -> str | None:
    current: ET.Element | None = element
    while current is not None:
        layer = current.get("data-pptx-layer")
        if layer:
            return layer
        current = parents.get(current)
    return None


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    plan_path = project / "analysis" / "template_adaptation_plan.json"
    try:
        plan = load_object(plan_path)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        return {
            "schema": SCHEMA,
            "status": "failed",
            "project": str(project),
            "pages": [],
            "source_fingerprints": {},
            "failures": [f"invalid template adaptation plan: {exc}"],
        }
    if plan.get("schema") != PLAN_SCHEMA or plan.get("status") != "passed":
        failures.append("template adaptation plan is not passed")
    recomputed = PLANNER.validate_project(project)
    if recomputed.get("status") != "passed":
        failures.extend(
            f"template adaptation plan: {item}" for item in recomputed.get("failures", [])
        )
    if plan.get("source_fingerprints") != recomputed.get("source_fingerprints"):
        failures.append("template adaptation plan source fingerprints are stale")
    if plan.get("pages") != recomputed.get("pages"):
        failures.append("template adaptation plan page facts are stale")

    review_path = project / "analysis" / "template_adaptation_review.json"
    review_pages: dict[str, dict[str, Any]] = {}
    if review_path.is_file():
        try:
            review = load_object(review_path)
            if review.get("schema") != REVIEW_SCHEMA:
                failures.append("template adaptation review schema is invalid")
            review_pages = {
                str(item.get("page")): item
                for item in review.get("pages", [])
                if isinstance(item, dict) and item.get("page")
            }
        except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
            failures.append(f"invalid template adaptation review: {exc}")

    page_reports: list[dict[str, Any]] = []
    for page_plan in plan.get("pages", []):
        if not isinstance(page_plan, dict):
            continue
        page = str(page_plan.get("page") or "")
        page_failures: list[str] = []
        candidate = project / "analysis" / "template-adaptation" / "candidates" / f"{page}.svg"
        target = project / str(page_plan.get("target_layout_svg") or "")
        if not candidate.is_file():
            page_failures.append("candidate is missing")
            failures.append(f"{page}: candidate is missing")
            page_reports.append({"page": page, "status": "failed", "failures": page_failures})
            continue
        try:
            root = ET.parse(candidate).getroot()
            target_root = ET.parse(target).getroot()
        except (OSError, ET.ParseError) as exc:
            page_failures.append(f"invalid candidate/target SVG: {exc}")
            failures.append(f"{page}: invalid candidate/target SVG")
            page_reports.append({"page": page, "status": "failed", "failures": page_failures})
            continue
        if root.get("data-template-adaptation-page") != page:
            page_failures.append("candidate page marker is missing")
        if root.get("data-template-adaptation-plan-sha256") != sha256(plan_path):
            page_failures.append("candidate is stale for the current plan")
        for attribute in ("data-pptx-master", "data-pptx-layout"):
            if root.get(attribute) != target_root.get(attribute):
                page_failures.append(f"candidate {attribute} differs from target Layout")

        target_inherited_ids = {
            elem.get("id")
            for elem in target_root.iter()
            if elem.get("id")
            and elem.get("data-pptx-layer") in {"master", "layout"}
        }
        candidate_ids = {
            elem.get("id") for elem in root.iter() if elem.get("id")
        }
        missing_inherited = target_inherited_ids - candidate_ids
        if missing_inherited:
            page_failures.append(
                f"candidate lost target inherited ids: {sorted(missing_inherited)[:8]}"
            )
        present_brand = set(page_plan.get("source_brand_ids", [])) & candidate_ids
        if present_brand:
            page_failures.append(f"source brand ids remain: {sorted(present_brand)}")
        for content_id in page_plan.get("content_ids", []):
            matches = element_by_id(root, content_id)
            if len(matches) != 1:
                page_failures.append(f"content id must appear exactly once: {content_id}")
            elif matches[0].get("data-pptx-layer") != "slide":
                page_failures.append(f"content id is not Slide-local: {content_id}")
        for extract in page_plan.get("text_extracts", []):
            output_id = str(extract.get("output_id") or "")
            matches = element_by_id(root, output_id)
            if len(matches) != 1 or matches[0].get("data-pptx-layer") != "slide":
                page_failures.append(f"text extract is missing or not Slide-local: {output_id}")

        parents = {child: parent for parent in root.iter() for child in list(parent)}
        raster_ids = full_slide_rasters(root, parents)
        if raster_ids:
            page_failures.append(f"full-slide raster detected: {raster_ids}")
        editable_nodes = sum(
            1
            for elem in root.iter()
            if local(elem.tag) in {"text", "path", "rect", "line", "polyline", "polygon", "circle", "ellipse"}
            and effective_layer(elem, parents) == "slide"
        )
        if editable_nodes < 1:
            page_failures.append("candidate has no editable Slide-local surface")

        protected = set(page_plan.get("protected_brand_asset_hashes", []))
        duplicated: list[str] = []
        if protected:
            for elem in root.iter():
                if local(elem.tag) != "image" or effective_layer(elem, parents) != "slide":
                    continue
                asset = resolve_asset(candidate, elem.get("href") or "")
                if asset is not None and asset.is_file() and sha256(asset) in protected:
                    duplicated.append(elem.get("id") or asset.name)
        if duplicated:
            page_failures.append(f"target protected brand asset duplicated on Slide: {duplicated}")

        if page_plan.get("recompose_required") is True:
            review_item = review_pages.get(page)
            if not isinstance(review_item, dict):
                page_failures.append("recomposition requires an approved review record")
            elif review_item.get("status") != "approved":
                page_failures.append("recomposition review is not approved")
            elif review_item.get("candidate_sha256") != sha256(candidate):
                page_failures.append("recomposition review is stale")

        failures.extend(f"{page}: {item}" for item in page_failures)
        page_reports.append({
            "page": page,
            "status": "passed" if not page_failures else "failed",
            "candidate": str(candidate),
            "candidate_sha256": sha256(candidate),
            "editable_slide_nodes": editable_nodes,
            "full_slide_raster_count": len(raster_ids),
            "failures": page_failures,
        })

    fingerprints = {
        "plan": sha256(plan_path),
        "spec": sha256(project / "analysis" / "template_adaptation_spec.json"),
        "review": sha256(review_path) if review_path.is_file() else None,
        "candidates": {
            item["page"]: item.get("candidate_sha256") for item in page_reports
        },
    }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "pages": page_reports,
        "source_fingerprints": fingerprints,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate template adaptation candidates.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "template_adaptation_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst template adaptation gate: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
