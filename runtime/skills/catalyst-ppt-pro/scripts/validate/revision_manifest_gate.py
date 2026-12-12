#!/usr/bin/env python3
"""Validate the concise execution contract for revising an existing PPTX.

Boundary: deterministic standalone Skill validation. It checks a user-scoped
revision manifest but does not choose pages, evidence, or editing strategy.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile


SCHEMA = "catalyst.ppt-revision-manifest.v1"
REPORT_SCHEMA = "catalyst.ppt-revision-manifest-report.v1"
SHA256 = re.compile(r"^[0-9a-f]{64}$")
SLIDE_PART = re.compile(r"ppt/slides/slide[1-9][0-9]*\.xml")
ROUTES = {"template-fill", "clone-and-fill", "affected-page-regeneration"}
ALLOWED_SURFACES = {"text"}
MUTATION_KINDS = {
    "content_edit",
    "layout_edit",
    "media_edit",
    "native_edit",
    "redesign",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def slide_list(value: object, field: str, failures: list[str]) -> list[int]:
    if not isinstance(value, list) or any(not isinstance(item, int) or item < 1 for item in value):
        failures.append(f"{field} must be an array of positive slide numbers")
        return []
    if len(value) != len(set(value)):
        failures.append(f"{field} contains duplicates")
    return list(value)


def project_source(project: Path, source: Path) -> Path:
    resolved = source.resolve() if source.is_absolute() else (project / source).resolve()
    try:
        resolved.relative_to(project)
    except ValueError as exc:
        raise ValueError("revision source must remain inside the task project") from exc
    if not resolved.is_file():
        raise ValueError(f"revision source is missing: {resolved}")
    return resolved


def pptx_slide_count(source: Path) -> int:
    try:
        with zipfile.ZipFile(source) as archive:
            count = sum(bool(SLIDE_PART.fullmatch(name)) for name in archive.namelist())
    except zipfile.BadZipFile as exc:
        raise ValueError(f"revision source is not a valid PPTX package: {source}") from exc
    if count < 1:
        raise ValueError("revision source contains no slide parts")
    return count


def write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def scaffold(
    project: Path,
    source: Path,
    *,
    target_slides: list[int] | None = None,
    route: str | None = None,
) -> dict[str, object]:
    """Create the mechanical portion of a revision manifest without judgments."""
    project = project.resolve()
    path = project / "analysis" / "revision_manifest.json"
    if path.exists():
        raise RuntimeError(f"revision manifest already exists: {path}")
    source_path = project_source(project, source)
    page_count = pptx_slide_count(source_path)
    targets = target_slides or []
    if len(targets) != len(set(targets)):
        raise ValueError("target_slides contains duplicates")
    if any(not isinstance(number, int) or number < 1 or number > page_count for number in targets):
        raise ValueError("target_slides contains a slide beyond the source deck")
    if route is not None and route not in ROUTES:
        raise ValueError(f"invalid revision route: {route}")
    immutable = [
        number for number in range(1, page_count + 1) if number not in set(targets)
    ]
    payload = {
        "schema": SCHEMA,
        "source": source_path.relative_to(project).as_posix(),
        "source_sha256": sha256(source_path),
        "source_page_count": page_count,
        "target_slides": targets,
        "neighbor_slides": [],
        "dependent_slides": [],
        "immutable_slides": immutable,
        "allowed_surfaces": [],
        "source_edits": [],
        "insertions": [],
        "visual_references": [],
        "visual_context_sources": [],
        "route": route,
        "changes": [
            {
                "location": f"P{number:02d}",
                "page_purpose": "",
                "requested_change": "",
                "evidence": "",
                "acceptance": "",
            }
            for number in targets
        ],
        "acceptance_checks": [
            "最终 PPTX 可打开且保持可编辑",
            "未修改页通过确定性一致性检查",
        ],
    }
    write_json(path, payload)
    return {
        "status": "scaffolded",
        "manifest": str(path),
        "source_page_count": page_count,
        "target_slide_count": len(targets),
    }


def validate(project: Path) -> dict[str, object]:
    project = project.resolve()
    path = project / "analysis" / "revision_manifest.json"
    failures: list[str] = []
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        payload = {}
        failures.append(f"revision manifest is missing or invalid: {exc}")
    if not isinstance(payload, dict) or payload.get("schema") != SCHEMA:
        failures.append("revision manifest schema is invalid")
        payload = payload if isinstance(payload, dict) else {}
    source = payload.get("source")
    source_path = (project / source).resolve() if isinstance(source, str) else None
    if source_path is None or not source_path.is_file():
        failures.append("revision source is missing or unsafe")
    else:
        try:
            source_path.relative_to(project)
        except ValueError:
            failures.append("revision source escapes the project")
    source_hash = payload.get("source_sha256")
    if not isinstance(source_hash, str) or not SHA256.fullmatch(source_hash):
        failures.append("source_sha256 is invalid")
    elif source_path is not None and source_path.is_file() and source_hash != sha256(source_path):
        failures.append("source_sha256 is stale")
    page_count = payload.get("source_page_count")
    if not isinstance(page_count, int) or page_count < 1:
        failures.append("source_page_count must be positive")
        page_count = 0
    targets = slide_list(payload.get("target_slides"), "target_slides", failures)
    neighbors = slide_list(payload.get("neighbor_slides"), "neighbor_slides", failures)
    dependents = slide_list(payload.get("dependent_slides"), "dependent_slides", failures)
    immutable = slide_list(payload.get("immutable_slides"), "immutable_slides", failures)
    for field, values in (
        ("target_slides", targets),
        ("neighbor_slides", neighbors),
        ("dependent_slides", dependents),
        ("immutable_slides", immutable),
    ):
        if page_count and any(value > page_count for value in values):
            failures.append(f"{field} contains a slide beyond source_page_count")
    if set(targets) & set(immutable):
        failures.append("target_slides and immutable_slides overlap")
    if page_count and set(targets) | set(immutable) != set(range(1, page_count + 1)):
        failures.append(
            "target_slides and immutable_slides must cover every source slide"
        )
    semantic_intent_version = payload.get("semantic_intent_version")
    if semantic_intent_version is not None and semantic_intent_version != 1:
        failures.append("semantic_intent_version is invalid")
    if semantic_intent_version == 1:
        source_edits = payload.get("source_edits")
        if not isinstance(source_edits, list):
            failures.append("source_edits must be an array")
            source_edits = []
        seen_source_edits: set[int] = set()
        for index, edit in enumerate(source_edits):
            if not isinstance(edit, dict):
                failures.append(f"source_edits[{index}] must be an object")
                continue
            source_slide = edit.get("source_slide")
            if (
                not isinstance(source_slide, int)
                or source_slide < 1
                or (page_count and source_slide > page_count)
            ):
                failures.append(f"source_edits[{index}].source_slide is invalid")
            elif source_slide in seen_source_edits:
                failures.append(f"source_edits[{index}].source_slide is duplicated")
            else:
                seen_source_edits.add(source_slide)
            if edit.get("mutation_kind") not in MUTATION_KINDS:
                failures.append(f"source_edits[{index}].mutation_kind is invalid")
            for field in ("page_purpose", "requested_change", "evidence", "acceptance"):
                if not isinstance(edit.get(field), str) or not str(edit[field]).strip():
                    failures.append(f"source_edits[{index}].{field} is required")
        if seen_source_edits != set(targets):
            failures.append("target_slides must be derived exactly from source_edits")
    allowed_surfaces = payload.get("allowed_surfaces", [])
    if not isinstance(allowed_surfaces, list):
        failures.append("allowed_surfaces must be an array")
        allowed_surfaces = []
    seen_surfaces: set[tuple[object, ...]] = set()
    for index, surface in enumerate(allowed_surfaces):
        if not isinstance(surface, dict):
            failures.append(f"allowed_surfaces[{index}] must be an object")
            continue
        source_slide = surface.get("source_slide")
        if (
            not isinstance(source_slide, int)
            or source_slide < 1
            or (page_count and source_slide > page_count)
        ):
            failures.append(f"allowed_surfaces[{index}].source_slide is invalid")
        elif source_slide not in immutable:
            failures.append(
                f"allowed_surfaces[{index}].source_slide must remain immutable"
            )
        if surface.get("surface") not in ALLOWED_SURFACES:
            failures.append(f"allowed_surfaces[{index}].surface is unsupported")
        shape_id = surface.get("shape_id")
        shape_name = surface.get("shape_name")
        if not (
            isinstance(shape_id, str) and shape_id.strip()
            or isinstance(shape_name, str) and shape_name.strip()
        ):
            failures.append(
                f"allowed_surfaces[{index}] requires shape_id or shape_name"
            )
        if not isinstance(surface.get("reason"), str) or not surface["reason"].strip():
            failures.append(f"allowed_surfaces[{index}].reason is required")
        identity = (source_slide, surface.get("surface"), shape_id, shape_name)
        if identity in seen_surfaces:
            failures.append(f"allowed_surfaces[{index}] duplicates an earlier surface")
        seen_surfaces.add(identity)
    changes = payload.get("changes")
    if not isinstance(changes, list) or not changes:
        failures.append("changes must contain at least one scoped change")
    else:
        for index, change in enumerate(changes):
            if not isinstance(change, dict):
                failures.append(f"changes[{index}] must be an object")
                continue
            for field in ("location", "page_purpose", "requested_change", "evidence", "acceptance"):
                if not isinstance(change.get(field), str) or not str(change[field]).strip():
                    failures.append(f"changes[{index}].{field} is required")
    insertions = payload.get("insertions")
    if not isinstance(insertions, list):
        failures.append("insertions must be an array")
        insertions = []
    seen_insertions: set[int] = set()
    final_page_count = page_count + len(insertions)
    for index, insertion in enumerate(insertions):
        if not isinstance(insertion, dict):
            failures.append(f"insertions[{index}] must be an object")
            continue
        output_slide = insertion.get("output_slide")
        clone_source = insertion.get("clone_source_slide")
        after_source = insertion.get("after_source_slide")
        if (
            not isinstance(output_slide, int)
            or output_slide < 1
            or (final_page_count and output_slide > final_page_count)
        ):
            failures.append(f"insertions[{index}].output_slide is invalid")
        elif output_slide in seen_insertions:
            failures.append(f"insertions[{index}].output_slide is duplicated")
        else:
            seen_insertions.add(output_slide)
        if (
            not isinstance(clone_source, int)
            or clone_source < 1
            or (page_count and clone_source > page_count)
        ):
            failures.append(f"insertions[{index}].clone_source_slide is invalid")
        if after_source is not None and (
            not isinstance(after_source, int)
            or after_source < 0
            or (page_count and after_source > page_count)
        ):
            failures.append(f"insertions[{index}].after_source_slide is invalid")
        if semantic_intent_version == 1:
            placement = insertion.get("placement")
            if placement not in {"append_end", "after_source_slide"}:
                failures.append(f"insertions[{index}].placement is invalid")
            elif placement == "append_end":
                if after_source != page_count:
                    failures.append(
                        f"insertions[{index}] append_end must bind the source deck end"
                    )
                expected_output = page_count + index + 1
                if output_slide != expected_output:
                    failures.append(
                        f"insertions[{index}] append_end output_slide must be {expected_output}"
                    )
            for field in ("page_purpose", "requested_change", "evidence", "acceptance"):
                if not isinstance(insertion.get(field), str) or not str(insertion[field]).strip():
                    failures.append(f"insertions[{index}].{field} is required")
            change_id = insertion.get("change_id")
            if not isinstance(change_id, str) or not change_id.strip():
                failures.append(f"insertions[{index}].change_id is required")
    if semantic_intent_version == 1:
        visual_references = payload.get("visual_references")
        if not isinstance(visual_references, list):
            failures.append("visual_references must be an array")
            visual_references = []
        for index, reference in enumerate(visual_references):
            if not isinstance(reference, dict):
                failures.append(f"visual_references[{index}] must be an object")
                continue
            if not isinstance(reference.get("purpose"), str) or not reference["purpose"].strip():
                failures.append(f"visual_references[{index}].purpose is required")
            if "source_slide" in reference:
                source_slide = reference.get("source_slide")
                if (
                    not isinstance(source_slide, int)
                    or source_slide < 1
                    or (page_count and source_slide > page_count)
                ):
                    failures.append(f"visual_references[{index}].source_slide is invalid")
                elif source_slide in targets:
                    failures.append(
                        f"visual_references[{index}].source_slide cannot be a mutation target"
                    )
    visual_sources = payload.get("visual_context_sources", [])
    if not isinstance(visual_sources, list):
        failures.append("visual_context_sources must be an array")
        visual_sources = []
    seen_visuals: set[tuple[str, tuple[int, ...]]] = set()
    for index, item in enumerate(visual_sources):
        if not isinstance(item, dict):
            failures.append(f"visual_context_sources[{index}] must be an object")
            continue
        raw_pptx = item.get("pptx")
        try:
            reference = project_source(project, Path(str(raw_pptx)))
            reference_count = pptx_slide_count(reference)
        except (ValueError, OSError) as exc:
            failures.append(f"visual_context_sources[{index}].pptx is invalid: {exc}")
            reference_count = 0
        pages = slide_list(
            item.get("pages"),
            f"visual_context_sources[{index}].pages",
            failures,
        )
        if not pages:
            failures.append(f"visual_context_sources[{index}].pages must not be empty")
        if reference_count and any(page > reference_count for page in pages):
            failures.append(
                f"visual_context_sources[{index}].pages exceeds its PPTX page count"
            )
        if not isinstance(item.get("purpose"), str) or not item["purpose"].strip():
            failures.append(f"visual_context_sources[{index}].purpose is required")
        identity = (str(raw_pptx), tuple(pages))
        if identity in seen_visuals:
            failures.append(f"visual_context_sources[{index}] duplicates an earlier source")
        seen_visuals.add(identity)
    route = payload.get("route")
    if route not in ROUTES:
        failures.append("route is invalid")
    checks = payload.get("acceptance_checks")
    if not isinstance(checks, list) or not checks or any(not isinstance(item, str) or not item.strip() for item in checks):
        failures.append("acceptance_checks must be a non-empty string array")
    return {
        "schema": REPORT_SCHEMA,
        "status": "passed" if not failures else "failed",
        "manifest": str(path),
        "target_slide_count": len(targets),
        "immutable_slide_count": len(immutable),
        "allowed_surface_count": len(allowed_surfaces),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate a concise PPT revision manifest.")
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--scaffold-source",
        type=Path,
        help="Create a mechanical manifest skeleton for this project-local PPTX.",
    )
    parser.add_argument("--target-slide", action="append", type=int, default=[])
    parser.add_argument("--route", choices=sorted(ROUTES))
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    if args.scaffold_source is not None:
        try:
            result = scaffold(
                project,
                args.scaffold_source,
                target_slides=args.target_slide,
                route=args.route,
            )
        except (OSError, ValueError, RuntimeError) as exc:
            result = {"status": "failed", "error": str(exc)}
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"Catalyst PPT revision manifest scaffold: {result['status']}")
            if result.get("error"):
                print(f"ERROR: {result['error']}")
        return 0 if result["status"] == "scaffolded" else 1
    report = validate(project)
    output = (args.output or project / "analysis" / "revision_manifest_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT revision manifest gate: {report['status']}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
