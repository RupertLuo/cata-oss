#!/usr/bin/env python3
"""Validate brand-neutral quality parity against an approved golden profile.

Boundary: standalone Skill validation. It measures current project artifacts
and freshness against explicit thresholds; it does not copy golden content,
choose a brand style, author slides, or modify Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from typing import Any
import xml.etree.ElementTree as ET


SCHEMA = "catalyst.golden-parity-report.v1"
PROFILE_SCHEMA = "catalyst.golden-parity-profile.v1"
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
TEXT_RE = re.compile(r">([^<>]+)<")
EDITABLE_TAGS = {"text", "path", "rect", "line", "polyline", "polygon", "circle", "ellipse"}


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


def local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def number(element: ET.Element, name: str) -> float:
    try:
        return float(element.get(name) or "0")
    except ValueError:
        return 0.0


def svg_metrics(path: Path) -> dict[str, int]:
    content = path.read_text(encoding="utf-8", errors="ignore")
    fragments = [re.sub(r"\s+", "", item) for item in TEXT_RE.findall(content)]
    root = ET.fromstring(content)
    parents = {child: parent for parent in root.iter() for child in list(parent)}

    def effective_layer(element: ET.Element) -> str | None:
        current: ET.Element | None = element
        while current is not None:
            layer = current.get("data-pptx-layer")
            if layer:
                return layer
            current = parents.get(current)
        return None

    editable_nodes = 0
    full_slide_rasters = 0
    for elem in root.iter():
        layer = effective_layer(elem)
        tag = local(elem.tag)
        if tag in EDITABLE_TAGS and layer not in {"master", "layout"}:
            editable_nodes += 1
        if tag == "image" and layer not in {"master", "layout"}:
            if (
                number(elem, "x") <= 2
                and number(elem, "y") <= 2
                and number(elem, "width") >= 1276
                and number(elem, "height") >= 716
            ):
                full_slide_rasters += 1
    return {
        "nonspace_chars": sum(len(item) for item in fragments if item),
        "text_elements": sum(1 for elem in root.iter() if local(elem.tag) == "text"),
        "editable_nodes": editable_nodes,
        "full_slide_rasters": full_slide_rasters,
    }


def recorded_svg_hashes(report: dict[str, Any]) -> dict[str, str | None]:
    fingerprint = report.get("source_fingerprint")
    if not isinstance(fingerprint, dict):
        return {}
    files = fingerprint.get("files")
    if not isinstance(files, list):
        return {}
    return {
        str(item.get("file")): item.get("sha256")
        for item in files
        if isinstance(item, dict) and item.get("file")
    }


def positive_int(dimensions: dict[str, Any], key: str, failures: list[str]) -> int:
    value = dimensions.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        failures.append(f"golden dimension {key} must be a non-negative integer")
        return 0
    return value


def ratio(dimensions: dict[str, Any], key: str, failures: list[str]) -> float:
    value = dimensions.get(key)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1:
        failures.append(f"golden dimension {key} must be between 0 and 1")
        return 0.0
    return float(value)


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    profile_path = project / "analysis" / "golden_parity_profile.json"
    if not profile_path.is_file():
        return {
            "schema": SCHEMA,
            "status": "not-applicable",
            "reason": "golden-parity-profile-not-provided",
            "project": str(project),
            "metrics": {},
            "pages": [],
            "source_fingerprints": {},
            "failures": [],
        }
    try:
        profile = load_object(profile_path)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        return {
            "schema": SCHEMA,
            "status": "failed",
            "project": str(project),
            "metrics": {},
            "pages": [],
            "source_fingerprints": {},
            "failures": [f"invalid golden parity profile: {exc}"],
        }
    if profile.get("schema") != PROFILE_SCHEMA:
        failures.append("golden parity profile schema is invalid")
    if profile.get("template_policy") != "brand-neutral":
        failures.append("golden parity profile must use template_policy=brand-neutral")
    source_reference = profile.get("source_reference")
    if not isinstance(source_reference, dict) or not isinstance(source_reference.get("sha256"), str):
        failures.append("golden parity profile needs a fingerprinted source_reference")
    dimensions = profile.get("dimensions")
    if not isinstance(dimensions, dict):
        dimensions = {}
        failures.append("golden parity dimensions are missing")
    role_exceptions = profile.get("role_exceptions")
    if not isinstance(role_exceptions, list) or not all(isinstance(item, str) for item in role_exceptions):
        role_exceptions = sorted(STRUCTURAL_ROLES)
        failures.append("golden parity role_exceptions must be a string array")

    minimum_chars = positive_int(dimensions, "minimum_nonspace_chars", failures)
    minimum_text = positive_int(dimensions, "minimum_text_elements", failures)
    minimum_editable = positive_int(dimensions, "minimum_editable_nodes", failures)
    maximum_rasters = positive_int(dimensions, "maximum_full_slide_raster_count", failures)
    maximum_repeat = positive_int(dimensions, "maximum_consecutive_composition_repeat", failures)
    minimum_visible_ratio = ratio(dimensions, "minimum_visible_acceptance_ratio", failures)
    minimum_editable_ratio = ratio(dimensions, "minimum_editable_surface_ratio", failures)
    minimum_diversity_ratio = ratio(dimensions, "minimum_composition_diversity_ratio", failures)

    deck_path = project / "deck_plan.json"
    quality_path = project / "exports" / "svg_quality_report.json"
    geometry_path = project / "analysis" / "layout_geometry_report.json"
    visible_path = project / "analysis" / "visible_acceptance_report.json"
    representative_path = project / "analysis" / "representative_review_gate_report.json"
    template_path = project / "analysis" / "template_inheritance_report.json"
    representative_required = dimensions.get("representative_review_bound") is True
    required_paths = [deck_path, quality_path, geometry_path, visible_path]
    if representative_required:
        required_paths.append(representative_path)
    missing = [str(path) for path in required_paths if not path.is_file()]
    if missing:
        failures.extend(f"missing golden parity input: {path}" for path in missing)
        return {
            "schema": SCHEMA,
            "status": "failed",
            "project": str(project),
            "metrics": {},
            "pages": [],
            "source_fingerprints": {"profile": sha256(profile_path)},
            "failures": failures,
        }
    try:
        deck = load_object(deck_path)
        quality = load_object(quality_path)
        geometry = load_object(geometry_path)
        visible = load_object(visible_path)
        representative = load_object(representative_path) if representative_path.is_file() else None
        template = load_object(template_path) if template_path.is_file() else None
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        failures.append(f"invalid golden parity input: {exc}")
        deck, quality, geometry, visible, representative, template = {}, {}, {}, {}, None, None

    if dimensions.get("quality_zero_warnings") is True:
        summary = quality.get("summary")
        if not isinstance(summary, dict) or summary.get("errors") != 0 or summary.get("warnings") != 0:
            failures.append("final SVG quality does not prove zero errors and warnings")
    if dimensions.get("geometry_passed") is True and geometry.get("status") != "passed":
        failures.append("layout geometry did not pass")
    template_required = dimensions.get("template_inheritance_passed") is True
    if template_required and (not isinstance(template, dict) or template.get("status") != "passed"):
        failures.append("template inheritance did not pass")
    approved_review_hash = profile.get("approved_representative_review_sha256")
    if representative_required:
        if not isinstance(representative, dict) or representative.get("status") != "passed":
            failures.append("representative review gate did not pass")
        if not isinstance(approved_review_hash, str) or sha256(representative_path) != approved_review_hash:
            failures.append("golden profile is not bound to the approved representative review")

    slides = deck.get("slides") if isinstance(deck.get("slides"), list) else []
    svg_files = sorted((project / "svg_output").glob("P*.svg"))
    quality_hashes = recorded_svg_hashes(quality)
    geometry_fingerprint = geometry.get("source_fingerprint")
    geometry_hashes = {
        str(item.get("file")): item.get("sha256")
        for item in geometry_fingerprint.get("files", [])
        if isinstance(item, dict)
    } if isinstance(geometry_fingerprint, dict) else {}
    page_reports: list[dict[str, Any]] = []
    content_metrics: list[dict[str, Any]] = []
    signatures: list[str] = []
    total_rasters = 0
    editable_pages = 0
    for index, svg in enumerate(svg_files, start=1):
        page = f"P{index:02d}"
        slide = slides[index - 1] if index - 1 < len(slides) and isinstance(slides[index - 1], dict) else {}
        role = str(slide.get("role") or "content")
        metrics = svg_metrics(svg)
        total_rasters += metrics["full_slide_rasters"]
        if metrics["editable_nodes"] >= minimum_editable:
            editable_pages += 1
        page_failures: list[str] = []
        if dimensions.get("generation_route_inputs_fresh") is True:
            current_hash = sha256(svg)
            if quality_hashes.get(svg.name) != current_hash:
                page_failures.append("quality report is stale")
            if geometry_hashes.get(svg.name) != current_hash:
                page_failures.append("geometry report is stale")
        if role not in role_exceptions:
            if metrics["nonspace_chars"] < minimum_chars:
                page_failures.append(
                    f"nonspace chars {metrics['nonspace_chars']} < {minimum_chars}"
                )
            if metrics["text_elements"] < minimum_text:
                page_failures.append(
                    f"text elements {metrics['text_elements']} < {minimum_text}"
                )
            content_surface = slide.get("content_surface")
            signature = (
                str(content_surface.get("composition_signature") or "")
                if isinstance(content_surface, dict)
                else ""
            )
            if not signature:
                page_failures.append("composition signature is missing")
            else:
                signatures.append(signature)
            content_metrics.append(metrics)
        failures.extend(f"{page}: {item}" for item in page_failures)
        page_reports.append({
            "page": page,
            "role": role,
            "status": "passed" if not page_failures else "failed",
            **metrics,
            "svg_sha256": sha256(svg),
            "failures": page_failures,
        })

    visible_pages = visible.get("pages") if isinstance(visible.get("pages"), list) else []
    visible_passed = 0
    for item in visible_pages:
        if not isinstance(item, dict):
            continue
        statuses = [
            item.get("density_status"), item.get("font_status"),
            item.get("craft_status"), item.get("language_naturalness_status"),
            item.get("template_fidelity_status"),
        ]
        render = project / str(item.get("render_path") or "")
        fresh = render.is_file() and sha256(render) == item.get("render_sha256")
        if all(status == "passed" for status in statuses) and fresh:
            visible_passed += 1
    visible_ratio = visible_passed / len(svg_files) if svg_files else 0.0
    if visible_ratio + 1e-9 < minimum_visible_ratio:
        failures.append(
            f"visible acceptance ratio {visible_ratio:.3f} < {minimum_visible_ratio:.3f}"
        )

    editable_ratio = editable_pages / len(svg_files) if svg_files else 0.0
    if editable_ratio + 1e-9 < minimum_editable_ratio:
        failures.append(f"editable surface ratio {editable_ratio:.3f} < {minimum_editable_ratio:.3f}")
    if total_rasters > maximum_rasters:
        failures.append(f"full-slide raster count {total_rasters} > {maximum_rasters}")

    diversity_ratio = len(set(signatures)) / len(signatures) if signatures else 0.0
    if diversity_ratio + 1e-9 < minimum_diversity_ratio:
        failures.append(
            f"composition diversity ratio {diversity_ratio:.3f} < {minimum_diversity_ratio:.3f}"
        )
    longest_repeat = 0
    current_repeat = 0
    previous = None
    for signature in signatures:
        current_repeat = current_repeat + 1 if signature == previous else 1
        longest_repeat = max(longest_repeat, current_repeat)
        previous = signature
    if longest_repeat > maximum_repeat:
        failures.append(
            f"maximum consecutive composition repeat {longest_repeat} > {maximum_repeat}"
        )

    metrics = {
        "page_count": len(svg_files),
        "content_page_count": len(content_metrics),
        "visible_acceptance_ratio": visible_ratio,
        "editable_surface_ratio": editable_ratio,
        "full_slide_raster_count": total_rasters,
        "composition_diversity_ratio": diversity_ratio,
        "maximum_consecutive_composition_repeat": longest_repeat,
        "average_nonspace_chars": (
            sum(item["nonspace_chars"] for item in content_metrics) / len(content_metrics)
            if content_metrics else 0.0
        ),
        "average_text_elements": (
            sum(item["text_elements"] for item in content_metrics) / len(content_metrics)
            if content_metrics else 0.0
        ),
    }
    fingerprints = {
        "profile": sha256(profile_path),
        "deck_plan": sha256(deck_path),
        "quality_report": sha256(quality_path),
        "geometry_report": sha256(geometry_path),
        "visible_acceptance_report": sha256(visible_path),
        "representative_review_report": (
            sha256(representative_path) if representative_required else None
        ),
        "template_inheritance_report": sha256(template_path) if template_path.is_file() else None,
        "svg_output": {path.name: sha256(path) for path in svg_files},
    }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "template_policy": "brand-neutral",
        "metrics": metrics,
        "pages": page_reports,
        "source_fingerprints": fingerprints,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate golden-case quality parity.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "golden_parity_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst golden parity gate: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
