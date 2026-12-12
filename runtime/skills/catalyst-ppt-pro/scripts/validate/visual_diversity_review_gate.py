#!/usr/bin/env python3
"""Prepare or validate rendered-page multimodal diversity evidence.

Boundary: deterministic standalone Skill validation. It fingerprints existing
rendered PNGs and validates a human/agent-authored perceptual review; it never
calls a model, renders slides, parses templates, exports PPTX, or authors content.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import struct
from typing import Any


SCHEMA = "catalyst.visual-diversity-review.v1"
VISIBLE_ACCEPTANCE_SCHEMA = "catalyst.visible-acceptance.v1"
EXPORT_VISIBLE_ACCEPTANCE_SCHEMA = "catalyst.export-visible-acceptance.v1"
EXPORT_RENDER_SCHEMA = "catalyst.export-render-review-surface.v1"
LAYOUT_SCHEMA = "catalyst.actual-layout-diversity-report.v1"
REQUIRED_CHECKS = (
    "repeated_component_skeleton",
    "declared_actual_composition_match",
    "perceptual_deck_rhythm",
    "template_independent_content_ambition",
)
FINDING_REQUIRED_FIELDS = ("finding_id", "pages", "description", "resolution", "status")
FINDING_STATUS_VALUES = ("resolved", "approved-exception")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def png_dimensions(path: Path) -> tuple[int, int]:
    """Read PNG IHDR dimensions for deterministic review-surface geometry gates."""
    with path.open("rb") as stream:
        header = stream.read(24)
    if len(header) < 24 or not header.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError(f"render is not a canonical PNG: {path}")
    width, height = struct.unpack(">II", header[16:24])
    if width <= 0 or height <= 0:
        raise ValueError(f"render has invalid PNG dimensions: {path}")
    return width, height


def positive_dimensions(
    value: object,
    width_key: str,
    height_key: str,
) -> tuple[int, int] | None:
    if not isinstance(value, dict):
        return None
    width = value.get(width_key)
    height = value.get(height_key)
    if (
        not isinstance(width, int)
        or isinstance(width, bool)
        or width <= 0
        or not isinstance(height, int)
        or isinstance(height, bool)
        or height <= 0
    ):
        return None
    return width, height


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, path)


def render_files(project: Path) -> list[Path]:
    return sorted((project / "analysis" / "renders").glob("P*.png"))


def render_fingerprint(project: Path) -> dict[str, Any]:
    files = render_files(project)
    contact_sheet = project / "analysis" / "renders" / "contact-sheet.png"
    return {
        "file_count": len(files),
        "files": [{"file": path.name, "sha256": sha256(path)} for path in files],
        "contact_sheet": (
            {"file": contact_sheet.name, "sha256": sha256(contact_sheet)}
            if contact_sheet.is_file()
            else None
        ),
    }


def current_export(project: Path) -> tuple[Path, str, str]:
    """Resolve the exact exported PPTX and receipt hashes used for review."""
    project = project.resolve()
    receipt_path = project / "exports" / "current_export_receipt.json"
    receipt = load_object(receipt_path)
    output = receipt.get("output")
    if (
        receipt.get("schema") != "catalyst.pptx-export-receipt.v1"
        or receipt.get("status") != "passed"
        or not isinstance(output, dict)
        or not isinstance(output.get("path"), str)
        or not isinstance(output.get("sha256"), str)
    ):
        raise ValueError("current export receipt is not releasable")
    pptx = (project / str(output["path"])).resolve()
    try:
        pptx.relative_to(project.resolve())
    except ValueError as exc:
        raise ValueError("current export receipt output escapes the project") from exc
    if not pptx.is_file() or sha256(pptx) != output["sha256"]:
        raise ValueError("current export receipt output is missing or stale")
    return pptx, str(output["sha256"]), sha256(receipt_path)


def export_render_files(project: Path) -> list[Path]:
    return sorted((project / "analysis" / "export-renders").glob("P*.png"))


def export_render_fingerprint(project: Path) -> dict[str, Any]:
    render_dir = project / "analysis" / "export-renders"
    files = export_render_files(project)
    contact_sheet = render_dir / "contact-sheet.png"
    return {
        "file_count": len(files),
        "files": [{"file": path.name, "sha256": sha256(path)} for path in files],
        "contact_sheet": (
            {"file": contact_sheet.name, "sha256": sha256(contact_sheet)}
            if contact_sheet.is_file()
            else None
        ),
    }


def expected_export_sample_pages(project: Path) -> list[str]:
    pages = sorted(path.stem for path in (project / "svg_output").glob("P*.svg"))
    if not pages:
        return []
    indices = (0, (len(pages) - 1) // 2, len(pages) - 1)
    return list(dict.fromkeys(pages[index] for index in indices))


def export_render_surface_failures(project: Path) -> list[str]:
    failures: list[str] = []
    try:
        _pptx, pptx_sha, _receipt_sha = current_export(project)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        return [f"export review cannot resolve current PPTX: {exc}"]
    expected = expected_export_sample_pages(project)
    actual = [path.stem for path in export_render_files(project)]
    if actual != expected:
        failures.append(
            f"export review page roster mismatch: expected {expected}, found {actual}"
        )
    render_dir = project / "analysis" / "export-renders"
    contact_sheet = render_dir / "contact-sheet.png"
    if not contact_sheet.is_file():
        failures.append("export review surface is missing contact-sheet.png")
    try:
        manifest = load_object(render_dir / "manifest.json")
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        failures.append(f"export review surface manifest is invalid: {exc}")
        return failures
    if manifest.get("schema") != EXPORT_RENDER_SCHEMA:
        failures.append("export review surface manifest schema is invalid")
    if manifest.get("pptx_sha256") != pptx_sha:
        failures.append("export review surface is stale for the receipt-bound PPTX")
    if manifest.get("sample_policy") != "first-lower-middle-last":
        failures.append("export review surface sample policy is invalid")
    slide_size = positive_dimensions(manifest.get("slide_size"), "width_emu", "height_emu")
    render_size = positive_dimensions(manifest.get("render_size"), "width", "height")
    if slide_size is None:
        failures.append("export review surface manifest slide_size is invalid")
    if render_size is None:
        failures.append("export review surface manifest render_size is invalid")
    if slide_size is not None and render_size is not None:
        slide_width, slide_height = slide_size
        render_width, render_height = render_size
        ratio_error = abs(
            (render_width / render_height) - (slide_width / slide_height)
        ) / (slide_width / slide_height)
        if ratio_error > 0.001:
            failures.append(
                "renderer_canvas_mismatch: export review raster ratio does not "
                "match receipt-bound PPTX p:sldSz"
            )
    records = manifest.get("pages")
    if not isinstance(records, dict):
        failures.append("export review surface manifest pages must be an object")
        return failures
    for page in expected:
        record = records.get(f"{page}.svg")
        render = render_dir / f"{page}.png"
        if not isinstance(record, dict):
            failures.append(f"export review surface manifest is missing {page}")
            continue
        if record.get("pptx_sha256") != pptx_sha:
            failures.append(f"export review surface is stale for {page}")
        if not render.is_file() or record.get("render_sha256") != sha256(render):
            failures.append(f"export review surface is stale for {page}.png")
            continue
        if render_size is not None and record.get("render_size") != manifest.get("render_size"):
            failures.append(
                f"renderer_canvas_mismatch: export review manifest size differs for {page}"
            )
        try:
            actual_size = png_dimensions(render)
        except (OSError, ValueError) as exc:
            failures.append(str(exc))
            continue
        if render_size is not None and actual_size != render_size:
            failures.append(
                "renderer_canvas_mismatch: export review PNG "
                f"{page} expected {render_size[0]}x{render_size[1]}, actual "
                f"{actual_size[0]}x{actual_size[1]}"
            )
    return failures


def load_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def render_surface_failures(project: Path) -> list[str]:
    failures: list[str] = []
    expected = sorted(path.stem for path in (project / "svg_output").glob("P*.svg"))
    actual = sorted(path.stem for path in render_files(project))
    if not expected:
        failures.append("render review surface has no authored SVG pages")
    if actual != expected:
        failures.append(
            f"render review surface page roster mismatch: expected {expected}, found {actual}"
        )
    render_dir = project / "analysis" / "renders"
    contact_sheet = render_dir / "contact-sheet.png"
    if not contact_sheet.is_file():
        failures.append("render review surface is missing contact-sheet.png")
    try:
        manifest = load_object(render_dir / "manifest.json")
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        failures.append(f"render review surface manifest is invalid: {exc}")
        return failures
    if manifest.get("schema") != "catalyst.render-review-surface.v1":
        failures.append("render review surface manifest schema is invalid")
    pages = manifest.get("pages")
    if not isinstance(pages, dict):
        failures.append("render review surface manifest pages must be an object")
        return failures
    for page in expected:
        source = project / "svg_output" / f"{page}.svg"
        render = render_dir / f"{page}.png"
        record = pages.get(f"{page}.svg")
        if not isinstance(record, dict):
            failures.append(f"render review surface manifest is missing {page}")
            continue
        if record.get("source_sha256") != sha256(source):
            failures.append(f"render review surface is stale for {page}.svg")
        if not render.is_file() or record.get("render_sha256") != sha256(render):
            failures.append(f"render review surface is stale for {page}.png")
    return failures


def prepare_review(project: Path, output: Path) -> dict[str, Any]:
    diversity_path = project / "analysis" / "layout_diversity_report.json"
    diversity = load_object(diversity_path)
    if diversity.get("schema") != LAYOUT_SCHEMA:
        raise ValueError("actual layout diversity report is missing or has the wrong schema")
    surface_failures = render_surface_failures(project)
    if surface_failures:
        raise ValueError(" | ".join(surface_failures))
    candidates = diversity.get("multimodal_review_candidates")
    if not isinstance(candidates, list):
        candidates = []
    payload: dict[str, Any] = {
        "schema": SCHEMA,
        "status": "pending",
        "method": "multimodal-rendered-png-review",
        "review_scope": "full-deck-contact-sheet-plus-deterministic-candidates",
        "reviewer": None,
        "completed_at": None,
        "layout_diversity_report_sha256": sha256(diversity_path),
        "render_fingerprint": render_fingerprint(project),
        "candidate_pages": candidates,
        "checks": {name: "pending" for name in REQUIRED_CHECKS},
        "findings": [],
        "finding_contract": {
            "required_fields": list(FINDING_REQUIRED_FIELDS),
            "status_values": list(FINDING_STATUS_VALUES),
            "field_types": {
                "finding_id": "non-empty string",
                "pages": "non-empty array of PNN strings",
                "description": "non-empty string",
                "resolution": "non-empty string",
                "status": "resolved or approved-exception",
            },
        },
        "instructions": [
            "Review the existing rendered PNG contact sheet; do not rerun template import or PPTX export.",
            "Inspect candidate pages at full size when the contact sheet suggests a repeated skeleton.",
            "Set every check to passed only after repeated right/left rails, bottom strips, card grids, and near-identical visual centers are resolved or explicitly approved.",
            "For structured-template decks, confirm the inherited frame has not reduced content-area composition freedom, visual hierarchy, evidence visualization, or page-to-page distinctness.",
        ],
    }
    atomic_write_json(output, payload)
    return payload


def prepare_visible_acceptance(project: Path, output: Path) -> dict[str, Any]:
    """Prepare page-bound review slots without making perceptual judgments."""
    surface_failures = render_surface_failures(project)
    if surface_failures:
        raise ValueError(" | ".join(surface_failures))
    pages = []
    for render in render_files(project):
        pages.append({
            "page": render.stem,
            "density_status": "pending",
            "font_status": "pending",
            "craft_status": "pending",
            "language_naturalness_status": "pending",
            "template_fidelity_status": "pending",
            "render_path": str(render.relative_to(project)),
            "render_sha256": sha256(render),
        })
    payload: dict[str, Any] = {
        "schema": VISIBLE_ACCEPTANCE_SCHEMA,
        "status": "pending",
        "reviewer": None,
        "completed_at": None,
        "font_substitutions": None,
        "unresolved_warnings": None,
        "soft_warnings": None,
        "advisory_warnings": None,
        "pages": pages,
        "instructions": [
            "Review each existing analysis/renders/P<NN>.png; do not rerender or rewrite SVG merely to fill this report.",
            "Set density_status, font_status, craft_status, and language_naturalness_status to passed only after visible inspection.",
            "For Chinese pages, language_naturalness_status requires natural, concrete Chinese: no translatable English metric prose and no stacked abstract consulting metaphors when direct fact-cause-conclusion wording is available.",
            "For structured-template projects set template_fidelity_status to passed only after checking the rendered page; otherwise use not-applicable.",
            "Set status to passed, identify the reviewer, add completed_at, and replace all global null fields with reviewed arrays only after all pages are complete.",
        ],
    }
    atomic_write_json(output, payload)
    return payload


def prepare_export_visible_acceptance(project: Path, output: Path) -> dict[str, Any]:
    """Prepare three page-bound actual-export review slots without judging them."""
    failures = export_render_surface_failures(project)
    if failures:
        raise ValueError(" | ".join(failures))
    pptx, pptx_sha, receipt_sha = current_export(project)
    pages = []
    for render in export_render_files(project):
        pages.append({
            "page": render.stem,
            "visual_fidelity_status": "pending",
            "geometry_status": "pending",
            "text_status": "pending",
            "render_path": str(render.relative_to(project)),
            "render_sha256": sha256(render),
        })
    payload: dict[str, Any] = {
        "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
        "status": "pending",
        "method": "actual-export-office-screenshot-review",
        "sample_policy": "first-lower-middle-last",
        "reviewer": None,
        "completed_at": None,
        "pptx_path": str(pptx.relative_to(project.resolve())),
        "pptx_sha256": pptx_sha,
        "export_receipt_sha256": receipt_sha,
        "render_fingerprint": export_render_fingerprint(project),
        "unresolved_hard_issues": None,
        "soft_warnings": None,
        "pages": pages,
        "instructions": [
            "Inspect the existing analysis/export-renders contact sheet and sampled PNGs from the actual exported PPTX.",
            "Set visual_fidelity_status, geometry_status, and text_status to passed only after visible inspection. Treat a conversion difference as Hard only when it is visibly material: it changes meaning, breaks readability or boundaries, removes/crops content, or defeats native editability. A minor visible format difference is Soft; invisible or render-equivalent SVG/DrawingML redundancy is Advisory and must not reopen a page.",
            "Set status to passed, identify the reviewer, add completed_at, and replace both issue arrays only after every sampled page passes.",
        ],
    }
    atomic_write_json(output, payload)
    return payload


def export_review_matches_surface(project: Path, review: dict[str, Any]) -> bool:
    try:
        pptx, pptx_sha, receipt_sha = current_export(project)
    except (OSError, json.JSONDecodeError, ValueError):
        return False
    return (
        review.get("schema") == EXPORT_VISIBLE_ACCEPTANCE_SCHEMA
        and review.get("pptx_path") == str(pptx.relative_to(project.resolve()))
        and review.get("pptx_sha256") == pptx_sha
        and review.get("export_receipt_sha256") == receipt_sha
        and review.get("render_fingerprint") == export_render_fingerprint(project)
    )


def validate_export_visible_acceptance(project: Path, path: Path) -> dict[str, Any]:
    failures = export_render_surface_failures(project)
    try:
        review = load_object(path)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        return {
            "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
            "status": "failed",
            "failures": [str(exc)],
        }
    if not export_review_matches_surface(project, review):
        failures.append("export visible acceptance is stale for the current review surface")
    if review.get("method") != "actual-export-office-screenshot-review":
        failures.append("export visible acceptance method is invalid")
    if review.get("sample_policy") != "first-lower-middle-last":
        failures.append("export visible acceptance sample policy is invalid")
    if review.get("status") != "passed":
        failures.append("export visible acceptance status is not passed")
    if not str(review.get("reviewer") or "").strip():
        failures.append("export visible acceptance has no reviewer")
    if not str(review.get("completed_at") or "").strip():
        failures.append("export visible acceptance has no completion timestamp")
    hard_issues = review.get("unresolved_hard_issues")
    if not isinstance(hard_issues, list) or hard_issues:
        failures.append("export visible acceptance contains unresolved Hard issues")
    if not isinstance(review.get("soft_warnings"), list):
        failures.append("export visible acceptance soft_warnings must be a reviewed array")
    pages = review.get("pages")
    expected = expected_export_sample_pages(project)
    if not isinstance(pages, list) or [item.get("page") for item in pages if isinstance(item, dict)] != expected:
        failures.append("export visible acceptance page roster is invalid")
    else:
        render_dir = project / "analysis" / "export-renders"
        for item in pages:
            assert isinstance(item, dict)
            page = str(item.get("page"))
            for field in (
                "visual_fidelity_status",
                "geometry_status",
                "text_status",
            ):
                if item.get(field) != "passed":
                    failures.append(f"export visible acceptance {page} {field} did not pass")
            render = render_dir / f"{page}.png"
            if (
                item.get("render_path") != str(render.relative_to(project))
                or not render.is_file()
                or item.get("render_sha256") != sha256(render)
            ):
                failures.append(f"export visible acceptance is stale for {page}.png")
    return {
        "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
        "status": "passed" if not failures else "failed",
        "review": str(path.resolve()),
        "sample_pages": expected,
        "validated_at": datetime.now(timezone.utc).isoformat(),
        "failures": failures,
    }


def ensure_export_visible_acceptance(project: Path, path: Path) -> dict[str, Any]:
    """Prepare a pending review when absent/stale; otherwise validate it."""
    try:
        review = load_object(path)
    except (OSError, json.JSONDecodeError, ValueError):
        review = None
    if not isinstance(review, dict) or not export_review_matches_surface(project, review):
        prepared = prepare_export_visible_acceptance(project, path)
        return {
            "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
            "status": "pending",
            "review": str(path.resolve()),
            "sample_pages": [item["page"] for item in prepared["pages"]],
            "failures": [],
        }
    if review.get("status") == "pending":
        return {
            "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
            "status": "pending",
            "review": str(path.resolve()),
            "sample_pages": [item.get("page") for item in review.get("pages", [])],
            "failures": [],
        }
    return validate_export_visible_acceptance(project, path)


def validate_review(project: Path, path: Path) -> dict[str, Any]:
    failures: list[str] = []
    try:
        review = load_object(path)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        return {"schema": SCHEMA, "status": "failed", "failures": [str(exc)]}
    diversity_path = project / "analysis" / "layout_diversity_report.json"
    if review.get("schema") != SCHEMA:
        failures.append("unexpected visual diversity review schema")
    failures.extend(render_surface_failures(project))
    if review.get("method") != "multimodal-rendered-png-review":
        failures.append("review method must be multimodal-rendered-png-review")
    if review.get("status") != "passed":
        failures.append("visual diversity review status is not passed")
    if not str(review.get("reviewer") or "").strip():
        failures.append("visual diversity review has no reviewer")
    if not str(review.get("completed_at") or "").strip():
        failures.append("visual diversity review has no completion timestamp")
    if not diversity_path.is_file():
        failures.append("actual layout diversity report is missing")
    elif review.get("layout_diversity_report_sha256") != sha256(diversity_path):
        failures.append("visual diversity review is stale for layout_diversity_report.json")
    if review.get("render_fingerprint") != render_fingerprint(project):
        failures.append("visual diversity review is stale for rendered PNGs")
    checks = review.get("checks")
    if not isinstance(checks, dict):
        failures.append("visual diversity review checks must be an object")
    else:
        for name in REQUIRED_CHECKS:
            if checks.get(name) != "passed":
                failures.append(f"visual diversity check did not pass: {name}")
    findings = review.get("findings")
    if not isinstance(findings, list):
        failures.append("visual diversity findings must be an array")
    else:
        for index, finding in enumerate(findings, start=1):
            if not isinstance(finding, dict):
                failures.append(f"visual diversity finding {index} is unresolved")
                continue
            missing = [field for field in FINDING_REQUIRED_FIELDS if field not in finding]
            if missing:
                failures.append(
                    f"visual diversity finding {index} is missing fields: {', '.join(missing)}"
                )
            pages = finding.get("pages")
            if not isinstance(pages, list) or not pages or not all(
                isinstance(page, str) and len(page) == 3 and page.startswith("P")
                and page[1:].isdigit()
                for page in pages
            ):
                failures.append(f"visual diversity finding {index} pages are invalid")
            for field in ("finding_id", "description", "resolution"):
                if not str(finding.get(field) or "").strip():
                    failures.append(f"visual diversity finding {index} has no {field}")
            if finding.get("status") not in FINDING_STATUS_VALUES:
                failures.append(f"visual diversity finding {index} is unresolved")
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "review": str(path.resolve()),
        "render_count": len(render_files(project)),
        "validated_at": datetime.now(timezone.utc).isoformat(),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Prepare or validate a multimodal review of existing rendered slide PNGs."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("--prepare", action="store_true")
    parser.add_argument(
        "--export-review",
        action="store_true",
        help="Prepare or validate the sampled actual-export Office screenshot review.",
    )
    parser.add_argument(
        "--ensure",
        action="store_true",
        help="In export-review mode, prepare when absent/stale or validate when filled.",
    )
    parser.add_argument("--review", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    review_path = (
        args.review.resolve()
        if args.review
        else project / "analysis" / (
            "export_visible_acceptance_report.json"
            if args.export_review
            else "visual_diversity_review.json"
        )
    )
    if args.export_review:
        if args.ensure:
            try:
                result = ensure_export_visible_acceptance(project, review_path)
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                result = {
                    "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
                    "status": "failed",
                    "failures": [str(exc)],
                }
        elif args.prepare:
            try:
                result = prepare_export_visible_acceptance(project, review_path)
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                result = {
                    "schema": EXPORT_VISIBLE_ACCEPTANCE_SCHEMA,
                    "status": "failed",
                    "failures": [str(exc)],
                }
        else:
            result = validate_export_visible_acceptance(project, review_path)
        output_path = (
            args.output.resolve()
            if args.output
            else project / "analysis" / "export_visible_acceptance_gate_report.json"
        )
        atomic_write_json(output_path, result)
        print(
            json.dumps(result, ensure_ascii=False, indent=2)
            if args.json
            else f"Catalyst export visible acceptance gate: {result['status']}"
        )
        if not args.json:
            for failure in result.get("failures", []):
                print(f"ERROR: {failure}")
        return 0 if result["status"] in {"pending", "passed"} else 1
    if args.prepare:
        try:
            result = prepare_review(project, review_path)
            visible_path = project / "analysis" / "visible_acceptance_report.json"
            visible = prepare_visible_acceptance(project, visible_path)
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            print(f"BLOCKED: {exc}")
            return 1
        prepared = {
            "visual_diversity_review": result,
            "visible_acceptance_report": visible,
        }
        print(
            json.dumps(prepared, ensure_ascii=False, indent=2)
            if args.json
            else f"Prepared: {review_path} and {visible_path}"
        )
        return 0
    result = validate_review(project, review_path)
    output_path = (
        args.output.resolve()
        if args.output
        else project / "analysis" / "visual_diversity_review_gate_report.json"
    )
    atomic_write_json(output_path, result)
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else f"Catalyst visual diversity review gate: {result['status']}")
    if not args.json:
        for failure in result["failures"]:
            print(f"ERROR: {failure}")
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
