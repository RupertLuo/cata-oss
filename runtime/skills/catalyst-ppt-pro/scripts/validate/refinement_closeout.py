#!/usr/bin/env python3
# Boundary: deterministic PPT Pro closeout orchestration; never authors content or owns Catalyst server/UI state.
"""Recompute release evidence after the last slide refinement, then export.

Boundary: deterministic standalone Skill orchestration. It invokes existing
validators and the frozen editable-PPTX exporter in a fixed order; it does not
author presentation content, invent visual-review results, reconstruct missing
history, or touch Catalyst product state.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Iterable, Sequence
import zipfile
from xml.etree import ElementTree as ET


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.engine_paths import engine_environment, resolve_engine_paths
from scripts.author.deterministic_failure_receipt import require_mutation_allowed
from scripts.author import workflow_timing as WORKFLOW_TIMING
from scripts import process_control as PROCESS


ENGINE_PATHS = resolve_engine_paths(SKILL_ROOT)
ENGINE_SCRIPTS = ENGINE_PATHS.scripts
STRUCTURED_TEMPLATE_POLICIES = {"strict", "brand-recompose"}
RECEIPT_SCHEMA = "catalyst.refinement-closeout-step.v1"
REPORT_SCHEMA = "catalyst.refinement-closeout-report.v1"
FINGERPRINT_ALGORITHM = "content-tree-sha256-v2"
OPTIONAL_MECHANICAL_WARNING_STEPS = {
    "rendered-layout-diversity-review",
    "render-review-surface",
    "prepare-visual-diversity-review",
    "post-export-office-review-surface",
}
PAGE_REFERENCE_RE = re.compile(r"\bP(\d{1,3})(?:\.svg)?\b", re.IGNORECASE)
PPTX_SLIDE_PART_RE = re.compile(r"(?:^|/)slide(\d+)\.xml$", re.IGNORECASE)
EXPORT_GEOMETRY_CONTEXT_RE = re.compile(
    r"(?:office|pptx|powerpoint|export|convert|导出|转换)",
    re.IGNORECASE,
)
EXPORT_GEOMETRY_PRIMITIVE_RE = re.compile(
    r"(?:marker|bezier|curve|path|polyline|connector|arrow|geometry|"
    r"曲线|折线|直线|连线|连接线|连接器|箭头|箭杆|路径|几何)",
    re.IGNORECASE,
)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def atomic_write_json(path: Path, payload: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, path)


def _iter_fingerprint_files(paths: Iterable[Path]) -> list[Path]:
    files: set[Path] = set()
    for path in paths:
        if path.is_symlink() or path.is_file():
            files.add(path)
        elif path.is_dir():
            files.update(
                candidate
                for candidate in path.rglob("*")
                if candidate.is_symlink() or candidate.is_file()
            )
    return sorted(files, key=lambda item: str(item))


def content_tree_fingerprint(paths: Iterable[Path]) -> dict[str, object]:
    """Bind a closeout receipt to exact file bytes, names, and symlink targets."""
    digest = hashlib.sha256()
    files = _iter_fingerprint_files(paths)
    total_bytes = 0
    for path in files:
        digest.update(str(path.absolute()).encode("utf-8"))
        digest.update(b"\0")
        if path.is_symlink():
            digest.update(b"symlink\0")
            digest.update(os.readlink(path).encode("utf-8"))
            digest.update(b"\n")
            continue
        digest.update(b"file\0")
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                total_bytes += len(chunk)
                digest.update(chunk)
        digest.update(b"\n")
    return {
        "algorithm": FINGERPRINT_ALGORITHM,
        "digest": digest.hexdigest(),
        "file_count": len(files),
        "bytes": total_bytes,
    }


def stat_tree_fingerprint(paths: Iterable[Path]) -> dict[str, object]:
    """Compatibility name; receipts now use content bytes, never stat metadata."""
    return content_tree_fingerprint(paths)


def command_fingerprint(command: Sequence[str]) -> dict[str, object]:
    digest = hashlib.sha256()
    digest.update(json.dumps(list(command), ensure_ascii=False).encode("utf-8"))
    script = Path(command[1]) if len(command) > 1 else None
    if script is not None and script.is_file():
        digest.update(script.read_bytes())
    return {"algorithm": "sha256", "digest": digest.hexdigest()}


def receipt_bound_export_path(project: Path) -> Path | None:
    """Resolve the current export receipt without permitting path escape."""
    receipt_path = project / "exports" / "current_export_receipt.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        raw = Path(str(receipt["output"]["path"]))
    except (OSError, KeyError, TypeError, json.JSONDecodeError):
        return None
    candidate = raw if raw.is_absolute() else project / raw
    candidate = candidate.resolve()
    try:
        candidate.relative_to(project.resolve())
    except ValueError:
        return None
    return candidate


def export_sample_pages(project: Path) -> list[str]:
    pages = sorted(path.stem for path in (project / "svg_output").glob("P*.svg"))
    if not pages:
        return []
    indices = (0, (len(pages) - 1) // 2, len(pages) - 1)
    return list(dict.fromkeys(pages[index] for index in indices))


def exported_slide_layout_paths(pptx: Path | None, layouts_dir: Path) -> list[Path]:
    if pptx is None or not pptx.is_file():
        return []
    try:
        with zipfile.ZipFile(pptx) as archive:
            numbers = sorted(
                int(match.group(1))
                for name in archive.namelist()
                if (match := re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name))
            )
    except (OSError, zipfile.BadZipFile):
        return []
    return [layouts_dir / f"P{number:02d}.layout.json" for number in numbers]


def export_review_pending(project: Path) -> bool:
    path = project / "analysis" / "export_visible_acceptance_gate_report.json"
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(payload, dict) and payload.get("status") == "pending"


def step_paths(
    label: str,
    project: Path,
    output: Path | None,
) -> tuple[list[Path], list[Path]]:
    common = [
        project / "svg_output",
        project / "design_spec.md",
        project / "spec_lock.md",
        project / "presentation_spec.json",
        project / "deck_plan.json",
    ]
    if label == "scale-readiness":
        return [
            project / "presentation_spec.json",
            project / "deck_plan.json",
            project / "design_spec.md",
            project / "spec_lock.md",
            project / "facts.json",
            project / "evidence_map.json",
            project / "analysis" / "context_package_report.json",
            project / "analysis" / "strategist_decision.json",
            project / "analysis" / "template_inheritance_plan.json",
            project / "template_source",
            project / "templates",
        ], [project / "analysis" / "scale_readiness_report.json"]
    if label == "final-svg-quality":
        return common, [project / "exports" / "svg_quality_report.json"]
    if label == "layout-and-container-integrity":
        return common, [project / "analysis" / "layout_geometry_report.json"]
    if label == "actual-layout-diversity":
        return common, [project / "analysis" / "layout_diversity_report.json"]
    if label == "render-review-surface":
        return [project / "svg_output"], [project / "analysis" / "renders"]
    if label == "prepare-visual-diversity-review":
        return [
            project / "analysis" / "layout_diversity_report.json",
            project / "analysis" / "renders",
        ], [
            project / "analysis" / "visual_diversity_review.json",
            project / "analysis" / "visible_acceptance_report.json",
        ]
    if label == "rendered-layout-diversity-review":
        return [
            *common,
            project / "analysis" / "layout_diversity_report.json",
            project / "analysis" / "renders",
            project / "analysis" / "visual_diversity_review.json",
        ], [project / "analysis" / "visual_diversity_review_gate_report.json"]
    if label == "financial-text-integrity":
        return common, [project / "analysis" / "financial_text_integrity_report.json"]
    if label == "authoring-provenance":
        return [
            *common,
            project / "analysis" / "page-authoring",
            project / "analysis" / "content_density_first_content_report.json",
            project / "analysis" / "page-authoring" / "P01.precomplete-quality.json",
        ], [project / "analysis" / "authoring_provenance_report.json"]
    if label == "live-execution-fidelity":
        return [
            *common,
            project / "analysis" / "execution_journal.json",
            project / "analysis" / "page-authoring",
            project / "analysis" / "page-context",
            project / "analysis" / "layout-geometry",
            project / "analysis" / "renders",
            project / "analysis" / "reviews",
            project / "analysis" / "visible_acceptance_report.json",
            project / "analysis" / "scale_readiness_report.json",
            project / "analysis" / "content_density_first_content_report.json",
        ], [project / "analysis" / "execution_fidelity_report.json"]
    if label == "finalized-svg-assets":
        return [project / "svg_output", project / "images"], [
            *[
                project / "svg_final" / path.name
                for path in sorted((project / "svg_output").glob("P*.svg"))
            ],
            project / "analysis" / "svg_final_manifest.json",
        ]
    if label == "speaker-notes-split":
        return [project / "svg_output", project / "notes" / "total.md"], [
            project / "notes" / f"{path.stem}.md"
            for path in sorted((project / "svg_output").glob("P*.svg"))
        ]
    if label == "benchmark-parity":
        return [
            *common,
            project / "analysis" / "benchmark_profile.json",
        ], [project / "analysis" / "benchmark_parity_report.json"]
    if label == "editable-pptx-export-and-postflight":
        inputs = [
            *common,
            project / "templates",
            project / "images",
            project / "notes",
            project / "analysis" / "export_geometry_compatibility.json",
            project / "exports" / "svg_quality_report.json",
            project / "analysis" / "execution_fidelity_report.json",
        ]
        selected_output = output or receipt_bound_export_path(project)
        outputs = [] if selected_output is None else [
            selected_output,
            selected_output.with_suffix(".report.json"),
            selected_output.with_name(selected_output.name + ".trace.json"),
            project / "exports" / "template_clean_export_base.pptx",
            project / "exports" / "current_export_receipt.json",
        ]
        return inputs, outputs
    if label == "post-export-visible-surface":
        inputs = [
            *common,
            project / "exports" / "template_clean_export_base.pptx",
            project / "exports" / "current_export_receipt.json",
        ]
        selected_output = output or receipt_bound_export_path(project)
        if selected_output is not None:
            inputs.extend([
                selected_output,
                selected_output.with_name(selected_output.name + ".trace.json"),
            ])
        return inputs, [project / "analysis" / "export_surface_report.json"]
    if label == "post-export-layout-evidence":
        inputs = [project / "exports" / "current_export_receipt.json"]
        selected_output = output or receipt_bound_export_path(project)
        if selected_output is not None:
            inputs.append(selected_output)
        layouts_dir = project / "analysis" / "pptx-layouts"
        return inputs, [
            layouts_dir / "manifest.json",
            *exported_slide_layout_paths(selected_output, layouts_dir),
        ]
    if label == "post-export-typography":
        inputs = [
            project / "spec_lock.md",
            project / "analysis" / "pptx-layouts",
            project / "exports" / "current_export_receipt.json",
        ]
        selected_output = output or receipt_bound_export_path(project)
        if selected_output is not None:
            inputs.append(selected_output)
        return inputs, [project / "analysis" / "visual_typography_report.json"]
    if label == "post-export-office-review-surface":
        selected_output = output or receipt_bound_export_path(project)
        inputs = [
            project / "exports" / "current_export_receipt.json",
            project / "svg_output",
        ]
        if selected_output is not None:
            inputs.append(selected_output)
        render_dir = project / "analysis" / "export-renders"
        return inputs, [
            render_dir / "manifest.json",
            render_dir / "contact-sheet.png",
            *[render_dir / f"{page}.png" for page in export_sample_pages(project)],
        ]
    if label == "post-export-visible-acceptance":
        selected_output = output or receipt_bound_export_path(project)
        inputs = [
            project / "exports" / "current_export_receipt.json",
            project / "analysis" / "export-renders",
            project / "analysis" / "export_visible_acceptance_report.json",
        ]
        if selected_output is not None:
            inputs.append(selected_output)
        return inputs, [
            project / "analysis" / "export_visible_acceptance_gate_report.json"
        ]
    if label == "native-template-inheritance":
        inputs = [
            *common,
            project / "analysis" / "template_inheritance_plan.json",
            project / "template_source" / "template_manifest.json",
        ]
        selected_output = output or receipt_bound_export_path(project)
        if selected_output is not None:
            inputs.append(selected_output)
        return inputs, [project / "analysis" / "template_inheritance_report.json"]
    if label == "golden-parity":
        return [
            *common,
            project / "analysis" / "golden_parity_profile.json",
            project / "analysis" / "layout_geometry_report.json",
            project / "analysis" / "visible_acceptance_report.json",
            project / "analysis" / "representative_review_gate_report.json",
            project / "analysis" / "template_inheritance_report.json",
            project / "exports" / "svg_quality_report.json",
        ], [project / "analysis" / "golden_parity_report.json"]
    if label == "final-generation-route":
        selected_output = output or receipt_bound_export_path(project)
        inputs = [
            *common,
            project / "svg_final",
            project / "analysis" / "svg_final_manifest.json",
            project / "notes",
            project / "analysis" / "preference_confirmation_report.json",
            project / "analysis" / "context_package_report.json",
            project / "analysis" / "scale_readiness_report.json",
            project / "analysis" / "authoring_provenance_report.json",
            project / "analysis" / "benchmark_parity_report.json",
            project / "analysis" / "execution_fidelity_report.json",
            project / "analysis" / "layout_geometry_report.json",
            project / "analysis" / "layout_diversity_report.json",
            project / "analysis" / "financial_text_integrity_report.json",
            project / "analysis" / "visual_typography_report.json",
            project / "analysis" / "export_surface_report.json",
            project / "analysis" / "export_visible_acceptance_report.json",
            project / "analysis" / "export_visible_acceptance_gate_report.json",
            project / "analysis" / "export-renders",
            project / "analysis" / "template_inheritance_report.json",
            project / "analysis" / "golden_parity_report.json",
            project / "analysis" / "visible_acceptance_report.json",
            project / "analysis" / "page-authoring" / "P01.precomplete-quality.json",
            project / "exports" / "svg_quality_report.json",
            project / "exports" / "current_export_receipt.json",
        ]
        if selected_output is not None:
            inputs.extend([selected_output, selected_output.with_suffix(".report.json")])
        return inputs, [project / "exports" / "generation_route_proof.json"]
    raise ValueError(f"unknown closeout step: {label}")


def receipt_path(project: Path, label: str) -> Path:
    return project / "analysis" / "refinement-closeout" / f"{label}.json"


def resumable_receipt(
    *,
    label: str,
    command: Sequence[str],
    project: Path,
    output: Path | None,
) -> dict[str, object] | None:
    path = receipt_path(project, label)
    inputs, outputs = step_paths(label, project, output)
    if not path.is_file():
        return None
    try:
        receipt = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if receipt.get("schema") != RECEIPT_SCHEMA:
        return None
    warning_pass = (
        receipt.get("status") == "warning-passed"
        and label in OPTIONAL_MECHANICAL_WARNING_STEPS
    )
    if receipt.get("status") != "passed" and not warning_pass:
        return None
    if receipt.get("command_fingerprint") != command_fingerprint(command):
        return None
    if receipt.get("input_fingerprint") != content_tree_fingerprint(inputs):
        return None
    if warning_pass:
        return receipt
    if not outputs or not all(item.is_file() for item in outputs):
        return None
    if receipt.get("output_fingerprint") != content_tree_fingerprint(outputs):
        return None
    return receipt


def closeout_failure_next_action(
    label: str,
    diagnostics: Sequence[str],
    *,
    project: Path | None = None,
) -> dict[str, object]:
    """Reduce a failed child stage to one bounded, actionable repair instruction."""
    normalized_diagnostics = [
        " ".join(str(item).split()) for item in diagnostics if str(item).strip()
    ]
    renderer_error_code = next(
        (
            code
            for code in (
                "renderer_canvas_mismatch",
                "review_surface_invalid",
                "renderer_png_invalid",
                "renderer_publish_failed",
            )
            if any(code in item for item in normalized_diagnostics)
        ),
        None,
    )
    if label == "post-export-office-review-surface" and renderer_error_code is not None:
        return {
            "kind": "repair-closeout-step",
            "page": None,
            "reason": (
                next(
                    item for item in normalized_diagnostics
                    if renderer_error_code in item
                )
            )[:500],
            "failed_step": label,
            "repair_step": label,
            "failure_scope": "infrastructure",
            "error_code": renderer_error_code,
        }
    if project is not None and label == "live-execution-fidelity":
        report_path = project / "analysis" / "execution_fidelity_report.json"
        try:
            fidelity = json.loads(report_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            fidelity = None
        failures = fidelity.get("failures") if isinstance(fidelity, dict) else None
        failure_text = [
            str(item).strip()
            for item in failures if isinstance(item, str) and item.strip()
        ] if isinstance(failures, list) else []
        if failure_text and all(item.startswith("visible acceptance") for item in failure_text):
            return {
                "kind": "review-pre-export-receipt",
                "page": None,
                "reason": " | ".join(failure_text)[:500],
                "failed_step": label,
            }
        diagnostics = [*failure_text, *diagnostics]
    if project is not None and label == "post-export-typography":
        report_path = project / "analysis" / "visual_typography_report.json"
        try:
            typography = json.loads(report_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            typography = None
        failures = typography.get("failures") if isinstance(typography, dict) else None
        evidence_failures = [
            failure for failure in failures if isinstance(failure, dict)
            and str(failure.get("id") or "").startswith(("missing-slide-layout", "missing-layout-evidence", "stale-layout-evidence"))
        ] if isinstance(failures, list) else []
        if evidence_failures:
            return {
                "kind": "repair-closeout-step",
                "page": None,
                "reason": (
                    "The receipt-bound PPTX typography evidence is missing or stale; "
                    "regenerate exported layout evidence without reopening authored pages."
                ),
                "failed_step": label,
                "repair_step": "post-export-layout-evidence",
            }
        page_targets: dict[str, list[dict[str, object]]] = {}
        for failure in failures if isinstance(failures, list) else []:
            if not isinstance(failure, dict):
                continue
            slide = failure.get("slide")
            number = int(slide) if isinstance(slide, int) and slide > 0 else None
            part = failure.get("part")
            if number is None and isinstance(part, str):
                match = PPTX_SLIDE_PART_RE.search(part)
                number = int(match.group(1)) if match else None
            if number is None:
                continue
            page = f"P{number:02d}"
            target = {
                key: failure[key]
                for key in (
                    "id", "part", "slide", "run", "role", "slot", "text",
                    "expected", "actual", "message", "minimum", "minimum_median",
                    "target",
                )
                if key in failure
            }
            target["failed_step"] = label
            page_targets.setdefault(page, []).append(target)
        if page_targets:
            page = sorted(page_targets)[0]
            targets = page_targets[page]
            first = targets[0]
            text = str(first.get("text") or first.get("id") or "text run")
            expected = next(
                (
                    first.get(key)
                    for key in ("expected", "minimum_median", "minimum", "target")
                    if first.get(key) is not None
                ),
                None,
            )
            return {
                "kind": "repair-page",
                "page": page,
                "reason": (
                    f"{page} typography target {text!r}: actual "
                    f"{first.get('actual')!r}, expected {expected!r}"
                )[:500],
                "failed_step": label,
                "targets": targets,
            }
    if label == "editable-pptx-export-and-postflight" and any(
        'data-pptx-object="connector" requires preset or preserved custom geometry'
        in str(item)
        for item in diagnostics
    ):
        targets: dict[str, list[dict[str, object]]] = {}
        for directory in (project / "svg_final", project / "svg_output") if project else ():
            if not directory.is_dir():
                continue
            for svg in sorted(directory.glob("P*.svg")):
                if svg.stem in targets:
                    continue
                try:
                    root = ET.parse(svg).getroot()
                except (OSError, ET.ParseError):
                    continue
                page_targets: list[dict[str, object]] = []
                for index, element in enumerate(root.iter(), start=1):
                    if (
                        element.get("data-pptx-object") != "connector"
                        or element.get("data-pptx-prst") is not None
                        or element.get("data-pptx-geometry-kind") == "custom"
                    ):
                        continue
                    page_targets.append(
                        {
                            "id": "connector-missing-native-geometry",
                            "element": element.get("id") or f"element[{index}]",
                            "tag": element.tag.rsplit("}", 1)[-1],
                            "expected": "data-pptx-prst or preserved custom geometry",
                            "actual": "connector marker only",
                        }
                    )
                if page_targets:
                    targets[svg.stem] = page_targets
        if targets:
            page = sorted(targets)[0]
            return {
                "kind": "repair-export-geometry",
                "page": page,
                "reason": (
                    f"{page} contains line/path elements mislabeled as PowerPoint "
                    "connectors without preset or preserved custom geometry"
                ),
                "failed_step": label,
                "failure_family": "export-geometry-compatibility-v1",
                "targets": targets[page],
            }

    structured: list[str] = []
    if project is not None and label == "post-export-visible-acceptance":
        for path, field in (
            (
                project / "analysis" / "export_visible_acceptance_report.json",
                "unresolved_hard_issues",
            ),
            (
                project / "analysis" / "export_visible_acceptance_gate_report.json",
                "failures",
            ),
        ):
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            values = payload.get(field) if isinstance(payload, dict) else None
            if isinstance(values, list):
                structured.extend(
                    str(item) for item in values if isinstance(item, str) and item.strip()
                )
    cleaned = [" ".join(str(item).split()) for item in [*structured, *diagnostics]]
    cleaned = [item for item in cleaned if item]
    page_line = next(
        (item for item in cleaned if PAGE_REFERENCE_RE.search(item)),
        None,
    )
    reason = page_line or (cleaned[-1] if cleaned else f"closeout step {label} failed")
    match = PAGE_REFERENCE_RE.search(reason)
    page = f"P{int(match.group(1)):02d}" if match else None
    export_geometry_failure = bool(
        page
        and EXPORT_GEOMETRY_CONTEXT_RE.search(reason)
        and EXPORT_GEOMETRY_PRIMITIVE_RE.search(reason)
    )
    return {
        "kind": (
            "repair-export-geometry"
            if export_geometry_failure
            else ("repair-page" if page else "repair-closeout-step")
        ),
        "page": page,
        "reason": reason[:500],
        "failed_step": label,
        **(
            {"failure_family": "export-geometry-compatibility-v1"}
            if export_geometry_failure
            else {}
        ),
    }


def preserves_template_assets(project: Path) -> bool:
    try:
        spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    return (
        isinstance(spec, dict)
        and spec.get("template_adherence") in STRUCTURED_TEMPLATE_POLICIES
    )


def speaker_notes_requested(project: Path) -> bool:
    try:
        spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(spec, dict) and spec.get("speaker_notes") == "requested"


def is_create_project(project: Path) -> bool:
    try:
        spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(spec, dict) and spec.get("workflow_route") in {
        "direct-create",
        "full-create",
    }


def build_steps(project: Path, output: Path | None) -> list[tuple[str, list[str]]]:
    svg_dir = project / "svg_output"
    export_command = [
        sys.executable,
        str(ENGINE_SCRIPTS / "svg_to_pptx.py"),
        str(project),
    ]
    if output is not None:
        export_command.extend(["--output", str(output)])
    if preserves_template_assets(project):
        export_command.append("--no-image-optimize")
    notes_requested = speaker_notes_requested(project)
    if not notes_requested:
        export_command.append("--no-notes")
    export_command.append("--conversion-trace")
    surface_gate_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "validate" / "export_surface_gate.py"),
        str(project),
        "--output",
        str(project / "analysis" / "export_surface_report.json"),
    ]
    if output is not None:
        surface_gate_command.extend(["--pptx", str(output)])
    template_gate_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "validate" / "template_inheritance_gate.py"),
        str(project),
        "--phase",
        "post-export",
        "--output",
        str(project / "analysis" / "template_inheritance_report.json"),
    ]
    if output is not None:
        template_gate_command.extend(["--pptx", str(output)])
    typography_gate_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "validate" / "visual_typography_gate.py"),
    ]
    if output is not None:
        typography_gate_command.append(str(output))
    typography_gate_command.extend(
        [
            "--project",
            str(project),
            "--output",
            str(project / "analysis" / "visual_typography_report.json"),
        ]
    )
    layout_evidence_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "validate" / "visual_typography_gate.py"),
    ]
    if output is not None:
        layout_evidence_command.append(str(output))
    layout_evidence_command.extend(
        [
            "--project",
            str(project),
            "--prepare-layout-evidence",
        ]
    )
    export_review_surface_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "presentation_engine" / "visual_review.py"),
        str(project),
        "--export-pptx",
    ]
    export_review_gate_command = [
        sys.executable,
        str(SKILL_ROOT / "scripts" / "validate" / "visual_diversity_review_gate.py"),
        str(project),
        "--export-review",
        "--ensure",
        "--output",
        str(project / "analysis" / "export_visible_acceptance_gate_report.json"),
        "--json",
    ]
    steps = [
        (
            "scale-readiness",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "scale_readiness_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "scale_readiness_report.json"),
            ],
        ),
        (
            "final-svg-quality",
            [
                sys.executable,
                str(ENGINE_SCRIPTS / "svg_quality_checker.py"),
                str(project),
                "--stage",
                "final",
                "--json",
            ],
        ),
        (
            "layout-and-container-integrity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "layout_geometry_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "layout_geometry_report.json"),
            ],
        ),
        (
            "financial-text-integrity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "financial_text_integrity_gate.py"),
                str(svg_dir),
                "--presentation-spec",
                str(project / "presentation_spec.json"),
                "--output",
                str(project / "analysis" / "financial_text_integrity_report.json"),
            ],
        ),
        (
            "actual-layout-diversity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "layout_diversity_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "layout_diversity_report.json"),
            ],
        ),
        (
            "authoring-provenance",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "authoring_provenance_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "authoring_provenance_report.json"),
            ],
        ),
        (
            "live-execution-fidelity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "execution_fidelity_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "execution_fidelity_report.json"),
            ],
        ),
        (
            "finalized-svg-assets",
            [
                sys.executable,
                str(ENGINE_SCRIPTS / "finalize_svg.py"),
                str(project),
            ],
        ),
        (
            "benchmark-parity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "benchmark_parity_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "benchmark_parity_report.json"),
            ],
        ),
        ("editable-pptx-export-and-postflight", export_command),
        ("post-export-layout-evidence", layout_evidence_command),
        ("post-export-typography", typography_gate_command),
        ("post-export-visible-surface", surface_gate_command),
        ("post-export-office-review-surface", export_review_surface_command),
        ("post-export-visible-acceptance", export_review_gate_command),
        ("native-template-inheritance", template_gate_command),
        (
            "golden-parity",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "golden_parity_gate.py"),
                str(project),
                "--output",
                str(project / "analysis" / "golden_parity_report.json"),
            ],
        ),
        (
            "final-generation-route",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "generation_route_gate.py"),
                str(project),
            ],
        ),
    ]
    if notes_requested:
        finalize_index = next(
            index
            for index, (label, _) in enumerate(steps)
            if label == "finalized-svg-assets"
        )
        steps.insert(
            finalize_index + 1,
            (
                "speaker-notes-split",
                [
                    sys.executable,
                    str(ENGINE_SCRIPTS / "total_md_split.py"),
                    str(project),
                    "--quiet",
                ],
            ),
        )
    review_path = project / "analysis" / "visual_diversity_review.json"
    if review_path.is_file():
        diversity_index = next(
            index
            for index, (label, _) in enumerate(steps)
            if label == "actual-layout-diversity"
        )
        steps.insert(
            diversity_index + 1,
            (
                "rendered-layout-diversity-review",
                [
                    sys.executable,
                    str(SKILL_ROOT / "scripts" / "validate" / "visual_diversity_review_gate.py"),
                    str(project),
                    "--output",
                    str(project / "analysis" / "visual_diversity_review_gate_report.json"),
                ],
            ),
        )
    return steps


def build_prepare_review_steps(project: Path) -> list[tuple[str, list[str]]]:
    steps = build_steps(project, None)
    diversity_index = next(
        index
        for index, (label, _) in enumerate(steps)
        if label == "actual-layout-diversity"
    )
    return [
        *steps[: diversity_index + 1],
        (
            "render-review-surface",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "presentation_engine" / "visual_review.py"),
                str(project),
            ],
        ),
        (
            "prepare-visual-diversity-review",
            [
                sys.executable,
                str(SKILL_ROOT / "scripts" / "validate" / "visual_diversity_review_gate.py"),
                str(project),
                "--prepare",
                "--json",
            ],
        ),
    ]


def run_step(
    label: str,
    command: Sequence[str],
    project: Path,
    *,
    heartbeat_seconds: float,
) -> tuple[int, float, list[str]]:
    print(f"[{label}] started", flush=True)
    started = time.monotonic()
    environment = engine_environment(ENGINE_PATHS, os.environ)
    environment["PYTHONUNBUFFERED"] = "1"
    diagnostic_tail: list[str] = []

    def remember(line: str) -> None:
        normalized = line.strip()
        if not normalized:
            return
        diagnostic_tail.append(normalized)
        del diagnostic_tail[:-12]

    def emit(line: str) -> None:
        remember(line)
        sys.stdout.write(line)
        sys.stdout.flush()

    def heartbeat(elapsed: float) -> None:
        print(f"[{label}] running; elapsed={elapsed:.1f}s", flush=True)

    category = (
        "export"
        if "export" in label or label in {"final-route", "editable-pptx"}
        else "render"
        if "render" in label or "review-surface" in label
        else "validator"
    )
    try:
        completed = PROCESS.run_streaming(
            list(command),
            category=category,
            label=f"closeout-{label}",
            receipt_dir=project / "analysis" / "process-timeouts",
            heartbeat_seconds=heartbeat_seconds,
            on_line=emit,
            on_heartbeat=heartbeat,
            cwd=project,
            env=environment,
        )
    except PROCESS.ProcessDeadlineExceeded as exc:
        remember(str(exc))
        duration = time.monotonic() - started
        print(f"BLOCKED: refinement closeout timed out at {label}", file=sys.stderr)
        return 124, duration, diagnostic_tail
    duration = time.monotonic() - started
    returncode = completed.returncode
    if returncode != 0:
        print(f"BLOCKED: refinement closeout stopped at {label}", file=sys.stderr)
        return returncode, duration, diagnostic_tail
    print(f"[{label}] passed; elapsed={duration:.1f}s", flush=True)
    return 0, duration, diagnostic_tail


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Recompute all final evidence, export PPTX, and prove the route."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument(
        "--plan",
        action="store_true",
        help="Print the exact ordered closeout stages without running them.",
    )
    parser.add_argument(
        "--prepare-review",
        action="store_true",
        help=(
            "Run deterministic pre-export checks, prepare analysis/renders/, "
            "and stop with a pending visual review instead of exporting."
        ),
    )
    parser.add_argument(
        "--no-resume",
        action="store_true",
        help="Ignore fresh step receipts and rerun every closeout stage.",
    )
    parser.add_argument(
        "--heartbeat-seconds",
        type=float,
        default=30.0,
        help="Emit a progress heartbeat while a child stage is silent (default: 30).",
    )
    parser.add_argument(
        "--report",
        type=Path,
        help="Write the aggregate timing report to this path.",
    )
    args = parser.parse_args()
    project = args.project.resolve()
    try:
        require_mutation_allowed(project, "run closeout")
    except RuntimeError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 1
    output = args.output.resolve() if args.output else None
    if output is not None:
        exports = (project / "exports").resolve()
        try:
            output.relative_to(exports)
        except ValueError:
            print(
                f"output must remain under the project exports directory: {exports}",
                file=sys.stderr,
            )
            return 2
    if args.prepare_review and output is not None:
        print("--prepare-review cannot be combined with --output", file=sys.stderr)
        return 2
    steps = (
        build_prepare_review_steps(project)
        if args.prepare_review
        else build_steps(project, output)
    )
    if args.plan:
        print(
            json.dumps(
                {
                    "project": str(project),
                    "steps": [
                        {"label": label, "command": command}
                        for label, command in steps
                    ],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    if not project.is_dir():
        print(f"project does not exist: {project}", file=sys.stderr)
        return 2
    if args.heartbeat_seconds <= 0:
        print("--heartbeat-seconds must be greater than zero", file=sys.stderr)
        return 2
    create_project = is_create_project(project)
    if create_project:
        try:
            WORKFLOW_TIMING.ensure_started(project, "create", "closeout")
        except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
            print(f"BLOCKED: cannot start closeout timing: {exc}", file=sys.stderr)
            return 1
    report_path = (
        args.report.resolve()
        if args.report
        else project / "analysis" / "refinement_closeout_report.json"
    )
    report: dict[str, object] = {
        "schema": REPORT_SCHEMA,
        "status": "running",
        "project": str(project),
        "output": str(output) if output is not None else None,
        "resume_enabled": not args.no_resume,
        "mode": "prepare-review" if args.prepare_review else "closeout",
        "started_at": utc_now(),
        "steps": [],
    }
    overall_started = time.monotonic()
    for label, command in steps:
        inputs, outputs = step_paths(label, project, output)
        cached = None if args.no_resume else resumable_receipt(
            label=label,
            command=command,
            project=project,
            output=output,
        )
        if cached is not None:
            print(
                f"[{label}] skipped; fresh receipt from {cached.get('completed_at')}",
                flush=True,
            )
            report["steps"].append({
                "label": label,
                "status": "skipped-fresh",
                "duration_seconds": 0.0,
                "receipt": str(receipt_path(project, label)),
            })
            atomic_write_json(report_path, report)
            if label == "post-export-visible-acceptance" and export_review_pending(project):
                report["status"] = "review-ready"
                report["review_stage"] = "post-export-office-sample"
                report["completed_at"] = utc_now()
                report["duration_seconds"] = round(
                    time.monotonic() - overall_started,
                    3,
                )
                atomic_write_json(report_path, report)
                print("Catalyst refinement closeout: post-export review-ready")
                return 0
            continue
        input_fingerprint = content_tree_fingerprint(inputs)
        command_digest = command_fingerprint(command)
        code, duration, diagnostic_tail = run_step(
            label,
            command,
            project,
            heartbeat_seconds=args.heartbeat_seconds,
        )
        step_result = {
            "label": label,
            "status": "passed" if code == 0 else "failed",
            "duration_seconds": round(duration, 3),
            "receipt": str(receipt_path(project, label)),
        }
        report["steps"].append(step_result)
        if code != 0:
            report["status"] = "failed"
            report["failed_step"] = label
            report["failed_input_fingerprint"] = input_fingerprint
            report["failed_command_fingerprint"] = command_digest
            report["next_action"] = closeout_failure_next_action(
                label,
                diagnostic_tail,
                project=project,
            )
            report["diagnostic_tail"] = diagnostic_tail[-4:]
            report["completed_at"] = utc_now()
            report["duration_seconds"] = round(time.monotonic() - overall_started, 3)
            atomic_write_json(report_path, report)
            return code
        _, completed_outputs = step_paths(label, project, output)
        receipt = {
            "schema": RECEIPT_SCHEMA,
            "status": "passed",
            "label": label,
            "command": list(command),
            "command_fingerprint": command_digest,
            "input_fingerprint": input_fingerprint,
            "output_fingerprint": content_tree_fingerprint(completed_outputs),
            "duration_seconds": round(duration, 3),
            "completed_at": utc_now(),
        }
        atomic_write_json(receipt_path(project, label), receipt)
        atomic_write_json(report_path, report)
        if label == "post-export-visible-acceptance" and export_review_pending(project):
            report["status"] = "review-ready"
            report["review_stage"] = "post-export-office-sample"
            report["completed_at"] = utc_now()
            report["duration_seconds"] = round(time.monotonic() - overall_started, 3)
            atomic_write_json(report_path, report)
            print("Catalyst refinement closeout: post-export review-ready")
            return 0
    report["status"] = "review-ready" if args.prepare_review else "passed"
    report["completed_at"] = utc_now()
    report["duration_seconds"] = round(time.monotonic() - overall_started, 3)
    atomic_write_json(report_path, report)
    if create_project and not args.prepare_review:
        try:
            WORKFLOW_TIMING.ensure_completed(project, "create", "closeout")
        except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
            print(f"BLOCKED: cannot complete closeout timing: {exc}", file=sys.stderr)
            return 1
    print(
        "Catalyst refinement closeout: review-ready"
        if args.prepare_review
        else "Catalyst refinement closeout: passed"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
