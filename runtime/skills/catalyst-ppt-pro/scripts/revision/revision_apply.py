#!/usr/bin/env python3
"""Build one safe existing-deck revision output from declared page candidates.

Boundary: deterministic PPT Pro revision writer. It clones native source pages,
transfers only declared page objects, validates the resulting PPTX, and records
the active export. It does not invent content, choose layouts, or own workflow
and product state outside the task project.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any
import xml.etree.ElementTree as ET
import zipfile


SKILL_ROOT = Path(__file__).resolve().parents[2]
ENGINE_SCRIPTS = SKILL_ROOT / "scripts" / "presentation_engine"
if str(ENGINE_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(ENGINE_SCRIPTS))
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from template_fill_pptx.applier import apply_plan
from template_fill_pptx.analyzer import analyze_pptx
from template_fill_pptx.checker import check_plan
from template_fill_pptx.validator import validate_project as validate_native_project
from scripts.validate import revision_manifest_gate as MANIFEST
from scripts import process_control as PROCESS
from scripts.revision import revision_context as REVISION_CONTEXT


SCHEMA = "catalyst.ppt-revision-apply-plan.v1"
ACTIVE_SCHEMA = "catalyst.ppt-revision-active-export.v1"
AUTHORING_SCHEMA = "catalyst.ppt-revision-page-authoring.v1"
PAGE_QA_SCHEMA = "catalyst.ppt-revision-page-qa.v1"
NATIVE_LIBRARY_NAME = "revision-source.slide_library.json"
NATIVE_PLAN_NAME = "fill_plan.json"
NATIVE_CHECK_NAME = "revision-native-fill-check.json"
NON_BLOCKING_NATIVE_WARNINGS = {
    "non_text_content_unedited",
    "source_reuse_concentration",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def load_object(path: Path, label: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid {label}: {exc}") from exc
    if not isinstance(value, dict):
        raise RuntimeError(f"{label} root must be an object")
    return value


def native_library_path(project: Path) -> Path:
    return project / "analysis" / NATIVE_LIBRARY_NAME


def native_plan_path(project: Path) -> Path:
    return project / "analysis" / NATIVE_PLAN_NAME


def inspect_native_edit_surfaces(project: Path, source: Path) -> dict[str, object]:
    """Extract deterministic native edit selectors without choosing any edit."""
    project = project.resolve()
    source = source.resolve()
    try:
        source.relative_to(project)
    except ValueError as exc:
        raise RuntimeError("native edit source must remain inside the task project") from exc
    if not source.is_file():
        raise RuntimeError(f"native edit source is missing: {source}")
    library = analyze_pptx(source)
    library["source_pptx"] = source.relative_to(project).as_posix()
    library["source_sha256"] = sha256(source)
    output = native_library_path(project)
    write_json(output, library)
    return {
        "status": "inspected",
        "library": str(output),
        "library_sha256": sha256(output),
        "source_sha256": library["source_sha256"],
    }


def _native_surface_lookup(
    library: dict[str, Any],
) -> tuple[set[tuple[int, str]], set[tuple[int, str]], set[tuple[int, str]]]:
    text: set[tuple[int, str]] = set()
    tables: set[tuple[int, str]] = set()
    charts: set[tuple[int, str]] = set()
    for slide in library.get("slides", []):
        if not isinstance(slide, dict) or not isinstance(slide.get("slide_index"), int):
            continue
        page = int(slide["slide_index"])
        text.update(
            (page, str(item["slot_id"]))
            for item in slide.get("slots", [])
            if isinstance(item, dict) and isinstance(item.get("slot_id"), str)
        )
        tables.update(
            (page, str(item["table_id"]))
            for item in slide.get("tables", [])
            if isinstance(item, dict) and isinstance(item.get("table_id"), str)
        )
        charts.update(
            (page, str(item["chart_id"]))
            for item in slide.get("charts", [])
            if isinstance(item, dict) and isinstance(item.get("chart_id"), str)
        )
    return text, tables, charts


def compile_native_fill_plan(
    project: Path,
    manifest: dict[str, Any],
    native_edits: list[dict[str, object]],
) -> dict[str, object]:
    """Compile explicit native edits and reject any unproven quality change."""
    project = project.resolve()
    if manifest.get("route") != "template-fill":
        raise RuntimeError("native fill plan requires route=template-fill")
    if manifest.get("insertions"):
        raise RuntimeError("template-fill cannot compile slide insertions")
    targets = manifest.get("target_slides")
    if not isinstance(targets, list) or not targets:
        raise RuntimeError("template-fill requires one or more target slides")
    if not isinstance(native_edits, list) or not native_edits:
        raise RuntimeError("template-fill requires explicit native_edits")
    source = project_file(project, manifest.get("source"), "revision source")
    if manifest.get("source_sha256") != sha256(source):
        raise RuntimeError("revision source hash is stale")
    library_path = native_library_path(project)
    if not library_path.is_file():
        inspect_native_edit_surfaces(project, source)
    library = load_object(library_path, "native edit surface library")
    if (
        library.get("source_sha256") != sha256(source)
        or library.get("source_pptx") != source.relative_to(project).as_posix()
    ):
        inspect_native_edit_surfaces(project, source)
        library = load_object(library_path, "native edit surface library")
    text_surfaces, table_surfaces, chart_surfaces = _native_surface_lookup(library)
    page_count = int(manifest["source_page_count"])
    slides = [
        {
            "source_slide": page,
            "purpose": "revise" if page in targets else "preserve",
            "replacements": [],
            "table_edits": [],
            "chart_edits": [],
            "transition": "keep",
        }
        for page in range(1, page_count + 1)
    ]
    seen: set[tuple[object, ...]] = set()
    for index, edit in enumerate(native_edits):
        if not isinstance(edit, dict):
            raise RuntimeError(f"native_edits[{index}] must be an object")
        kind = edit.get("kind")
        page = edit.get("source_slide")
        if not isinstance(page, int) or page not in targets:
            raise RuntimeError(
                f"native_edits[{index}].source_slide must name a target slide"
            )
        slide = slides[page - 1]
        if kind == "text":
            slot_id = edit.get("slot_id")
            replacement = edit.get("text")
            if (
                not isinstance(slot_id, str)
                or (page, slot_id) not in text_surfaces
                or not isinstance(replacement, str)
                or not replacement.strip()
            ):
                raise RuntimeError(f"native_edits[{index}] text surface is invalid")
            identity = (kind, page, slot_id)
            if identity in seen:
                raise RuntimeError(f"native_edits[{index}] duplicates a text surface")
            seen.add(identity)
            slide["replacements"].append({"slot_id": slot_id, "text": replacement})
            continue
        if kind == "table":
            table_id = edit.get("table_id")
            cells = edit.get("cells")
            if (
                not isinstance(table_id, str)
                or (page, table_id) not in table_surfaces
                or not isinstance(cells, list)
                or not cells
            ):
                raise RuntimeError(f"native_edits[{index}] table surface is invalid")
            identity = (kind, page, table_id)
            if identity in seen:
                raise RuntimeError(f"native_edits[{index}] duplicates a table surface")
            if any(
                not isinstance(cell, dict)
                or not isinstance(cell.get("row"), int)
                or not isinstance(cell.get("col"), int)
                or not isinstance(cell.get("text"), str)
                for cell in cells
            ):
                raise RuntimeError(f"native_edits[{index}].cells is invalid")
            seen.add(identity)
            slide["table_edits"].append({"table_id": table_id, "cells": cells})
            continue
        if kind == "classic-chart":
            chart_id = edit.get("chart_id")
            categories = edit.get("categories")
            series = edit.get("series")
            if (
                not isinstance(chart_id, str)
                or (page, chart_id) not in chart_surfaces
                or not isinstance(categories, list)
                or not categories
                or not isinstance(series, list)
                or not series
            ):
                raise RuntimeError(f"native_edits[{index}] chart surface is invalid")
            identity = (kind, page, chart_id)
            if identity in seen:
                raise RuntimeError(f"native_edits[{index}] duplicates a chart surface")
            seen.add(identity)
            slide["chart_edits"].append({
                "chart_id": chart_id,
                "categories": categories,
                "series": series,
            })
            continue
        raise RuntimeError(
            f"native_edits[{index}].kind must be text, table, or classic-chart"
        )
    plan = {
        "schema": "template_fill_pptx_plan.v1",
        "status": "confirmed",
        "source_pptx": source.relative_to(project).as_posix(),
        "accepted_warnings": [],
        "slides": slides,
    }
    report = check_plan(library, plan)
    blocking = [
        item
        for item in report.get("results", [])
        if isinstance(item, dict)
        and (
            item.get("status") == "ERROR"
            or (
                item.get("status") == "WARN"
                and item.get("code") not in NON_BLOCKING_NATIVE_WARNINGS
            )
        )
    ]
    check_path = project / "analysis" / NATIVE_CHECK_NAME
    report["blocking_results"] = blocking
    write_json(check_path, report)
    if blocking:
        detail = " | ".join(
            str(item.get("message") or item.get("code")) for item in blocking[:6]
        )
        raise RuntimeError(
            "template-fill quality equivalence is not proven: " + detail
        )
    plan_path = native_plan_path(project)
    write_json(plan_path, plan)
    return {
        "path": plan_path.relative_to(project).as_posix(),
        "sha256": sha256(plan_path),
        "library": library_path.relative_to(project).as_posix(),
        "library_sha256": sha256(library_path),
        "check_report": check_path.relative_to(project).as_posix(),
        "check_report_sha256": sha256(check_path),
        "edit_count": len(native_edits),
    }


def project_file(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{label} path is missing")
    raw = Path(value)
    path = raw.resolve() if raw.is_absolute() else (project / raw).resolve()
    try:
        path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"{label} escapes the task project") from exc
    if not path.is_file():
        raise RuntimeError(f"{label} is missing: {path}")
    return path


def project_output(project: Path, value: object) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError("revision output path is missing")
    raw = Path(value)
    path = raw.resolve() if raw.is_absolute() else (project / raw).resolve()
    try:
        relative = path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError("revision output escapes the task project") from exc
    if not relative.parts or relative.parts[0] != "exports" or path.suffix.lower() != ".pptx":
        raise RuntimeError("revision output must be a project exports/*.pptx path")
    return path


def build_native_clone_plan(manifest: dict[str, Any]) -> dict[str, object]:
    source_count = manifest.get("source_page_count")
    insertions = manifest.get("insertions")
    if not isinstance(source_count, int) or source_count < 1:
        raise RuntimeError("revision manifest source_page_count is invalid")
    if not isinstance(insertions, list):
        raise RuntimeError("revision manifest insertions must be an array")
    by_output: dict[int, dict[str, Any]] = {}
    for index, insertion in enumerate(insertions):
        if not isinstance(insertion, dict):
            raise RuntimeError(f"insertions[{index}] must be an object")
        output_slide = insertion.get("output_slide")
        clone_source = insertion.get("clone_source_slide")
        if not isinstance(output_slide, int) or output_slide < 1:
            raise RuntimeError(f"insertions[{index}].output_slide is invalid")
        if output_slide in by_output:
            raise RuntimeError("revision insertion output positions contain duplicates")
        if not isinstance(clone_source, int) or not 1 <= clone_source <= source_count:
            raise RuntimeError(
                f"insertions[{index}].clone_source_slide must name a source page"
            )
        by_output[output_slide] = insertion
    output_count = source_count + len(insertions)
    if any(number > output_count for number in by_output):
        raise RuntimeError("revision insertion output position exceeds final page count")
    source_slide = 1
    slides: list[dict[str, object]] = []
    for output_slide in range(1, output_count + 1):
        insertion = by_output.get(output_slide)
        selected = insertion.get("clone_source_slide") if insertion else source_slide
        slides.append({
            "source_slide": selected,
            "replacements": [],
            "table_edits": [],
            "chart_edits": [],
            "transition": "keep",
        })
        if insertion is None:
            source_slide += 1
    if source_slide != source_count + 1:
        raise RuntimeError("revision insertion positions do not preserve every source page")
    return {"slides": slides}


def editable_output_slides(manifest: dict[str, Any]) -> set[int]:
    targets = manifest.get("target_slides")
    insertions = manifest.get("insertions")
    if not isinstance(targets, list) or any(
        not isinstance(number, int) or number < 1 for number in targets
    ):
        raise RuntimeError("revision manifest target_slides is invalid")
    if not isinstance(insertions, list):
        raise RuntimeError("revision manifest insertions must be an array")
    insertion_outputs = {
        insertion.get("output_slide")
        for insertion in insertions
        if isinstance(insertion, dict)
    }
    plan = build_native_clone_plan(manifest)
    editable = set(insertion_outputs)
    for output_slide, slide in enumerate(plan["slides"], start=1):
        if output_slide in insertion_outputs:
            continue
        if slide.get("source_slide") in targets:
            editable.add(output_slide)
    return {number for number in editable if isinstance(number, int)}


def validate_transfer_output(manifest: dict[str, Any], output_slide: int) -> None:
    if output_slide not in editable_output_slides(manifest):
        raise RuntimeError(
            f"output slide {output_slide} is not declared editable by the revision manifest"
        )


def font_expectation_for_output(
    project: Path,
    manifest: dict[str, Any],
    output_slide: int,
) -> dict[str, object] | None:
    source = project_file(project, manifest.get("source"), "revision source")
    clone_plan = build_native_clone_plan(manifest)
    source_page = clone_plan["slides"][output_slide - 1]["source_slide"]
    if not isinstance(source_page, int):
        raise RuntimeError("revision candidate source font page is invalid")
    try:
        with zipfile.ZipFile(source) as archive:
            return REVISION_CONTEXT.source_font_expectation(archive, source_page)
    except RuntimeError as exc:
        if "no resolvable theme" in str(exc):
            return None
        raise


def _style_font_family(style: str) -> str | None:
    for declaration in style.split(";"):
        key, separator, value = declaration.partition(":")
        if separator and key.strip().casefold() == "font-family":
            return value.strip()
    return None


def svg_font_evidence(
    root: ET.Element,
    expectation: dict[str, object],
) -> dict[str, object]:
    allowed = expectation.get("allowed_fonts")
    contract = expectation.get("theme_contract")
    if not isinstance(allowed, dict) or not isinstance(contract, dict):
        raise RuntimeError("revision source font expectation is invalid")
    families: list[dict[str, object]] = []
    failures: list[str] = []

    def visit(node: ET.Element, inherited: str | None) -> None:
        family = node.get("font-family") or _style_font_family(node.get("style") or "") or inherited
        local = node.tag.rsplit("}", 1)[-1]
        text = str(node.text or "").strip()
        if local in {"text", "tspan"} and family and text:
            slot, script = REVISION_CONTEXT.text_script(text)
            first_family = family.split(",", 1)[0].strip().strip("'\"")
            generic = first_family.casefold() in {
                "serif", "sans-serif", "monospace", "system-ui", "inherit",
            }
            effective = (
                REVISION_CONTEXT.resolved_theme_font(
                    first_family,
                    contract,
                    slot=slot,
                    script=script,
                )
                if not generic else ""
            )
            accepted = allowed.get(slot)
            passed = (
                generic
                or not isinstance(accepted, list)
                or not accepted
                or REVISION_CONTEXT.normalize_font_name(effective) in accepted
            )
            record = {
                "element": local,
                "text": text,
                "slot": slot,
                "declared": first_family,
                "effective": effective or None,
                "status": "passed" if passed else "failed",
            }
            families.append(record)
            if not passed:
                failures.append(
                    f"SVG {local} {slot} font {effective!r} is outside source contract {accepted}"
                )
        for child in list(node):
            visit(child, family)

    visit(root, None)
    return {
        "status": "passed" if not failures else "failed",
        "source_page": expectation.get("source_page"),
        "families": families,
        "failures": failures,
    }


def capability_preflight(project: Path) -> dict[str, object]:
    """Fail before model authoring when native affected-page writeback is absent."""
    del project
    officecli = shutil.which("officecli")
    failures = (
        []
        if officecli is not None
        else ["affected-page writeback requires the qualified officecli runtime"]
    )
    return {
        "status": "passed" if not failures else "failed",
        "officecli": officecli,
        "failures": failures,
        "next_action": "author-affected-page" if not failures else "stop-before-authoring",
    }


def create_native_candidate(svg: Path, output: Path) -> bool:
    """Use the existing native SVG backend; revision does not own a second backend."""
    from svg_to_pptx import create_pptx_with_native_svg

    root = ET.fromstring(svg.read_text(encoding="utf-8"))
    viewbox = root.get("viewBox")
    if not isinstance(viewbox, str) or not viewbox.strip():
        raise RuntimeError("revision candidate SVG requires a viewBox")
    return bool(create_pptx_with_native_svg(
        [svg],
        output,
        verbose=False,
        transition=None,
        enable_notes=False,
        use_native_shapes=True,
        pptx_structure="flat",
        expected_viewbox=viewbox,
    ))


def candidate_root(project: Path, revision: int, output_slide: int) -> Path:
    if revision < 1 or output_slide < 1:
        raise RuntimeError("revision and output_slide must be positive")
    return (
        project
        / "analysis"
        / "revision-pages"
        / f"revision-{revision:03d}"
        / f"P{output_slide:02d}"
    )


def revision_preview_path(project: Path, revision: int, output_slide: int) -> Path:
    return candidate_root(project, revision, output_slide) / "preview.png"


def revision_final_preview_path(project: Path, revision: int, output_slide: int) -> Path:
    return candidate_root(project, revision, output_slide) / "final-preview.png"


def render_final_previews(
    project: Path,
    *,
    revision: int,
    pptx: Path,
    pages: list[int],
    officecli: str,
    native_edit: bool = False,
) -> list[tuple[int, Path, Path]]:
    """Render affected pages from the final merged PPTX before activation."""
    prepared: list[tuple[int, Path, Path]] = []
    for page in pages:
        output = (
            revision_preview_path(project, revision, page)
            if native_edit
            else revision_final_preview_path(project, revision, page)
        )
        output.parent.mkdir(parents=True, exist_ok=True)
        temporary = output.with_suffix(".part.png")
        temporary.unlink(missing_ok=True)
        PROCESS.run(
            [
                officecli,
                "view",
                str(pptx),
                "screenshot",
                "--page",
                str(page),
                "--out",
                str(temporary),
            ],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            category="office",
            label="revision-final-preview",
            receipt_dir=project / "analysis" / "process-timeouts",
        )
        if not temporary.is_file() or temporary.stat().st_size == 0:
            raise RuntimeError(f"officecli did not render native revision P{page:02d}")
        prepared.append((page, temporary, output))
    return prepared


def build_candidate(
    project: Path,
    *,
    revision: int,
    output_slide: int,
    svg: Path,
) -> dict[str, object]:
    project = project.resolve()
    workflow_state_path = project / "analysis" / "revision_workflow_state.json"
    if workflow_state_path.is_file():
        workflow_state = load_object(workflow_state_path, "revision workflow state")
        next_action = workflow_state.get("next_action")
        action_kind = (
            next_action.get("kind") if isinstance(next_action, dict) else None
        )
        action_pages = (
            next_action.get("pages") if isinstance(next_action, dict) else None
        )
        expected_page = f"P{output_slide:02d}"
        if (
            action_kind not in {"author-affected-pages", "repair-revision-page"}
            or not isinstance(action_pages, list)
            or expected_page not in action_pages
        ):
            raise RuntimeError(
                "revision workflow has not authorized candidate authoring or repair"
            )
    capability = capability_preflight(project)
    if capability["status"] != "passed":
        raise RuntimeError(str(capability["failures"][0]))
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        raise RuntimeError(
            "revision manifest did not pass: "
            + " | ".join(str(item) for item in manifest_report.get("failures", []))
        )
    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest = load_object(manifest_path, "revision manifest")
    validate_transfer_output(manifest, output_slide)
    root = candidate_root(project, revision, output_slide)
    expected_svg = root / "candidate.svg"
    svg = svg.resolve()
    if svg != expected_svg.resolve() or not svg.is_file():
        raise RuntimeError(f"revision candidate SVG must be written to {expected_svg}")
    try:
        svg_root = ET.fromstring(svg.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ET.ParseError) as exc:
        raise RuntimeError(f"revision candidate SVG is invalid: {exc}") from exc
    if not svg_root.tag.endswith("}svg") and svg_root.tag != "svg":
        raise RuntimeError("revision candidate root must be svg")
    font_expectation = font_expectation_for_output(project, manifest, output_slide)
    svg_font_check = (
        svg_font_evidence(svg_root, font_expectation)
        if font_expectation is not None else {
            "status": "not-applicable",
            "source_page": None,
            "families": [],
            "failures": [],
        }
    )
    if svg_font_check["status"] == "failed":
        raise RuntimeError(
            "revision candidate SVG font contract failed: "
            + " | ".join(str(item) for item in svg_font_check["failures"])
        )

    candidate = root / "candidate.pptx"
    temporary = root / "candidate.part.pptx"
    preview = root / "preview.png"
    authoring = root / "authoring.json"
    qa = root / "qa.json"
    root.mkdir(parents=True, exist_ok=True)
    repair_attempts = 0
    repair_failure_fingerprint: str | None = None
    if authoring.is_file():
        prior_authoring = load_object(authoring, "revision page authoring")
        if not qa.is_file():
            raise RuntimeError(
                "revision page is review-ready; submit visible review before rebuilding"
            )
        prior_qa = load_object(qa, "revision page QA")
        if (
            prior_qa.get("schema") != PAGE_QA_SCHEMA
            or prior_qa.get("authoring_sha256") != sha256(authoring)
        ):
            raise RuntimeError("revision page QA is stale; review before rebuilding")
        hard_issues = prior_qa.get("hard_issues")
        if prior_qa.get("status") != "failed" or not isinstance(hard_issues, list) or not hard_issues:
            raise RuntimeError(
                "revision page has no reviewed Hard issue authorizing a rebuild"
            )
        previous_attempts = prior_authoring.get("repair_attempts", 0)
        if not isinstance(previous_attempts, int) or previous_attempts < 0:
            raise RuntimeError("revision page repair attempt state is invalid")
        if previous_attempts >= 1:
            raise RuntimeError(
                "revision page repair budget is exhausted; disclose the remaining Hard issue"
            )
        repair_attempts = previous_attempts + 1
        repair_failure_fingerprint = hashlib.sha256(
            json.dumps(
                {
                    "output_slide": output_slide,
                    "hard_issues": [str(item) for item in hard_issues],
                },
                ensure_ascii=False,
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
    temporary.unlink(missing_ok=True)
    candidate_font_check: dict[str, object] = {
        "status": "not-applicable",
        "failures": [],
    }
    try:
        if not create_native_candidate(svg, temporary):
            raise RuntimeError("native SVG candidate conversion failed")
        if not temporary.is_file() or MANIFEST.pptx_slide_count(temporary) != 1:
            raise RuntimeError("native candidate must contain exactly one slide")
        if font_expectation is not None:
            with zipfile.ZipFile(temporary) as archive:
                candidate_part = REVISION_CONTEXT.slide_part_for_page(archive, 1)
                candidate_font_check = REVISION_CONTEXT.validate_slide_fonts(
                    archive,
                    candidate_part,
                    font_expectation,
                )
            if candidate_font_check["status"] == "failed":
                raise RuntimeError(
                    "revision candidate PPTX font contract failed: "
                    + " | ".join(
                        str(item) for item in candidate_font_check["failures"]
                    )
                )
        temporary.replace(candidate)
        officecli = str(capability["officecli"])
        PROCESS.run(
            [
                officecli,
                "view",
                str(candidate),
                "screenshot",
                "--page",
                "1",
                "--out",
                str(preview),
            ],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            category="office",
            label="revision-candidate-preview",
            receipt_dir=project / "analysis" / "process-timeouts",
        )
        issues = PROCESS.run(
            [officecli, "view", str(candidate), "issues"],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            category="validator",
            label="revision-candidate-issues",
            receipt_dir=project / "analysis" / "process-timeouts",
        )
        if not preview.is_file() or preview.stat().st_size == 0:
            raise RuntimeError("officecli did not render the revision candidate preview")
    finally:
        temporary.unlink(missing_ok=True)

    clone_plan = build_native_clone_plan(manifest)
    clone_source = clone_plan["slides"][output_slide - 1]["source_slide"]
    payload = {
        "schema": AUTHORING_SCHEMA,
        "status": "built",
        "revision": revision,
        "output_slide": output_slide,
        "clone_source_slide": clone_source,
        "manifest": manifest_path.relative_to(project).as_posix(),
        "manifest_sha256": sha256(manifest_path),
        "svg": svg.relative_to(project).as_posix(),
        "svg_sha256": sha256(svg),
        "candidate_pptx": candidate.relative_to(project).as_posix(),
        "candidate_sha256": sha256(candidate),
        "preview": preview.relative_to(project).as_posix(),
        "preview_sha256": sha256(preview),
        "officecli_issues": issues.stdout.strip(),
        "font_evidence": {
            "source_expectation": font_expectation,
            "svg": svg_font_check,
            "candidate_pptx": candidate_font_check,
        },
        "repair_attempts": repair_attempts,
        "repair_failure_fingerprint": repair_failure_fingerprint,
        "built_at_ns": time.time_ns(),
    }
    write_json(authoring, payload)
    qa.unlink(missing_ok=True)
    return {
        "status": "built",
        "authoring": str(authoring),
        "candidate": str(candidate),
        "preview": str(preview),
        "next_action": "review-revision-page",
    }


def review_candidate(
    project: Path,
    *,
    revision: int,
    output_slide: int,
    hard_issues: list[str],
    soft_issues: list[str],
    advisories: list[str],
) -> dict[str, object]:
    project = project.resolve()
    root = candidate_root(project, revision, output_slide)
    authoring_path = root / "authoring.json"
    authoring = load_object(authoring_path, "revision page authoring")
    if authoring.get("schema") != AUTHORING_SCHEMA:
        raise RuntimeError("revision page authoring schema is invalid")
    for path_field, hash_field in (
        ("svg", "svg_sha256"),
        ("candidate_pptx", "candidate_sha256"),
        ("preview", "preview_sha256"),
    ):
        path = project_file(project, authoring.get(path_field), path_field)
        if authoring.get(hash_field) != sha256(path):
            raise RuntimeError(f"revision page authoring {path_field} is stale")
    for label, value in (
        ("hard_issues", hard_issues),
        ("soft_issues", soft_issues),
        ("advisories", advisories),
    ):
        if not isinstance(value, list) or any(
            not isinstance(item, str) or not item.strip() for item in value
        ):
            raise RuntimeError(f"{label} must be a string array")
    qa_path = root / "qa.json"
    repair_attempts = authoring.get("repair_attempts", 0)
    if not isinstance(repair_attempts, int) or repair_attempts < 0:
        raise RuntimeError("revision page repair attempt state is invalid")
    warning_delivery = bool(hard_issues and repair_attempts >= 1)
    status = (
        "passed-with-warnings"
        if warning_delivery
        else "failed"
        if hard_issues
        else "passed"
    )
    failure_fingerprint = (
        hashlib.sha256(
            json.dumps(
                {
                    "output_slide": output_slide,
                    "hard_issues": hard_issues,
                },
                ensure_ascii=False,
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
        if hard_issues
        else None
    )
    write_json(qa_path, {
        "schema": PAGE_QA_SCHEMA,
        "status": status,
        "revision": revision,
        "output_slide": output_slide,
        "authoring": authoring_path.relative_to(project).as_posix(),
        "authoring_sha256": sha256(authoring_path),
        "candidate_sha256": authoring["candidate_sha256"],
        "preview_sha256": authoring["preview_sha256"],
        "hard_issues": hard_issues,
        "soft_issues": soft_issues,
        "advisories": advisories,
        "repair_attempts": repair_attempts,
        "failure_fingerprint": failure_fingerprint,
        "delivery_warnings": list(hard_issues) if warning_delivery else [],
        "manual_adjustment_recommended": warning_delivery,
        "reviewed_at_ns": time.time_ns(),
    })
    return {
        "status": "reviewed",
        "qa_status": status,
        "qa": str(qa_path),
        "next_action": (
            "revision-workflow-advance"
            if status in {"passed", "passed-with-warnings"}
            else "repair-revision-page"
        ),
    }


def build_apply_plan(project: Path, *, revision: int) -> dict[str, object]:
    project = project.resolve()
    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest = load_object(manifest_path, "revision manifest")
    pages = sorted(editable_output_slides(manifest))
    native = manifest.get("native_fill_plan")
    if manifest.get("route") == "template-fill" and isinstance(native, dict):
        plan_path = project_file(
            project,
            native.get("path"),
            "native fill plan",
        )
        if native.get("sha256") != sha256(plan_path):
            raise RuntimeError("native fill plan hash is stale")
        source = project_file(project, manifest.get("source"), "revision source")
        output = f"exports/{source.stem}_修订版_r{revision:03d}.pptx"
        apply_path = (
            project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json"
        )
        write_json(apply_path, {
            "schema": SCHEMA,
            "revision": revision,
            "manifest_sha256": sha256(manifest_path),
            "output": output,
            "native_fill_plan": plan_path.relative_to(project).as_posix(),
            "native_fill_plan_sha256": sha256(plan_path),
            "native_edit_count": native.get("edit_count"),
            "page_transfers": [],
        })
        return {
            "status": "planned",
            "plan": str(apply_path),
            "page_transfer_count": 0,
            "native_edit_count": native.get("edit_count"),
            "next_action": "revision-workflow-drive",
        }
    transfers: list[dict[str, object]] = []
    delivery_warnings: list[dict[str, object]] = []
    for output_slide in pages:
        root = candidate_root(project, revision, output_slide)
        authoring_path = root / "authoring.json"
        qa_path = root / "qa.json"
        authoring = load_object(authoring_path, f"P{output_slide:02d} authoring")
        qa = load_object(qa_path, f"P{output_slide:02d} QA")
        if authoring.get("schema") != AUTHORING_SCHEMA or qa.get("schema") != PAGE_QA_SCHEMA:
            raise RuntimeError(f"P{output_slide:02d} authoring/QA schema is invalid")
        qa_status = qa.get("status")
        hard_issues = qa.get("hard_issues")
        valid_pass = qa_status == "passed" and hard_issues == []
        valid_warning = (
            qa_status == "passed-with-warnings"
            and isinstance(hard_issues, list)
            and bool(hard_issues)
            and qa.get("delivery_warnings") == hard_issues
            and qa.get("manual_adjustment_recommended") is True
        )
        if not valid_pass and not valid_warning:
            raise RuntimeError(f"P{output_slide:02d} has not passed visible QA")
        if qa.get("authoring_sha256") != sha256(authoring_path):
            raise RuntimeError(f"P{output_slide:02d} QA is stale")
        candidate = project_file(
            project,
            authoring.get("candidate_pptx"),
            f"P{output_slide:02d} candidate",
        )
        if authoring.get("candidate_sha256") != sha256(candidate):
            raise RuntimeError(f"P{output_slide:02d} candidate is stale")
        transfers.append({
            "output_slide": output_slide,
            "candidate_pptx": candidate.relative_to(project).as_posix(),
            "candidate_sha256": sha256(candidate),
            "candidate_slide": 1,
            "qa_status": qa_status,
        })
        if valid_warning:
            delivery_warnings.append(
                {
                    "output_slide": output_slide,
                    "hard_issues": list(hard_issues),
                    "failure_fingerprint": qa.get("failure_fingerprint"),
                    "manual_adjustment_recommended": True,
                }
            )
    source = project_file(project, manifest.get("source"), "revision source")
    output = f"exports/{source.stem}_修订版_r{revision:03d}.pptx"
    plan_path = project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json"
    write_json(plan_path, {
        "schema": SCHEMA,
        "revision": revision,
        "manifest_sha256": sha256(manifest_path),
        "output": output,
        "page_transfers": transfers,
        "delivery_warnings": delivery_warnings,
    })
    return {
        "status": "planned",
        "plan": str(plan_path),
        "page_transfer_count": len(transfers),
        "delivery_warnings": delivery_warnings,
        "next_action": "revision-workflow-drive",
    }


def prepare_apply(
    project: Path,
    plan_path: Path,
) -> tuple[
    Path,
    dict[str, Any],
    dict[str, Any],
    Path,
    Path,
    list[tuple[int, Path, int]],
    str | None,
]:
    project = project.resolve()
    plan_path = project_file(project, str(plan_path), "revision apply plan")
    plan = load_object(plan_path, "revision apply plan")
    if plan.get("schema") != SCHEMA:
        raise RuntimeError("revision apply plan schema is invalid")
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        raise RuntimeError(
            "revision manifest did not pass: "
            + " | ".join(str(item) for item in manifest_report.get("failures", []))
        )
    manifest = load_object(
        project / "analysis" / "revision_manifest.json",
        "revision manifest",
    )
    revision = plan.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError("revision apply plan revision is invalid")
    manifest_path = project / "analysis" / "revision_manifest.json"
    if plan.get("manifest_sha256") != sha256(manifest_path):
        raise RuntimeError("revision apply plan manifest binding is stale")
    source = project_file(project, manifest.get("source"), "revision source")
    build_native_clone_plan(manifest)
    output = project_output(project, plan.get("output"))
    transfers = plan.get("page_transfers", [])
    if not isinstance(transfers, list):
        raise RuntimeError("revision apply plan page_transfers must be an array")
    native_plan_value = plan.get("native_fill_plan")
    native_plan: Path | None = None
    if native_plan_value is not None:
        native_plan = project_file(project, native_plan_value, "native fill plan")
        if plan.get("native_fill_plan_sha256") != sha256(native_plan):
            raise RuntimeError("native fill plan binding is stale")
        manifest_native = manifest.get("native_fill_plan")
        if (
            not isinstance(manifest_native, dict)
            or manifest_native.get("path") != native_plan.relative_to(project).as_posix()
            or manifest_native.get("sha256") != sha256(native_plan)
        ):
            raise RuntimeError("native fill plan does not match the revision manifest")
        if transfers:
            raise RuntimeError("native fill and affected-page transfers cannot be mixed")
    officecli = shutil.which("officecli") if transfers or native_plan is not None else None
    if (transfers or native_plan is not None) and officecli is None:
        raise RuntimeError(
            "revision writeback requires the qualified officecli runtime"
        )
    prepared: list[tuple[int, Path, int]] = []
    output_count = int(manifest["source_page_count"]) + len(manifest.get("insertions", []))
    seen_output: set[int] = set()
    for index, transfer in enumerate(transfers):
        if not isinstance(transfer, dict):
            raise RuntimeError(f"page_transfers[{index}] must be an object")
        output_slide = transfer.get("output_slide")
        candidate_slide = transfer.get("candidate_slide", 1)
        if not isinstance(output_slide, int) or not 1 <= output_slide <= output_count:
            raise RuntimeError(f"page_transfers[{index}].output_slide is invalid")
        if output_slide in seen_output:
            raise RuntimeError("page_transfers output_slide values must be unique")
        validate_transfer_output(manifest, output_slide)
        seen_output.add(output_slide)
        candidate = project_file(
            project,
            transfer.get("candidate_pptx"),
            f"page_transfers[{index}] candidate",
        )
        expected_candidate = candidate_root(project, revision, output_slide) / "candidate.pptx"
        if candidate.resolve() != expected_candidate.resolve():
            raise RuntimeError(
                f"page_transfers[{index}] candidate path is not canonical"
            )
        if transfer.get("candidate_sha256") != sha256(candidate):
            raise RuntimeError(f"page_transfers[{index}] candidate binding is stale")
        candidate_count = MANIFEST.pptx_slide_count(candidate)
        if candidate_count != 1 or candidate_slide != 1:
            raise RuntimeError(
                f"page_transfers[{index}].candidate_slide must bind the one-slide candidate"
            )
        prepared.append((output_slide, candidate, candidate_slide))
    return plan_path, plan, manifest, source, output, prepared, officecli


def transfer_commands(
    target_children: list[dict[str, Any]],
    dumped: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    commands: list[dict[str, Any]] = [{"command": "meta", "dumpVersion": 2}]
    for child in reversed(target_children):
        path = child.get("path")
        if isinstance(path, str) and path:
            commands.append({"command": "remove", "path": path})
    for command in dumped:
        if command.get("command") == "meta":
            continue
        if (
            command.get("command") == "add"
            and command.get("parent") == "/"
            and command.get("type") == "slide"
        ):
            continue
        if command.get("command") == "raw-set":
            xml = str(command.get("xml") or "")
            if any(token in xml for token in ("<p:bg", "<p:clrMapOvr", "<mc:AlternateContent")):
                continue
        commands.append(command)
    return commands


def normalize_transfer_commands(
    target_children: list[dict[str, Any]],
    dumped: list[dict[str, Any]],
    *,
    candidate_slide: int,
    output_slide: int,
) -> list[dict[str, Any]]:
    """Convert a replayable slide dump into this batch runtime's command schema."""
    source_root = f"/slide[{candidate_slide}]"
    target_root = f"/slide[{output_slide}]"
    path_fields = {
        "path",
        "parent",
        "part",
        "path2",
        "from",
        "to",
        "before",
        "after",
        "selector",
    }

    def target_path(value: Any) -> Any:
        if not isinstance(value, str):
            return value
        if value == source_root:
            return target_root
        if value.startswith(source_root + "/"):
            return target_root + value[len(source_root):]
        return value

    commands: list[dict[str, Any]] = []
    for command in transfer_commands(target_children, dumped):
        if command.get("command") == "meta":
            continue
        normalized = dict(command)
        for field in path_fields:
            if field in normalized:
                normalized[field] = target_path(normalized[field])
        commands.append(normalized)
    return commands


def transfer_page_objects(
    officecli: str,
    output: Path,
    *,
    output_slide: int,
    candidate: Path,
    candidate_slide: int,
) -> int:
    target = PROCESS.run(
        [officecli, "get", str(output), f"/slide[{output_slide}]", "--json"],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        category="office",
        label="revision-target-slide-get",
    )
    target_payload = json.loads(target.stdout)
    target_results = target_payload.get("data", {}).get("results", [])
    if not isinstance(target_results, list) or len(target_results) != 1:
        raise RuntimeError(f"officecli could not resolve output slide {output_slide}")
    children = target_results[0].get("children", [])
    if not isinstance(children, list):
        raise RuntimeError("officecli target slide children are invalid")
    dumped = PROCESS.run(
        [officecli, "dump", str(candidate), f"/slide[{candidate_slide}]"],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        category="office",
        label="revision-candidate-slide-dump",
    )
    dump_payload = json.loads(dumped.stdout)
    if not isinstance(dump_payload, list):
        raise RuntimeError("officecli slide dump must be an array")
    commands = normalize_transfer_commands(
        children,
        dump_payload,
        candidate_slide=candidate_slide,
        output_slide=output_slide,
    )
    with tempfile.NamedTemporaryFile(
        mode="w",
        suffix=".json",
        prefix="catalyst-revision-apply-",
        dir=output.parent,
        encoding="utf-8",
        delete=False,
    ) as handle:
        json.dump(commands, handle, ensure_ascii=False)
        operations = Path(handle.name)
    try:
        PROCESS.run(
            [officecli, "batch", str(output), "--input", str(operations)],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            category="office",
            label="revision-object-transfer",
        )
    finally:
        operations.unlink(missing_ok=True)
    return len(commands)


def record_active_export(
    project: Path,
    output: Path,
    plan_path: Path,
    *,
    final_previews: list[dict[str, object]] | None = None,
) -> dict[str, object]:
    active_path = project / "analysis" / "revision_active_export.json"
    previous: dict[str, Any] | None = None
    if active_path.is_file():
        previous = load_object(active_path, "active revision export")
        history_root = project / "analysis" / "revision-export" / "history"
        revision = 1 + len(list(history_root.glob("revision-*.json")))
        write_json(history_root / f"revision-{revision:03d}.json", previous)
    payload = {
        "schema": ACTIVE_SCHEMA,
        "activated_at_ns": time.time_ns(),
        "output": output.relative_to(project).as_posix(),
        "output_sha256": sha256(output),
        "apply_plan": plan_path.relative_to(project).as_posix(),
        "apply_plan_sha256": sha256(plan_path),
        "final_previews": final_previews or [],
        "supersedes": previous.get("output") if previous else None,
    }
    write_json(active_path, payload)
    return payload


def apply(project: Path, plan_path: Path) -> dict[str, object]:
    project = project.resolve()
    plan_path, plan, manifest, source, output, prepared, officecli = prepare_apply(
        project,
        plan_path,
    )

    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(f"{output.stem}.part.pptx")
    temporary.unlink(missing_ok=True)
    operation_count = 0
    native_plan_value = plan.get("native_fill_plan")
    preview_pairs: list[tuple[int, Path, Path]] = []
    native_validation_path: Path | None = None
    try:
        if native_plan_value is not None:
            native_plan = load_object(
                project_file(project, native_plan_value, "native fill plan"),
                "native fill plan",
            )
            apply_plan(source, native_plan, temporary, transition="keep")
            operation_count = int(plan.get("native_edit_count") or 0)
        else:
            apply_plan(
                source,
                build_native_clone_plan(manifest),
                temporary,
                transition="keep",
            )
        for output_slide, candidate, candidate_slide in prepared:
            assert officecli is not None
            operation_count += transfer_page_objects(
                officecli,
                temporary,
                output_slide=output_slide,
                candidate=candidate,
                candidate_slide=candidate_slide,
            )
        if officecli is not None:
            PROCESS.run(
                [officecli, "validate", str(temporary)],
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
                category="validator",
                label="revision-output-validation",
                receipt_dir=project / "analysis" / "process-timeouts",
            )
        if native_plan_value is not None:
            assert officecli is not None
            native_validation = validate_native_project(project)
            if (
                native_validation.get("summary", {}).get("error") != 0
                or native_validation.get("summary", {}).get("warn") != 0
            ):
                raise RuntimeError(
                    "native fill read-back did not prove quality equivalence"
                )
            native_validation_path = project / "validation" / "validate_report.json"
        affected_pages = sorted(editable_output_slides(manifest))
        if affected_pages and officecli is None:
            officecli = shutil.which("officecli")
        if affected_pages and officecli is not None:
            preview_pairs = render_final_previews(
                project,
                revision=int(plan["revision"]),
                pptx=temporary,
                pages=affected_pages,
                officecli=officecli,
                native_edit=native_plan_value is not None,
            )
        temporary.replace(output)
        for _page, preview_part, preview in preview_pairs:
            preview_part.replace(preview)
    finally:
        temporary.unlink(missing_ok=True)
        for _page, preview_part, _preview in preview_pairs:
            preview_part.unlink(missing_ok=True)
    if native_validation_path is not None:
        native_validation = load_object(
            native_validation_path,
            "native fill validation report",
        )
        native_validation["export"] = str(output)
        native_validation["export_sha256"] = sha256(output)
        write_json(native_validation_path, native_validation)
    active = record_active_export(
        project,
        output,
        plan_path,
        final_previews=[
            {
                "output_slide": page,
                "path": preview.relative_to(project).as_posix(),
                "sha256": sha256(preview),
            }
            for page, _preview_part, preview in preview_pairs
        ],
    )
    if native_validation_path is not None:
        active["native_validation"] = native_validation_path.relative_to(project).as_posix()
        active["native_validation_sha256"] = sha256(native_validation_path)
        write_json(project / "analysis" / "revision_active_export.json", active)
    return {
        "status": "applied",
        "output": str(output),
        "output_sha256": active["output_sha256"],
        "page_transfer_count": len(prepared),
        "native_edit_count": int(plan.get("native_edit_count") or 0),
        "operation_count": operation_count,
        "next_action": "revision-integrity",
    }


def preflight(project: Path, plan_path: Path) -> dict[str, object]:
    failures: list[str] = []
    try:
        prepared = prepare_apply(project, plan_path)[5]
    except RuntimeError as exc:
        failures.append(str(exc))
    return {
        "status": "passed" if not failures else "failed",
        "failures": failures,
        "page_transfer_count": len(prepared) if not failures else 0,
        "next_action": "revision-apply" if not failures else "stop-before-authoring",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Apply an approved affected-page revision.")
    parser.add_argument(
        "action",
        choices=[
            "capability-preflight",
            "build-candidate",
            "review-candidate",
            "build-plan",
            "preflight",
            "apply",
        ],
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("plan", type=Path, nargs="?")
    parser.add_argument("--revision", type=int)
    parser.add_argument("--output-slide", type=int)
    parser.add_argument("--svg", type=Path)
    parser.add_argument("--review-json")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        if args.action == "capability-preflight":
            result = capability_preflight(args.project)
        elif args.action == "build-candidate":
            if args.revision is None or args.output_slide is None or args.svg is None:
                raise RuntimeError("build-candidate requires --revision, --output-slide and --svg")
            result = build_candidate(
                args.project,
                revision=args.revision,
                output_slide=args.output_slide,
                svg=args.svg,
            )
        elif args.action == "review-candidate":
            if args.revision is None or args.output_slide is None or args.review_json is None:
                raise RuntimeError(
                    "review-candidate requires --revision, --output-slide and --review-json"
                )
            review = json.loads(args.review_json)
            if not isinstance(review, dict):
                raise RuntimeError("review JSON must be an object")
            result = review_candidate(
                args.project,
                revision=args.revision,
                output_slide=args.output_slide,
                **review,
            )
        elif args.action == "build-plan":
            if args.revision is None:
                raise RuntimeError("build-plan requires --revision")
            result = build_apply_plan(args.project, revision=args.revision)
        else:
            if args.plan is None:
                raise RuntimeError(f"{args.action} requires a revision apply plan")
            result = (
                preflight(args.project, args.plan)
                if args.action == "preflight"
                else apply(args.project, args.plan)
            )
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError, subprocess.CalledProcessError) as exc:
        result = {"status": "failed", "failures": [str(exc)]}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT revision apply: {result['status']}")
        for failure in result.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if result["status"] in {
        "passed",
        "built",
        "reviewed",
        "planned",
        "applied",
    } else 1


if __name__ == "__main__":
    raise SystemExit(main())
