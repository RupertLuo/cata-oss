#!/usr/bin/env python3
"""Build a deterministic plan for adapting existing editable slides to a target template.

Boundary: standalone Skill planning tool. It validates an Agent-authored mapping
and fingerprints source/target SVGs; it does not choose layouts, author business
content, write formal slide output, or touch Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from typing import Any
import xml.etree.ElementTree as ET


SPEC_SCHEMA = "catalyst.template-adaptation-spec.v1"
PLAN_SCHEMA = "catalyst.template-adaptation-plan.v1"
PAGE_RE = re.compile(r"^P(?:0[1-9]|[1-9]\d*)$")
ROLE_COMPATIBILITY = {
    "cover": {"cover", "title"},
    "agenda": {"agenda", "content"},
    "section-divider": {"section-divider", "section", "title"},
    "section": {"section-divider", "section", "title"},
    "content": {"content", "comparison", "diagram", "data"},
    "comparison": {"content", "comparison", "data"},
    "diagram": {"content", "diagram", "data"},
    "data": {"content", "comparison", "diagram", "data"},
    "closing": {"closing", "ending", "title"},
    "appendix-divider": {"section-divider", "section", "title"},
}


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


def project_path(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} must be a non-empty project-relative path")
    raw = Path(value)
    if raw.is_absolute():
        raise ValueError(f"{label} must be project-relative: {value}")
    resolved = (project / raw).resolve()
    try:
        resolved.relative_to(project)
    except ValueError as exc:
        raise ValueError(f"{label} escapes project: {value}") from exc
    return resolved


def svg_root(path: Path) -> ET.Element:
    try:
        return ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        raise ValueError(f"invalid SVG {path}: {exc}") from exc


def ids(root: ET.Element) -> set[str]:
    return {
        value
        for elem in root.iter()
        if isinstance((value := elem.get("id")), str) and value
    }


def placeholders(root: ET.Element) -> set[str]:
    return {
        value
        for elem in root.iter()
        if isinstance((value := elem.get("data-pptx-placeholder")), str) and value
    }


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    spec_path = project / "analysis" / "template_adaptation_spec.json"
    try:
        spec = load_object(spec_path)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
        return {
            "schema": PLAN_SCHEMA,
            "status": "failed",
            "project": str(project),
            "pages": [],
            "source_fingerprints": {},
            "failures": [f"invalid template adaptation spec: {exc}"],
        }
    if spec.get("schema") != SPEC_SCHEMA:
        failures.append("template adaptation spec schema is invalid")
    for key in ("source_workspace", "target_workspace"):
        try:
            workspace = project_path(project, spec.get(key), key)
            if not workspace.is_dir():
                failures.append(f"{key} is not a directory: {workspace}")
        except ValueError as exc:
            failures.append(str(exc))

    inheritance_plan_path = project / "analysis" / "template_inheritance_plan.json"
    inheritance_pages: dict[str, dict[str, Any]] = {}
    if inheritance_plan_path.is_file():
        try:
            inheritance_plan = load_object(inheritance_plan_path)
            inheritance_pages = {
                str(item.get("page")): item
                for item in inheritance_plan.get("pages", [])
                if isinstance(item, dict) and item.get("page")
            }
        except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as exc:
            failures.append(f"invalid template inheritance plan: {exc}")
    else:
        failures.append("template adaptation requires template_inheritance_plan.json")

    raw_pages = spec.get("pages")
    if not isinstance(raw_pages, list) or not raw_pages:
        raw_pages = []
        failures.append("template adaptation spec pages must be a non-empty array")
    pages: list[dict[str, Any]] = []
    seen: set[str] = set()
    source_fingerprints: dict[str, str] = {"spec": sha256(spec_path)}
    if inheritance_plan_path.is_file():
        source_fingerprints["template_inheritance_plan"] = sha256(inheritance_plan_path)

    for raw in raw_pages:
        if not isinstance(raw, dict):
            failures.append("template adaptation page entries must be objects")
            continue
        page = str(raw.get("page") or "")
        match = PAGE_RE.fullmatch(page)
        if match is None or page in seen:
            failures.append(f"invalid or duplicate adaptation page: {page!r}")
            continue
        seen.add(page)
        role = str(raw.get("role") or "")
        layout_role = str(raw.get("layout_role") or "")
        if role not in ROLE_COMPATIBILITY:
            failures.append(f"{page}: unsupported page role {role!r}")
        elif layout_role not in ROLE_COMPATIBILITY[role]:
            failures.append(
                f"{page}: role {role!r} is incompatible with layout_role {layout_role!r}"
            )
        try:
            source_svg = project_path(project, raw.get("source_svg"), f"{page}.source_svg")
            target_svg = project_path(
                project, raw.get("target_layout_svg"), f"{page}.target_layout_svg"
            )
        except ValueError as exc:
            failures.append(str(exc))
            continue
        if not source_svg.is_file() or not target_svg.is_file():
            failures.append(f"{page}: source or target SVG is missing")
            continue
        try:
            source_root = svg_root(source_svg)
            target_root = svg_root(target_svg)
        except ValueError as exc:
            failures.append(str(exc))
            continue
        source_ids = ids(source_root)
        target_ids = ids(target_root)
        brand_ids = raw.get("source_brand_ids")
        content_ids = raw.get("content_ids")
        if not isinstance(brand_ids, list) or not all(isinstance(v, str) and v for v in brand_ids):
            failures.append(f"{page}: source_brand_ids must be a string array")
            brand_ids = []
        if not isinstance(content_ids, list) or not content_ids or not all(
            isinstance(v, str) and v for v in content_ids
        ):
            failures.append(f"{page}: content_ids must be a non-empty string array")
            content_ids = []
        overlap = set(brand_ids) & set(content_ids)
        if overlap:
            failures.append(f"{page}: brand/content ids overlap: {sorted(overlap)}")
        missing_source_ids = (set(brand_ids) | set(content_ids)) - source_ids
        if missing_source_ids:
            failures.append(f"{page}: missing source ids: {sorted(missing_source_ids)}")
        collisions = set(content_ids) & target_ids
        if collisions:
            failures.append(f"{page}: content ids collide with target Layout ids: {sorted(collisions)}")

        layout_key = str(raw.get("layout_key") or "")
        master_key = str(raw.get("master_key") or "")
        if target_root.get("data-pptx-layout") != layout_key:
            failures.append(f"{page}: target SVG layout identity does not match {layout_key}")
        if master_key and target_root.get("data-pptx-master") != master_key:
            failures.append(f"{page}: target SVG master identity does not match {master_key}")
        inherited = inheritance_pages.get(page)
        if inherited is None:
            failures.append(f"{page}: missing page in template inheritance plan")
        else:
            if inherited.get("layout_key") != layout_key:
                failures.append(f"{page}: layout differs from template inheritance plan")
            if master_key and inherited.get("master_key") != master_key:
                failures.append(f"{page}: master differs from template inheritance plan")

        bindings = raw.get("placeholder_bindings", [])
        if not isinstance(bindings, list):
            failures.append(f"{page}: placeholder_bindings must be an array")
            bindings = []
        available_placeholders = placeholders(target_root)
        normalized_bindings: list[dict[str, Any]] = []
        for binding in bindings:
            if not isinstance(binding, dict):
                failures.append(f"{page}: placeholder binding must be an object")
                continue
            placeholder = str(binding.get("placeholder") or "")
            source_id = binding.get("source_id")
            value = binding.get("value")
            text_index = binding.get("text_index")
            if placeholder not in available_placeholders:
                failures.append(f"{page}: unknown target placeholder {placeholder!r}")
            if source_id is None and not isinstance(value, str):
                failures.append(f"{page}: binding needs source_id or string value")
            if source_id is not None and source_id not in source_ids:
                failures.append(f"{page}: binding source id is missing: {source_id}")
            if text_index is not None and (
                isinstance(text_index, bool) or not isinstance(text_index, int) or text_index < 0
            ):
                failures.append(f"{page}: binding text_index must be a non-negative integer")
            elif isinstance(source_id, str) and isinstance(text_index, int):
                source_element = next(
                    (elem for elem in source_root.iter() if elem.get("id") == source_id),
                    None,
                )
                source_texts = [
                    elem for elem in source_element.iter()
                    if elem.tag.rsplit("}", 1)[-1] == "text"
                ] if source_element is not None else []
                if text_index >= len(source_texts):
                    failures.append(
                        f"{page}: binding text_index is out of range for {source_id}"
                    )
            normalized_bindings.append({
                "placeholder": placeholder,
                "source_id": source_id,
                "value": value,
                "text_index": text_index,
            })

        extracts = raw.get("text_extracts", [])
        if not isinstance(extracts, list):
            failures.append(f"{page}: text_extracts must be an array")
            extracts = []
        normalized_extracts: list[dict[str, Any]] = []
        extract_output_ids: set[str] = set()
        for extract in extracts:
            if not isinstance(extract, dict):
                failures.append(f"{page}: text extract must be an object")
                continue
            source_id = str(extract.get("source_id") or "")
            output_id = str(extract.get("output_id") or "")
            text_indices = extract.get("text_indices")
            overrides = extract.get("attribute_overrides", {})
            source_element = next(
                (elem for elem in source_root.iter() if elem.get("id") == source_id),
                None,
            )
            source_texts = [
                elem for elem in source_element.iter()
                if elem.tag.rsplit("}", 1)[-1] == "text"
            ] if source_element is not None else []
            if not source_id or source_element is None:
                failures.append(f"{page}: text extract source id is missing: {source_id}")
            if (
                not output_id
                or output_id in target_ids
                or output_id in content_ids
                or output_id in extract_output_ids
            ):
                failures.append(f"{page}: text extract output id is invalid or colliding: {output_id}")
            elif output_id:
                extract_output_ids.add(output_id)
            if not isinstance(text_indices, list) or not text_indices or not all(
                isinstance(index, int) and not isinstance(index, bool) and index >= 0
                for index in text_indices
            ):
                failures.append(f"{page}: text extract indices must be non-negative integers")
                text_indices = []
            elif any(index >= len(source_texts) for index in text_indices):
                failures.append(f"{page}: text extract index is out of range for {source_id}")
            if not isinstance(overrides, dict) or not all(
                isinstance(key, str) and isinstance(value, str)
                for key, value in overrides.items()
            ):
                failures.append(f"{page}: text extract attribute_overrides must be strings")
                overrides = {}
            normalized_extracts.append({
                "source_id": source_id,
                "output_id": output_id,
                "text_indices": list(text_indices),
                "attribute_overrides": dict(overrides),
            })

        fragments = raw.get("additional_fragments", [])
        if not isinstance(fragments, list):
            failures.append(f"{page}: additional_fragments must be an array")
            fragments = []
        normalized_fragments: list[dict[str, Any]] = []
        for number, fragment in enumerate(fragments, start=1):
            if not isinstance(fragment, dict):
                failures.append(f"{page}: additional fragment must be an object")
                continue
            try:
                fragment_svg = project_path(
                    project, fragment.get("source_svg"), f"{page}.fragment[{number}]"
                )
            except ValueError as exc:
                failures.append(str(exc))
                continue
            fragment_ids = fragment.get("ids")
            if not fragment_svg.is_file() or not isinstance(fragment_ids, list) or not fragment_ids:
                failures.append(f"{page}: fragment source/ids are invalid")
                continue
            try:
                fragment_root = svg_root(fragment_svg)
                missing = set(fragment_ids) - ids(fragment_root)
            except ValueError as exc:
                failures.append(str(exc))
                continue
            if missing:
                failures.append(f"{page}: fragment ids are missing: {sorted(missing)}")
            fragment_collisions = set(fragment_ids) & target_ids
            if fragment_collisions:
                failures.append(
                    f"{page}: fragment ids collide with target Layout ids: "
                    f"{sorted(fragment_collisions)}"
                )
            normalized_fragments.append({
                "source_svg": str(fragment_svg.relative_to(project)),
                "ids": list(fragment_ids),
                "sha256": sha256(fragment_svg),
            })
            source_fingerprints[str(fragment_svg.relative_to(project))] = sha256(fragment_svg)

        recompose_required = raw.get("recompose_required") is True
        recompose_reason = str(raw.get("recompose_reason") or "").strip()
        if recompose_required and not recompose_reason:
            failures.append(f"{page}: recompose_required needs a reason")
        protected_hashes: list[str] = []
        if isinstance(inherited, dict):
            contract = inherited.get("protected_contract")
            if isinstance(contract, dict):
                for key in ("layout_assets", "master_assets"):
                    for asset in contract.get(key, []):
                        if isinstance(asset, dict) and isinstance(asset.get("sha256"), str):
                            protected_hashes.append(asset["sha256"])
        pages.append({
            "page": page,
            "role": role,
            "layout_role": layout_role,
            "source_svg": str(source_svg.relative_to(project)),
            "target_layout_svg": str(target_svg.relative_to(project)),
            "source_svg_sha256": sha256(source_svg),
            "target_layout_svg_sha256": sha256(target_svg),
            "master_key": master_key or target_root.get("data-pptx-master"),
            "layout_key": layout_key,
            "source_brand_ids": list(brand_ids),
            "content_ids": list(content_ids),
            "placeholder_bindings": normalized_bindings,
            "text_extracts": normalized_extracts,
            "additional_fragments": normalized_fragments,
            "copy_layout_metadata": raw.get("copy_layout_metadata") is True,
            "recompose_required": recompose_required,
            "recompose_reason": recompose_reason or None,
            "protected_brand_asset_hashes": sorted(set(protected_hashes)),
        })
        source_fingerprints[str(source_svg.relative_to(project))] = sha256(source_svg)
        source_fingerprints[str(target_svg.relative_to(project))] = sha256(target_svg)

    pages.sort(key=lambda item: int(item["page"][1:]))
    return {
        "schema": PLAN_SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "source_workspace": spec.get("source_workspace"),
        "target_workspace": spec.get("target_workspace"),
        "pages": pages,
        "source_fingerprints": dict(sorted(source_fingerprints.items())),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Build a template adaptation plan.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "template_adaptation_plan.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst template adaptation plan: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
