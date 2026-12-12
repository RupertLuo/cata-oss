#!/usr/bin/env python3
"""Validate that a PPTX contains only the reviewed visible SVG Slide surface.

Boundary: deterministic standalone Skill validation. This gate compares
authored SVG visibility, converter trace, final Slide-local OOXML, and the
retained clean export base; it does not author slides or touch Catalyst state.
"""

from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import posixpath
import re
from typing import Any
from xml.etree import ElementTree as ET
import zipfile


SCHEMA = "catalyst.pptx-export-surface-report.v1"
SVG_NS = "http://www.w3.org/2000/svg"
P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
DRAWABLE_TAGS = {"sp", "pic", "graphicFrame", "grpSp", "cxnSp"}
CONVERTIBLE_SVG_TAGS = {
    "rect", "circle", "ellipse", "line", "path", "polygon", "polyline",
    "text", "image", "g", "svg",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_style(value: str | None) -> dict[str, str]:
    result: dict[str, str] = {}
    for declaration in (value or "").split(";"):
        if ":" not in declaration:
            continue
        key, raw = declaration.split(":", 1)
        result[key.strip().lower()] = raw.strip()
    return result


def is_geometry_carrier(elem: ET.Element) -> bool:
    return (
        elem.get("data-pptx-part") == "geometry"
        and elem.get("data-pptx-object") in {"shape", "connector"}
        and elem.get("data-pptx-frame") is not None
    )


def is_hidden_root(elem: ET.Element) -> bool:
    if is_geometry_carrier(elem):
        return False
    style = parse_style(elem.get("style"))
    display = (style.get("display") or elem.get("display") or "").strip().lower()
    visibility = (
        style.get("visibility") or elem.get("visibility") or ""
    ).strip().lower()
    return display == "none" or visibility in {"hidden", "collapse"}


def normalize_text(value: str) -> str:
    return re.sub(r"\s+", "", value or "").strip()


def is_distinctive_hidden_text(value: str) -> bool:
    """Avoid treating short labels legitimately reused by new content as leaks."""
    cjk_count = len(re.findall(r"[\u3400-\u9fff]", value))
    return cjk_count >= 6 or len(value) >= 20


def svg_visibility_facts(path: Path) -> dict[str, Any]:
    root = ET.parse(path).getroot()
    hidden_roots: list[ET.Element] = []
    visible_text: list[str] = []
    hidden_text: list[str] = []
    source_inventory: list[dict[str, object]] = []

    def walk(elem: ET.Element, path: str, ancestor_hidden: bool = False) -> None:
        tag = local_name(elem.tag)
        if tag in {"defs", "title", "desc", "metadata", "style"}:
            return
        current_hidden = ancestor_hidden or is_hidden_root(elem)
        if current_hidden and not ancestor_hidden:
            hidden_roots.append(elem)
        if tag in CONVERTIBLE_SVG_TAGS and not ancestor_hidden:
            item: dict[str, object] = {
                "path": path,
                "tag": tag,
                "visibility": "hidden-root" if current_hidden else "visible",
            }
            if elem.get("id"):
                item["id"] = elem.get("id")
            source_inventory.append(item)
        if tag == "text":
            value = normalize_text("".join(elem.itertext()))
            if value:
                (hidden_text if current_hidden else visible_text).append(value)
        for index, child in enumerate(list(elem), start=1):
            child_tag = local_name(child.tag)
            walk(child, f"{path}/{child_tag}[{index}]", current_hidden)

    for index, child in enumerate(list(root), start=1):
        tag = local_name(child.tag)
        walk(child, f"/svg/{tag}[{index}]")
    hidden_ids = [
        elem.get("id")
        for elem in hidden_roots
        if elem.get("id")
    ]
    visible_counter = Counter(visible_text)
    forbidden_counter = Counter(hidden_text)
    forbidden_counter.subtract(visible_counter)
    forbidden = sorted(
        value
        for value, count in forbidden_counter.items()
        if count > 0 and is_distinctive_hidden_text(value)
    )
    return {
        "hidden_root_count": len(hidden_roots),
        "hidden_root_ids": hidden_ids,
        "forbidden_hidden_text": forbidden,
        "source_visibility_inventory": source_inventory,
    }


def slide_number(name: str) -> int:
    match = re.search(r"slide(\d+)\.xml$", name)
    return int(match.group(1)) if match else 0


def slide_parts(package: zipfile.ZipFile) -> list[str]:
    return sorted(
        (
            name
            for name in package.namelist()
            if re.fullmatch(r"ppt/slides/slide\d+\.xml", name)
        ),
        key=slide_number,
    )


def slide_surface(package: zipfile.ZipFile, part: str) -> dict[str, Any]:
    root = ET.fromstring(package.read(part))
    ids = {
        int(item.get("id", "0"))
        for item in root.findall(f".//{{{P_NS}}}cNvPr")
        if item.get("id", "0").isdigit() and item.get("id") != "1"
    }
    text = normalize_text(
        "".join(item.text or "" for item in root.findall(f".//{{{A_NS}}}t"))
    )
    drawable_count = sum(
        1
        for item in root.iter()
        if isinstance(item.tag, str) and local_name(item.tag) in DRAWABLE_TAGS
    )
    return {"shape_ids": ids, "text": text, "drawable_count": drawable_count}


def clean_base_failures(path: Path, expected_pptx: Path) -> tuple[list[str], dict[str, Any]]:
    failures: list[str] = []
    facts: dict[str, Any] = {"path": str(path)}
    if not path.is_file():
        return [f"missing retained clean export base: {path}"], facts
    try:
        with zipfile.ZipFile(expected_pptx) as final_package, zipfile.ZipFile(path) as clean:
            final_slides = slide_parts(final_package)
            clean_slides = slide_parts(clean)
            final_names = set(final_package.namelist())
            clean_names = set(clean.namelist())
            facts.update({
                "sha256": sha256(path),
                "slide_count": len(clean_slides),
            })
            if len(clean_slides) != len(final_slides):
                failures.append("clean export base Slide count differs from final PPTX")
            required_package_parts = {
                "[Content_Types].xml",
                "ppt/presentation.xml",
                "ppt/_rels/presentation.xml.rels",
            }
            for required in sorted(required_package_parts):
                if required not in final_names or required not in clean_names:
                    failures.append(f"clean/final package is missing required part: {required}")
            structural_hashes: dict[str, str] = {}
            for roster in ("ppt/theme/", "ppt/slideMasters/", "ppt/slideLayouts/"):
                final_parts = {name for name in final_names if name.startswith(roster)}
                clean_parts = {name for name in clean_names if name.startswith(roster)}
                if not final_parts or final_parts != clean_parts:
                    failures.append(
                        f"clean export base does not preserve final {roster.rstrip('/')} roster"
                    )
                    continue
                for part_name in sorted(final_parts):
                    final_digest = hashlib.sha256(final_package.read(part_name)).hexdigest()
                    clean_digest = hashlib.sha256(clean.read(part_name)).hexdigest()
                    structural_hashes[part_name] = clean_digest
                    if final_digest != clean_digest:
                        failures.append(
                            f"clean export base changed structural part: {part_name}"
                        )
            layout_targets: list[str | None] = []
            for index, part in enumerate(clean_slides):
                surface = slide_surface(clean, part)
                if surface["drawable_count"]:
                    failures.append(f"clean export base retains Slide-local content: {part}")
                rels = part.replace("ppt/slides/", "ppt/slides/_rels/") + ".rels"
                final_rels = final_slides[index].replace(
                    "ppt/slides/", "ppt/slides/_rels/"
                ) + ".rels" if index < len(final_slides) else rels
                if rels not in clean_names or final_rels not in final_names:
                    failures.append(f"clean export base is missing Layout relationship: {rels}")
                    layout_targets.append(None)
                    continue
                rel_root = ET.fromstring(clean.read(rels))
                final_rel_root = ET.fromstring(final_package.read(final_rels))
                layout_rels = [
                    item for item in rel_root
                    if str(item.get("Type", "")).endswith("/slideLayout")
                ]
                final_layout_rels = [
                    item for item in final_rel_root
                    if str(item.get("Type", "")).endswith("/slideLayout")
                ]
                if len(list(rel_root)) != 1 or len(layout_rels) != 1:
                    failures.append(f"clean export base has non-Layout Slide relationships: {rels}")
                    layout_targets.append(None)
                    continue
                if len(final_layout_rels) != 1:
                    failures.append(f"final PPTX has invalid Layout relationship: {final_rels}")
                    layout_targets.append(None)
                    continue
                target = str(layout_rels[0].get("Target", ""))
                final_target = str(final_layout_rels[0].get("Target", ""))
                layout_targets.append(target)
                if target != final_target:
                    failures.append(
                        f"clean export base Layout target differs from final PPTX: {part}"
                    )
                resolved_target = posixpath.normpath(
                    posixpath.join(posixpath.dirname(part), target)
                )
                if resolved_target not in clean_names or resolved_target not in final_names:
                    failures.append(
                        f"Slide Layout relationship target is missing: {resolved_target}"
                    )
            facts["structural_part_hashes"] = structural_hashes
            facts["slide_layout_targets"] = layout_targets
    except (OSError, zipfile.BadZipFile, ET.ParseError) as exc:
        failures.append(f"invalid clean export base: {exc}")
    return failures, facts


def select_pptx(project: Path, explicit: Path | None) -> Path | None:
    if explicit is not None:
        return explicit.resolve()
    receipt_path = project / "exports" / "current_export_receipt.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        output = receipt.get("output")
        if not isinstance(output, dict):
            return None
        candidate = Path(str(output.get("path", "")))
        candidate = candidate if candidate.is_absolute() else project / candidate
        candidate = candidate.resolve()
        candidate.relative_to(project.resolve())
        if not candidate.is_file() or output.get("sha256") != sha256(candidate):
            return None
        return candidate
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def validate(project: Path, pptx: Path, trace_path: Path, clean_base: Path) -> dict[str, Any]:
    failures: list[str] = []
    svg_files = sorted((project / "svg_output").glob("P*.svg"))
    if not svg_files:
        failures.append("no authored SVG pages found")
    try:
        trace = json.loads(trace_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        trace = {}
        failures.append(f"invalid or missing conversion trace: {trace_path}: {exc}")
    if trace.get("schema") != "catalyst.svg-to-pptx-conversion-trace.v2":
        failures.append("conversion trace schema is missing or stale")
    raw_trace_slides = trace.get("slides")
    if not isinstance(raw_trace_slides, list):
        raw_trace_slides = []
        failures.append("conversion trace slide roster is missing")
    trace_slides: dict[int, dict[str, Any]] = {}
    for item in raw_trace_slides:
        if not isinstance(item, dict) or not isinstance(item.get("slide_num"), int):
            failures.append("conversion trace contains an invalid slide entry")
            continue
        number = int(item["slide_num"])
        if number in trace_slides:
            failures.append(f"conversion trace repeats slide {number}")
        trace_slides[number] = item
    if trace.get("slide_count") != len(svg_files):
        failures.append("conversion trace slide count differs from authored SVG count")
    if not trace.get("output") or Path(str(trace["output"])).resolve() != pptx.resolve():
        failures.append("conversion trace is bound to a different PPTX")
    if not pptx.is_file() or trace.get("output_sha256") != sha256(pptx):
        failures.append("conversion trace output hash is stale for the final PPTX")

    page_reports: list[dict[str, Any]] = []
    try:
        package = zipfile.ZipFile(pptx)
    except (OSError, zipfile.BadZipFile) as exc:
        package = None
        failures.append(f"invalid final PPTX: {pptx}: {exc}")
    if package is not None:
        with package:
            parts = slide_parts(package)
            if len(parts) != len(svg_files):
                failures.append("final PPTX Slide count differs from authored SVG count")
            for index, svg_path in enumerate(svg_files, start=1):
                facts = svg_visibility_facts(svg_path)
                trace_slide = trace_slides.get(index, {})
                events = trace_slide.get("events", []) if isinstance(trace_slide, dict) else []
                if not isinstance(events, list):
                    events = []
                    failures.append(f"{svg_path.name}: conversion trace events are invalid")
                page_failures: list[str] = []
                if trace_slide.get("svg_sha256") != sha256(svg_path):
                    page_failures.append("conversion trace is stale for current SVG bytes")
                if trace_slide.get("source_visibility_inventory") != facts[
                    "source_visibility_inventory"
                ]:
                    page_failures.append("conversion trace source visibility roster is stale")
                skip_events = [
                    item for item in events
                    if isinstance(item, dict)
                    and item.get("decision") == "skip"
                    and str(item.get("reason", "")).endswith("-subtree")
                ]
                skip_ids = {str(item.get("id")) for item in skip_events if item.get("id")}
                hidden_ids = set(facts["hidden_root_ids"])
                expected_ids = {
                    int(item["shape_id"])
                    for item in events
                    if isinstance(item, dict)
                    and item.get("decision") == "native"
                    and item.get("data-pptx-layer") not in {"master", "layout"}
                    and isinstance(item.get("shape_id"), int)
                }
                visible_source = [
                    item for item in facts["source_visibility_inventory"]
                    if item.get("visibility") == "visible"
                ]
                visible_trace_events = [
                    item for item in events
                    if isinstance(item, dict)
                    and item.get("decision") in {"native", "native-background", "skip"}
                    and not str(item.get("reason", "")).endswith("-subtree")
                ]
                source_tag_counts = Counter(str(item.get("tag")) for item in visible_source)
                trace_tag_counts = Counter(
                    str(item.get("tag")) for item in visible_trace_events
                )
                missing_tag_coverage = {
                    tag: count - trace_tag_counts.get(tag, 0)
                    for tag, count in source_tag_counts.items()
                    if trace_tag_counts.get(tag, 0) < count
                }
                if missing_tag_coverage:
                    page_failures.append(
                        "visible SVG elements are missing conversion events: "
                        + json.dumps(missing_tag_coverage, sort_keys=True)
                    )
                source_ids = {
                    str(item["id"]) for item in visible_source if item.get("id")
                }
                trace_ids = {
                    str(item["id"]) for item in visible_trace_events if item.get("id")
                }
                if source_ids - trace_ids:
                    page_failures.append(
                        "visible SVG ids are missing conversion events: "
                        + ", ".join(sorted(source_ids - trace_ids))
                    )
                actual = slide_surface(package, parts[index - 1]) if index <= len(parts) else {
                    "shape_ids": set(), "text": "", "drawable_count": 0
                }
                if len(skip_events) != facts["hidden_root_count"]:
                    page_failures.append("hidden subtree count does not match converter skips")
                if hidden_ids - skip_ids:
                    page_failures.append(
                        "hidden SVG root was not skipped: " + ", ".join(sorted(hidden_ids - skip_ids))
                    )
                missing_ids = sorted(expected_ids - actual["shape_ids"])
                extra_ids = sorted(actual["shape_ids"] - expected_ids)
                if missing_ids:
                    page_failures.append(f"missing expected Slide shape ids: {missing_ids}")
                if extra_ids:
                    page_failures.append(f"unexpected Slide shape ids: {extra_ids}")
                leaked_text = [
                    value for value in facts["forbidden_hidden_text"]
                    if value in actual["text"]
                ]
                if leaked_text:
                    page_failures.append(
                        "hidden template text leaked into Slide: " + " | ".join(leaked_text[:5])
                    )
                failures.extend(f"{svg_path.name}: {item}" for item in page_failures)
                page_reports.append({
                    "page": svg_path.stem,
                    "hidden_root_count": facts["hidden_root_count"],
                    "hidden_root_ids": facts["hidden_root_ids"],
                    "converter_hidden_skip_count": len(skip_events),
                    "visible_source_element_count": len(visible_source),
                    "visible_trace_event_count": len(visible_trace_events),
                    "expected_slide_shape_count": len(expected_ids),
                    "actual_slide_shape_count": len(actual["shape_ids"]),
                    "missing_shape_ids": missing_ids,
                    "extra_shape_ids": extra_ids,
                    "leaked_hidden_text": leaked_text,
                    "status": "passed" if not page_failures else "failed",
                })

    base_failures, base_facts = clean_base_failures(clean_base, pptx)
    failures.extend(base_failures)
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "pptx": {"path": str(pptx), "sha256": sha256(pptx) if pptx.is_file() else None},
        "conversion_trace": {
            "path": str(trace_path),
            "sha256": sha256(trace_path) if trace_path.is_file() else None,
        },
        "clean_export_base": base_facts,
        "source_fingerprint": {
            "files": [
                {"file": path.name, "sha256": sha256(path)} for path in svg_files
            ]
        },
        "pages": page_reports,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("project", type=Path)
    parser.add_argument("--pptx", type=Path)
    parser.add_argument("--trace", type=Path)
    parser.add_argument("--clean-base", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    pptx = select_pptx(project, args.pptx)
    if pptx is None:
        print("Error: no exported PPTX found")
        return 1
    trace_path = (args.trace or pptx.with_name(pptx.name + ".trace.json")).resolve()
    clean_base = (
        args.clean_base or project / "exports" / "template_clean_export_base.pptx"
    ).resolve()
    report = validate(project, pptx, trace_path, clean_base)
    output = (args.output or project / "analysis" / "export_surface_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Export surface gate: {report['status']} ({output})")
        for failure in report["failures"]:
            print(f"  - {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
