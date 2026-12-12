#!/usr/bin/env python3
"""Validate declared plans and actual SVG composition diversity.

Boundary: deterministic standalone Skill validation. It reads deck plans and
final SVG geometry, detects repeated composition motifs, and writes evidence;
it does not author slides, make financial judgments, call models, or touch
Catalyst product state.
"""

from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import re
from typing import Any
import xml.etree.ElementTree as ET


DIVERSITY_DIMENSIONS = (
    "silhouette",
    "reading_path",
    "hero_evidence",
    "visual_center",
    "connection_form",
)
STRUCTURAL_ROLES = {"cover", "agenda", "section", "section-divider", "closing", "signoff"}
APPROVAL_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
ACTUAL_REPORT_SCHEMA = "catalyst.actual-layout-diversity-report.v1"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def page_label(page: dict[str, Any], index: int) -> str:
    return f"page {page.get('page', index + 1)}"


def validate_plan(plan: dict[str, Any]) -> dict[str, Any]:
    """Keep the original declared-metadata gate for recipe compatibility."""
    pages = plan.get("pages")
    failures: list[str] = []
    warnings: list[str] = []
    adjacent_results: list[dict[str, Any]] = []

    if not isinstance(pages, list) or not pages:
        failures.append("plan must contain a non-empty 'pages' array")
        pages = []

    required = ("family", *DIVERSITY_DIMENSIONS)
    for index, page in enumerate(pages):
        if not isinstance(page, dict):
            failures.append(f"page {index + 1} must be an object")
            continue
        for field in required:
            value = page.get(field)
            if not isinstance(value, str) or not value.strip():
                failures.append(f"{page_label(page, index)} missing non-empty '{field}'")

    for index in range(len(pages) - 1):
        left = pages[index]
        right = pages[index + 1]
        if not isinstance(left, dict) or not isinstance(right, dict):
            continue
        left_label = page_label(left, index)
        right_label = page_label(right, index + 1)
        same_family = left.get("family") == right.get("family")
        differences = [
            field
            for field in DIVERSITY_DIMENSIONS
            if left.get(field) != right.get(field)
        ]
        result = {
            "pair": [left_label, right_label],
            "same_family": same_family,
            "different_dimensions": differences,
            "different_dimension_count": len(differences),
            "status": "passed",
        }
        pair_warnings: list[str] = []
        if same_family:
            pair_warnings.append(
                f"{left_label} and {right_label} reuse family '{left.get('family')}'"
            )
        if len(differences) < 3:
            pair_warnings.append(
                f"{left_label} and {right_label} differ in only {len(differences)} of 5 composition dimensions"
            )
        if pair_warnings:
            warnings.extend(f"diversity advisory: {item}" for item in pair_warnings)
            result["status"] = "advisory"
        result["advisories"] = pair_warnings
        adjacent_results.append(result)

    window_results: list[dict[str, Any]] = []
    if pages:
        window_size = min(10, len(pages))
        for start in range(0, len(pages) - window_size + 1):
            window = pages[start : start + window_size]
            families = [
                page.get("family")
                for page in window
                if isinstance(page, dict) and isinstance(page.get("family"), str)
            ]
            counts = Counter(families)
            overused = {family: count for family, count in counts.items() if count > 2}
            item = {
                "pages": [start + 1, start + window_size],
                "family_counts": dict(sorted(counts.items())),
                "overused": overused,
                "status": "passed" if not overused else "advisory",
            }
            window_results.append(item)
            for family, count in overused.items():
                warnings.append(
                    "diversity advisory: "
                    f"pages {start + 1}-{start + window_size} use family '{family}' {count} times; "
                    "inspect the rendered deck rhythm"
                )

    if len(pages) < 3:
        warnings.append("fewer than three pages: deck-level rhythm requires manual review")

    return {
        "schema_version": 1,
        "mode": "declared-plan",
        "status": "passed" if not failures else "failed",
        "page_count": len(pages),
        "dimensions": list(DIVERSITY_DIMENSIONS),
        "adjacent_pairs": adjacent_results,
        "windows": window_results,
        "warnings": warnings,
        "failures": failures,
    }


def _local_tag(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1] if isinstance(element.tag, str) else ""


def _viewbox(root: ET.Element) -> tuple[float, float, float, float]:
    raw = (root.get("viewBox") or "").replace(",", " ").split()
    if len(raw) != 4:
        raise ValueError("SVG root must declare a four-number viewBox")
    values = tuple(float(value) for value in raw)
    if values[2] <= 0 or values[3] <= 0:
        raise ValueError("SVG viewBox width and height must be positive")
    return values


def _safe_box(element: ET.Element) -> tuple[float, float, float, float] | None:
    raw = (element.get("data-layout-safe-box") or "").replace(",", " ").split()
    if len(raw) != 4:
        return None
    try:
        values = tuple(float(value) for value in raw)
    except ValueError:
        return None
    if values[2] <= 0 or values[3] <= 0:
        return None
    return values


def _top_level_containers(root: ET.Element) -> list[tuple[str, tuple[float, float, float, float]]]:
    containers: list[tuple[str, tuple[float, float, float, float]]] = []

    def visit(element: ET.Element, inside_container: bool) -> None:
        name = (element.get("data-layout-container") or "").strip()
        box = _safe_box(element)
        is_container = bool(name and box is not None)
        if is_container and not inside_container:
            containers.append((name, box))
        for child in element:
            if _local_tag(child) not in {"metadata", "defs", "style"}:
                visit(child, inside_container or is_container)

    visit(root, False)
    return containers


def _normalize_box(
    box: tuple[float, float, float, float],
    viewbox: tuple[float, float, float, float],
) -> tuple[float, float, float, float]:
    vx, vy, vw, vh = viewbox
    x, y, width, height = box
    return (
        max(0.0, min(1.0, (x - vx) / vw)),
        max(0.0, min(1.0, (y - vy) / vh)),
        max(0.0, min(1.0, width / vw)),
        max(0.0, min(1.0, height / vh)),
    )


def _meaningful_boxes(
    root: ET.Element,
    viewbox: tuple[float, float, float, float],
) -> list[dict[str, object]]:
    boxes: list[dict[str, object]] = []
    for name, raw_box in _top_level_containers(root):
        x, y, width, height = _normalize_box(raw_box, viewbox)
        area = width * height
        if area < 0.012 or height < 0.045:
            continue
        if y < 0.22 and height < 0.065:
            continue
        boxes.append({
            "name": name,
            "x": round(x, 4),
            "y": round(y, 4),
            "width": round(width, 4),
            "height": round(height, 4),
            "area": round(area, 4),
        })
    return boxes


def _box_iou(left: dict[str, object], right: dict[str, object]) -> float:
    lx, ly = float(left["x"]), float(left["y"])
    lw, lh = float(left["width"]), float(left["height"])
    rx, ry = float(right["x"]), float(right["y"])
    rw, rh = float(right["width"]), float(right["height"])
    overlap_w = max(0.0, min(lx + lw, rx + rw) - max(lx, rx))
    overlap_h = max(0.0, min(ly + lh, ry + rh) - max(ly, ry))
    intersection = overlap_w * overlap_h
    union = lw * lh + rw * rh - intersection
    return intersection / union if union > 0 else 0.0


def geometry_similarity(left: dict[str, Any], right: dict[str, Any]) -> float:
    left_boxes = list(left.get("boxes") or [])
    right_boxes = list(right.get("boxes") or [])
    if not left_boxes and not right_boxes:
        return 1.0
    candidates = sorted(
        (
            (_box_iou(left_box, right_box), li, ri)
            for li, left_box in enumerate(left_boxes)
            for ri, right_box in enumerate(right_boxes)
        ),
        reverse=True,
    )
    used_left: set[int] = set()
    used_right: set[int] = set()
    matched = 0.0
    for score, left_index, right_index in candidates:
        if score < 0.35:
            break
        if left_index in used_left or right_index in used_right:
            continue
        used_left.add(left_index)
        used_right.add(right_index)
        matched += score
    denominator = len(left_boxes) + len(right_boxes)
    box_score = (2.0 * matched / denominator) if denominator else 1.0
    left_motifs = set(left.get("motifs") or [])
    right_motifs = set(right.get("motifs") or [])
    motif_union = left_motifs | right_motifs
    motif_score = (
        len(left_motifs & right_motifs) / len(motif_union)
        if motif_union else 1.0
    )
    return round(0.8 * box_score + 0.2 * motif_score, 4)


def _geometry_token(box: dict[str, object]) -> str:
    quantized = [round(float(box[key]) * 10) for key in ("x", "y", "width", "height")]
    return "-".join(str(value) for value in quantized)


def extract_svg_signature(svg_path: Path) -> dict[str, Any]:
    root = ET.parse(svg_path).getroot()
    viewbox = _viewbox(root)
    boxes = _meaningful_boxes(root, viewbox)
    right_rail = any(
        float(box["x"]) >= 0.62
        and 0.12 <= float(box["width"]) <= 0.34
        and float(box["height"]) >= 0.30
        and float(box["y"]) < 0.62
        for box in boxes
    )
    left_rail = any(
        float(box["x"]) <= 0.10
        and 0.12 <= float(box["width"]) <= 0.34
        and float(box["height"]) >= 0.30
        and float(box["y"]) < 0.62
        for box in boxes
    )
    bottom_strip = any(
        float(box["y"]) >= 0.68
        and float(box["width"]) >= 0.55
        and float(box["height"]) <= 0.25
        for box in boxes
    )
    full_width_panel = any(
        float(box["width"]) >= 0.75 and float(box["height"]) >= 0.22
        for box in boxes
    )
    tall_body_zones = sum(
        1
        for box in boxes
        if float(box["height"]) >= 0.28 and float(box["y"]) < 0.68
    )
    motifs = [
        name
        for name, active in (
            ("right-rail", right_rail),
            ("left-rail", left_rail),
            ("bottom-strip", bottom_strip),
            ("full-width-panel", full_width_panel),
        )
        if active
    ]
    silhouette_parts = [f"body-zones-{min(tall_body_zones, 4)}"]
    silhouette_parts.extend(motifs)
    if not motifs:
        silhouette_parts.append("distributed")
    geometry_signature = "/".join(sorted(_geometry_token(box) for box in boxes))
    return {
        "svg": str(svg_path.resolve()),
        "boxes": boxes,
        "box_count": len(boxes),
        "motifs": motifs,
        "silhouette": "+".join(silhouette_parts),
        "geometry_signature": geometry_signature,
    }


def _deck_pages(plan: dict[str, Any]) -> dict[int, dict[str, Any]]:
    raw_pages = plan.get("slides") if isinstance(plan.get("slides"), list) else plan.get("pages")
    pages: dict[int, dict[str, Any]] = {}
    for index, page in enumerate(raw_pages or [], start=1):
        if not isinstance(page, dict):
            continue
        number = page.get("slide_number", page.get("page", index))
        try:
            pages[int(str(number).lstrip("Pp"))] = page
        except ValueError:
            continue
    return pages


def _approved_exception(page: dict[str, Any]) -> bool:
    content_surface = page.get("content_surface")
    if not isinstance(content_surface, dict):
        return False
    exception = content_surface.get("diversity_exception")
    if not isinstance(exception, dict) or not str(exception.get("reason") or "").strip():
        return False
    digest = str(exception.get("user_confirmation_sha256") or "").strip().lower()
    return bool(APPROVAL_SHA_RE.fullmatch(digest))


def _cluster_pages(pages: list[dict[str, Any]], threshold: float = 0.82) -> list[list[str]]:
    clusters: list[list[dict[str, Any]]] = []
    for page in pages:
        matched = False
        for cluster in clusters:
            if geometry_similarity(page, cluster[0]) >= threshold:
                cluster.append(page)
                matched = True
                break
        if not matched:
            clusters.append([page])
    return [[str(page["page"]) for page in cluster] for cluster in clusters]


def validate_svg_project(project: Path, *, current_page: str | None = None) -> dict[str, Any]:
    deck_plan_path = project / "deck_plan.json"
    deck_plan = json.loads(deck_plan_path.read_text(encoding="utf-8"))
    planned = _deck_pages(deck_plan)
    svg_files = sorted((project / "svg_output").glob("P*.svg"))
    if current_page:
        limit = int(current_page.upper().lstrip("P"))
        svg_files = [path for path in svg_files if int(path.stem[1:]) <= limit]
    pages: list[dict[str, Any]] = []
    warnings: list[str] = []
    failures: list[str] = []
    for svg_path in svg_files:
        number = int(svg_path.stem[1:])
        plan_page = planned.get(number, {})
        role = str(plan_page.get("role") or "content")
        signature = extract_svg_signature(svg_path)
        signature.update({
            "page": f"P{number:02d}",
            "slide_number": number,
            "role": role,
            "declared_composition_signature": (
                plan_page.get("content_surface", {}).get("composition_signature")
                if isinstance(plan_page.get("content_surface"), dict)
                else None
            ),
            "approved_exception": _approved_exception(plan_page),
        })
        pages.append(signature)

    content_pages = [page for page in pages if page["role"] not in STRUCTURAL_ROLES]
    adjacent: list[dict[str, Any]] = []
    for left, right in zip(content_pages, content_pages[1:]):
        similarity = geometry_similarity(left, right)
        repeated_right_rail = "right-rail" in left["motifs"] and "right-rail" in right["motifs"]
        same_silhouette = left["silhouette"] == right["silhouette"]
        exempt = bool(left["approved_exception"] or right["approved_exception"])
        reasons: list[str] = []
        if repeated_right_rail:
            reasons.append("consecutive content pages reuse a right-side rail")
        if same_silhouette and similarity >= 0.72:
            reasons.append(f"same actual silhouette with geometry similarity {similarity:.2f}")
        status = "passed" if not reasons or exempt else "advisory"
        adjacent.append({
            "pair": [left["page"], right["page"]],
            "similarity": similarity,
            "same_silhouette": same_silhouette,
            "repeated_right_rail": repeated_right_rail,
            "approved_exception": exempt,
            "status": status,
            "reasons": reasons,
        })
        if reasons and not exempt:
            warnings.append(
                f"diversity advisory: {left['page']} -> {right['page']}: "
                + "; ".join(reasons)
            )

    windows: list[dict[str, Any]] = []
    for start in range(max(0, len(content_pages) - 5)):
        window = content_pages[start : start + 6]
        counts = Counter(str(page["silhouette"]) for page in window)
        overused = {key: value for key, value in counts.items() if value > 2}
        windows.append({
            "pages": [page["page"] for page in window],
            "silhouette_counts": dict(counts),
            "overused": overused,
            "status": "advisory" if overused else "passed",
        })
        for silhouette, count in overused.items():
            warnings.append(
                "diversity advisory: "
                f"{window[0]['page']}-{window[-1]['page']}: actual silhouette {silhouette!r} "
                f"appears {count} times; inspect the rendered deck rhythm"
            )

    for index in range(len(content_pages) - 2):
        trio = content_pages[index : index + 3]
        if all("bottom-strip" in page["motifs"] for page in trio):
            if not any(bool(page["approved_exception"]) for page in trio):
                warnings.append(
                    "diversity advisory: "
                    f"{trio[0]['page']}-{trio[-1]['page']}: three consecutive content pages "
                    "reuse a full-width bottom strip"
                )

    clusters = _cluster_pages(content_pages)
    cluster_count = len(clusters)
    unique_ratio = cluster_count / len(content_pages) if content_pages else 0.0
    minimum_silhouettes = min(6, max(2, math.ceil(len(content_pages) * 0.4))) if content_pages else 0
    if len(content_pages) >= 4 and cluster_count < minimum_silhouettes:
        warnings.append(
            "diversity advisory: "
            f"actual geometry forms only {cluster_count} silhouette cluster(s); "
            f"suggested minimum is {minimum_silhouettes}; inspect the rendered deck rhythm"
        )
    if len(content_pages) >= 10 and unique_ratio < 0.70:
        warnings.append(
            "diversity advisory: "
            f"actual composition uniqueness is {unique_ratio:.1%}; suggested minimum is 70.0%; "
            "inspect the rendered deck rhythm"
        )
    awaiting_first_content = bool(current_page and pages and not content_pages)
    if not content_pages and not awaiting_first_content:
        failures.append("project has no non-structural SVG content pages")
    elif len(content_pages) < 4:
        warnings.append("fewer than four content pages: full-deck diversity requires manual review")

    candidate_pages = sorted({
        page
        for pair in adjacent
        if pair["status"] == "advisory"
        for page in pair["pair"]
    })
    if not candidate_pages:
        candidate_pages = [
            page
            for cluster in clusters
            if len(cluster) > 1
            for page in cluster
        ]

    return {
        "schema": ACTUAL_REPORT_SCHEMA,
        "mode": "actual-svg-geometry",
        "status": (
            "not-applicable"
            if awaiting_first_content
            else ("passed" if not failures else "failed")
        ),
        "next_state": (
            "await-first-content-page" if awaiting_first_content else "continue"
        ),
        "project": str(project.resolve()),
        "deck_plan": str(deck_plan_path.resolve()),
        "current_page": current_page,
        "page_count": len(pages),
        "content_page_count": len(content_pages),
        "thresholds": {
            "adjacent_same_silhouette_similarity": 0.72,
            "cluster_similarity": 0.82,
            "rolling_content_pages": 6,
            "same_silhouette_per_window": 2,
            "minimum_unique_ratio_for_long_deck": 0.70,
        },
        "summary": {
            "silhouette_cluster_count": cluster_count,
            "unique_geometry_ratio": round(unique_ratio, 4),
            "right_rail_pages": [page["page"] for page in content_pages if "right-rail" in page["motifs"]],
            "bottom_strip_pages": [page["page"] for page in content_pages if "bottom-strip" in page["motifs"]],
        },
        "source_fingerprint": {
            "deck_plan_sha256": sha256(deck_plan_path),
            "file_count": len(svg_files),
            "files": [
                {"file": path.name, "sha256": sha256(path)}
                for path in svg_files
            ],
        },
        "clusters": clusters,
        "multimodal_review_candidates": candidate_pages,
        "pages": pages,
        "adjacent_pairs": adjacent,
        "windows": windows,
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate declared layout metadata or actual project SVG geometry."
    )
    parser.add_argument("target", type=Path, help="layout-signatures JSON or project directory")
    parser.add_argument("--current-page", help="Evaluate project SVGs through P<NN>")
    parser.add_argument("--output", type=Path, help="Write the JSON report to this path")
    parser.add_argument("--json", action="store_true", help="Print the full JSON report")
    args = parser.parse_args()

    target = args.target.resolve()
    if target.is_dir():
        report = validate_svg_project(target, current_page=args.current_page)
        output = (
            args.output.resolve()
            if args.output
            else target / "analysis" / "layout_diversity_report.json"
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        report["report"] = str(output)
    else:
        plan = json.loads(target.read_text(encoding="utf-8"))
        report = validate_plan(plan)
        report["plan"] = str(target)
        if args.output:
            output = args.output.resolve()
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT layout diversity gate: {report['status']}")
        if report.get("mode") == "actual-svg-geometry":
            summary = report["summary"]
            print(
                f"- {report['content_page_count']} content page(s); "
                f"{summary['silhouette_cluster_count']} actual cluster(s); "
                f"unique ratio {summary['unique_geometry_ratio']:.1%}"
            )
        for warning in report["warnings"]:
            print(f"WARNING: {warning}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    awaiting_first_content = (
        report.get("status") == "not-applicable"
        and report.get("next_state") == "await-first-content-page"
        and report.get("failures") == []
    )
    return 0 if report["status"] == "passed" or awaiting_first_content else 1


if __name__ == "__main__":
    raise SystemExit(main())
