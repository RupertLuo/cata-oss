#!/usr/bin/env python3
"""Build the native template-inheritance plan for a presentation project.

Boundary: deterministic standalone Skill planning tool. It resolves a user's
PPTX template graph and Strategist page mappings into machine-readable
Master/Layout assignments; it does not author slides, infer business content,
or mutate Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from typing import Any
from xml.etree import ElementTree as ET


SCHEMA = "catalyst.template-inheritance-plan.v1"
STRUCTURED_POLICIES = {"strict", "brand-recompose"}
REGISTRY_RECEIPT_SCHEMA = "catalyst.ppt-template-checkout-receipt.v1"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {path}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object: {path}")
        return None
    return value


def project_relative(project: Path, path: Path) -> str:
    try:
        return path.resolve().relative_to(project.resolve()).as_posix()
    except ValueError:
        return str(path.resolve())


def resolve_declared_path(
    base: Path,
    declared: object,
    default: Path,
) -> Path:
    if isinstance(declared, str) and declared.strip():
        candidate = Path(declared)
        return candidate.resolve() if candidate.is_absolute() else (base / candidate).resolve()
    return default.resolve()


def normalize_page(value: object) -> str | None:
    if isinstance(value, int) and value > 0:
        return f"P{value:02d}"
    if isinstance(value, str):
        match = re.fullmatch(r"P?(\d+)", value.strip(), re.IGNORECASE)
        if match and int(match.group(1)) > 0:
            return f"P{int(match.group(1)):02d}"
    return None


def prototype_source_slide(
    mapping: dict[str, Any],
    prototype_catalog: dict[str, dict[str, Any]],
) -> int | None:
    value = mapping.get("source_slide")
    if isinstance(value, int) and value > 0:
        return value
    prototype = mapping.get("prototype_id", mapping.get("prototype"))
    if isinstance(prototype, str):
        record = prototype_catalog.get(prototype)
        source_slide = record.get("source_slide") if isinstance(record, dict) else None
        return source_slide if isinstance(source_slide, int) and source_slide > 0 else None
    return None


def prototype_record(
    mapping: dict[str, Any],
    prototype_catalog: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    identifier = mapping.get("prototype_id", mapping.get("prototype"))
    return prototype_catalog.get(identifier) if isinstance(identifier, str) else None


def materialized_prototype(
    source_slide: int,
    master_key: str,
    layout_key: str,
    execution_templates: list[dict[str, Any]],
) -> str | None:
    exact = [
        item
        for item in execution_templates
        if item.get("source_slide") == source_slide
        and item.get("master") == master_key
        and item.get("layout") == layout_key
        and item.get("page_type") != "layout-definition"
        and isinstance(item.get("prototype"), str)
    ]
    if len(exact) == 1:
        return Path(str(exact[0]["prototype"])).stem
    numeric_prefix = re.compile(rf"^0*{source_slide}[_-]")
    for item in execution_templates:
        prototype = item.get("prototype")
        if isinstance(prototype, str) and numeric_prefix.match(Path(prototype).stem):
            return Path(prototype).stem
    candidates = [
        item for item in execution_templates
        if item.get("master") == master_key and item.get("layout") == layout_key
    ]
    if len(candidates) == 1 and isinstance(candidates[0].get("prototype"), str):
        return Path(str(candidates[0]["prototype"])).stem
    return None


def materialized_layout_prototype(
    prototype_id: str,
    master_key: str,
    layout_key: str,
    execution_templates: list[dict[str, Any]],
) -> str | None:
    for item in execution_templates:
        prototype = item.get("prototype")
        if isinstance(prototype, str) and Path(prototype).stem == prototype_id:
            if item.get("master") == master_key and item.get("layout") == layout_key:
                return prototype_id
    candidates = [
        item
        for item in execution_templates
        if item.get("page_type") == "layout-definition"
        and item.get("master") == master_key
        and item.get("layout") == layout_key
        and isinstance(item.get("prototype"), str)
    ]
    return Path(str(candidates[0]["prototype"])).stem if len(candidates) == 1 else None


def asset_records(
    project: Path, import_workspace: Path, names: object
) -> list[dict[str, str]]:
    if not isinstance(names, list):
        return []
    records: list[dict[str, str]] = []
    for raw in names:
        if not isinstance(raw, str) or not raw:
            continue
        path = import_workspace / "assets" / raw
        record = {"name": raw, "path": project_relative(project, path)}
        if path.is_file():
            record["sha256"] = sha256(path)
        records.append(record)
    return records


def inherited_asset_names(item: dict[str, Any]) -> list[str]:
    """Return every imported image asset owned by a Master or Layout."""
    names: list[str] = []
    background = item.get("backgroundAsset")
    if isinstance(background, str) and background:
        names.append(background)
    for key in ("imageAssets", "shapeImageAssets"):
        values = item.get(key)
        if isinstance(values, list):
            names.extend(str(value) for value in values if isinstance(value, str) and value)
    return list(dict.fromkeys(names))


def build_plan(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    installed_templates = project / "templates"
    canonical_source = project / "template_source"
    spec_path = project / "presentation_spec.json"
    decision_path = project / "analysis" / "strategist_decision.json"
    deck_plan_path = project / "deck_plan.json"
    canonical_manifest = canonical_source / "template_manifest.json"
    legacy_manifest = installed_templates / "template_manifest.json"
    manifest_path = canonical_manifest if canonical_manifest.is_file() else legacy_manifest
    manifest_base = manifest_path.parent
    registry_receipt_path = project / ".catalyst-template-registry-receipt.json"

    spec = read_json(spec_path, failures, "presentation_spec")
    decision = read_json(decision_path, failures, "strategist decision")
    deck_plan = read_json(deck_plan_path, failures, "deck plan")
    manifest = read_json(manifest_path, failures, "template manifest")
    registry_receipt = (
        read_json(registry_receipt_path, failures, "template registry checkout receipt")
        if registry_receipt_path.is_file()
        else None
    )
    policy = spec.get("template_adherence") if spec else None

    if policy not in STRUCTURED_POLICIES:
        return {
            "schema": SCHEMA,
            "status": "not-applicable",
            "project": str(project),
            "user_template_policy": policy,
            "failures": failures,
        }

    import_workspace = resolve_declared_path(
        manifest_base,
        manifest.get("import_workspace") if manifest else None,
        manifest_base / "import",
    )
    native_path = resolve_declared_path(
        manifest_base,
        manifest.get("native_structure") if manifest else None,
        import_workspace / "native_structure.json",
    )
    structured_workspace = resolve_declared_path(
        manifest_base,
        manifest.get("structured_workspace") if manifest else None,
        project if manifest_path == canonical_manifest else installed_templates / "structured",
    )
    execution_manifest_path = (
        structured_workspace / "templates" / "template_execution_manifest.json"
    )
    source_pptx = resolve_declared_path(
        manifest_base,
        manifest.get("source_pptx") if manifest else None,
        manifest_base / "source.pptx",
    )

    native = read_json(native_path, failures, "native structure")
    execution = read_json(
        execution_manifest_path,
        failures,
        "materialized template execution manifest",
    )
    for label, path in (
        ("import workspace", import_workspace),
        ("structured template workspace", structured_workspace),
    ):
        if not path.exists():
            failures.append(f"missing {label}: {path}")
    if not source_pptx.is_file() and registry_receipt is None:
        failures.append(f"missing source template PPTX: {source_pptx}")

    native_masters = native.get("masters") if native else None
    native_layouts = native.get("layouts") if native else None
    native_slides = native.get("slides") if native else None
    if not isinstance(native_masters, list) or not native_masters:
        failures.append("native structure has no masters")
        native_masters = []
    if not isinstance(native_layouts, list) or not native_layouts:
        failures.append("native structure has no layouts")
        native_layouts = []
    if not isinstance(native_slides, list) or not native_slides:
        failures.append("native structure has no slides")
        native_slides = []

    master_by_key = {
        str(item.get("key")): item
        for item in native_masters
        if isinstance(item, dict) and isinstance(item.get("key"), str)
    }
    layout_by_key = {
        str(item.get("key")): item
        for item in native_layouts
        if isinstance(item, dict) and isinstance(item.get("key"), str)
    }
    slide_by_index = {
        int(item.get("index")): item
        for item in native_slides
        if isinstance(item, dict) and isinstance(item.get("index"), int)
    }

    prototype_catalog: dict[str, dict[str, Any]] = {}
    prototypes = manifest.get("prototypes") if manifest else None
    if isinstance(prototypes, list):
        for item in prototypes:
            if (
                isinstance(item, dict)
                and isinstance(item.get("id"), str)
                and (
                    isinstance(item.get("source_slide"), int)
                    or (
                        isinstance(item.get("master"), str)
                        and isinstance(item.get("layout"), str)
                    )
                )
            ):
                prototype_catalog[str(item["id"])] = dict(item)

    raw_execution_templates = execution.get("templates") if execution else None
    execution_templates = (
        [item for item in raw_execution_templates if isinstance(item, dict)]
        if isinstance(raw_execution_templates, list)
        else []
    )
    if not execution_templates:
        failures.append("materialized template workspace has no prototype roster")

    raw_mappings = decision.get("prototype_mapping") if decision else None
    mappings = (
        [item for item in raw_mappings if isinstance(item, dict)]
        if isinstance(raw_mappings, list)
        else []
    )
    mapping_by_page: dict[str, dict[str, Any]] = {}
    for item in mappings:
        page = normalize_page(item.get("page", item.get("slide_number")))
        if page is None:
            failures.append(f"invalid Strategist prototype mapping page: {item}")
            continue
        if page in mapping_by_page:
            failures.append(f"duplicate Strategist prototype mapping: {page}")
        mapping_by_page[page] = item

    planned_slides = deck_plan.get("slides") if deck_plan else None
    page_ids: list[str] = []
    if isinstance(planned_slides, list):
        for index, item in enumerate(planned_slides, start=1):
            number = item.get("slide_number") if isinstance(item, dict) else index
            page = normalize_page(number)
            if page:
                page_ids.append(page)
    if not page_ids:
        failures.append("deck plan has no slides to map")

    pages: list[dict[str, Any]] = []
    for page in page_ids:
        mapping = mapping_by_page.get(page)
        if mapping is None:
            failures.append(f"missing Strategist prototype mapping for {page}")
            continue
        record = prototype_record(mapping, prototype_catalog)
        if record is None:
            failures.append(f"{page} mapping references an unknown prototype")
            continue
        source_slide = prototype_source_slide(mapping, prototype_catalog)
        native_slide = slide_by_index.get(source_slide) if source_slide is not None else None
        if source_slide is not None and native_slide is None:
            failures.append(f"{page} references unknown source slide {source_slide}")
            continue
        master_key = str(
            native_slide.get("masterKey") if native_slide is not None else record.get("master")
            or ""
        )
        layout_key = str(
            native_slide.get("layoutKey") if native_slide is not None else record.get("layout")
            or ""
        )
        layout = layout_by_key.get(layout_key)
        master = master_by_key.get(master_key)
        if layout is None or master is None:
            subject = f"source slide {source_slide}" if source_slide is not None else "prototype"
            failures.append(f"{page} {subject} has invalid Master/Layout parentage")
            continue
        prototype_id = str(mapping.get("prototype_id", mapping.get("prototype")) or "")
        prototype = (
            materialized_prototype(
                source_slide,
                master_key,
                layout_key,
                execution_templates,
            )
            if source_slide is not None
            else materialized_layout_prototype(
                prototype_id,
                master_key,
                layout_key,
                execution_templates,
            )
        )
        if prototype is None:
            failures.append(f"{page} cannot resolve materialized prototype {prototype_id!r}")
        placeholders = layout.get("placeholders")
        placeholder_count = len(placeholders) if isinstance(placeholders, list) else 0
        drawable_count = layout.get("drawableShapeCount")
        master_drawable_count = master.get("drawableShapeCount")
        pages.append({
            "page": page,
            "source_slide": source_slide,
            "source_prototype": prototype_id,
            "binding_semantics": "native-layout-only",
            "content_composition": "free-design",
            "materialized_prototype": prototype,
            "master_key": master_key,
            "master_name": master.get("name"),
            "layout_key": layout_key,
            "layout_name": layout.get("name"),
            "show_inherited_shapes": (
                native_slide.get("showInheritedShapes", True)
                if native_slide is not None
                else True
            ),
            "protected_contract": {
                "minimum_drawable_shapes": (
                    max(0, int(drawable_count))
                    if isinstance(drawable_count, int)
                    else 0
                ),
                "placeholder_count": placeholder_count,
                "layout_assets": asset_records(
                    project,
                    import_workspace,
                    inherited_asset_names(layout),
                ),
                "minimum_master_drawable_shapes": (
                    max(0, int(master_drawable_count))
                    if isinstance(master_drawable_count, int)
                    else 0
                ),
                "master_assets": asset_records(
                    project,
                    import_workspace,
                    inherited_asset_names(master),
                ),
            },
        })

    source_info = native.get("source") if native else None
    expected_source_hash = source_info.get("sha256") if isinstance(source_info, dict) else None
    receipt_source_hash = None
    if registry_receipt is not None:
        if registry_receipt.get("schema") != REGISTRY_RECEIPT_SCHEMA:
            failures.append("unsupported template registry checkout receipt")
        else:
            raw_receipt_hash = registry_receipt.get("source_sha256")
            if isinstance(raw_receipt_hash, str) and raw_receipt_hash:
                receipt_source_hash = raw_receipt_hash
            else:
                failures.append("template registry checkout receipt has no source hash")
    actual_source_hash = (
        sha256(source_pptx) if source_pptx.is_file() else receipt_source_hash
    )
    if isinstance(expected_source_hash, str) and actual_source_hash != expected_source_hash:
        failures.append("source template hash does not match native structure")
    manifest_source_hash = manifest.get("source_pptx_sha256") if manifest else None
    if isinstance(manifest_source_hash, str) and actual_source_hash != manifest_source_hash:
        failures.append("source template hash does not match template manifest")

    reuse_scope = "mirror" if policy == "strict" else "layout"
    exporter_adherence = "strict" if policy == "strict" else "adaptive"
    source_graph_policy = (
        manifest.get("template_graph_policy", "preserve-complete")
        if manifest
        else "preserve-complete"
    )
    if source_graph_policy not in {
        "preserve-complete",
        "approved-subset",
        "compiled-frame-pack",
    }:
        failures.append(f"invalid template_graph_policy: {source_graph_policy}")
    if source_graph_policy == "approved-subset" and not manifest.get("subset_approval"):
        failures.append("approved-subset requires template_manifest.subset_approval")
    # The import manifest describes how much source graph remains available in
    # the compiled workspace. The application policy describes how much enters
    # one export. Adaptive authoring consumes only the Master/Layout nodes
    # selected by planned pages; strict mirroring preserves the complete graph.
    graph_policy = "preserve-complete" if policy == "strict" else "selected-layouts"

    master_roster = [
        {
            "key": item.get("key"),
            "name": item.get("name"),
            "package_part": item.get("packagePart"),
            "theme_part": item.get("themePart"),
            "layout_keys": item.get("layoutKeys", []),
            "drawable_shape_count": item.get("drawableShapeCount", 0),
            "assets": asset_records(
                project,
                import_workspace,
                inherited_asset_names(item),
            ),
        }
        for item in native_masters
        if isinstance(item, dict)
    ]
    layout_roster: list[dict[str, Any]] = []
    for item in native_layouts:
        if not isinstance(item, dict):
            continue
        layout_key = str(item.get("key") or "")
        definition_name = f"layout_{layout_key}.svg"
        definition_path = installed_templates / definition_name
        execution_matches = [
            row for row in execution_templates
            if row.get("prototype") == definition_name
            and row.get("layout") == layout_key
            and row.get("master") == item.get("masterKey")
        ]
        if not definition_path.is_file() or len(execution_matches) != 1:
            failures.append(f"missing isolated materialized Layout definition for {layout_key}")
        elif definition_path.is_file():
            try:
                root = ET.parse(definition_path).getroot()
            except (OSError, ET.ParseError) as exc:
                failures.append(f"invalid Layout definition {definition_name}: {exc}")
            else:
                for child in list(root):
                    tag = child.tag.rsplit("}", 1)[-1]
                    if tag in {"defs", "title", "desc", "metadata"}:
                        continue
                    if (
                        child.get("data-pptx-layer") not in {"master", "layout"}
                        and child.get("data-pptx-placeholder") is None
                    ):
                        failures.append(
                            f"Layout definition {definition_name} contains Slide-local root content"
                        )
                        break
        layout_roster.append({
            "key": item.get("key"),
            "name": item.get("name"),
            "master_key": item.get("masterKey"),
            "package_part": item.get("packagePart"),
            "definition": definition_name,
            "definition_sha256": sha256(definition_path) if definition_path.is_file() else None,
            "drawable_shape_count": item.get("drawableShapeCount", 0),
            "placeholder_count": len(item.get("placeholders", []))
            if isinstance(item.get("placeholders"), list)
            else 0,
            "asset_count": len(inherited_asset_names(item)),
            "assets": asset_records(
                project,
                import_workspace,
                inherited_asset_names(item),
            ),
        })

    fingerprint_paths = {
        "presentation_spec": spec_path,
        "strategist_decision": decision_path,
        "deck_plan": deck_plan_path,
        "template_manifest": manifest_path,
        "native_structure": native_path,
        "source_pptx": source_pptx,
        "template_registry_receipt": registry_receipt_path,
        "template_execution_manifest": execution_manifest_path,
    }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "user_template_policy": policy,
        "application": {
            "template_reuse_scope": reuse_scope,
            "exporter_template_adherence": exporter_adherence,
            "template_graph_policy": graph_policy,
            "source_graph_policy": source_graph_policy,
            "theme_policy": "preserve-source",
            "slide_content_policy": "content-only-outside-inherited-chrome",
        },
        "source": {
            "pptx": project_relative(project, source_pptx),
            "sha256": actual_source_hash,
            "registry_receipt": (
                project_relative(project, registry_receipt_path)
                if registry_receipt is not None
                else None
            ),
            "import_workspace": project_relative(project, import_workspace),
            "native_structure": project_relative(project, native_path),
            "structured_workspace": project_relative(project, structured_workspace),
            "template_execution_manifest": project_relative(
                project, execution_manifest_path
            ),
            "master_count": len(master_roster),
            "layout_count": len(layout_roster),
        },
        "masters": master_roster,
        "layouts": layout_roster,
        "pages": pages,
        "source_fingerprints": {
            key: sha256(path) if path.is_file() else None
            for key, path in fingerprint_paths.items()
        },
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Build a native Master/Layout inheritance plan from an uploaded PPTX."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        help="Default: <project>/analysis/template_inheritance_plan.json",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    result = build_plan(project)
    output = (
        args.output.resolve()
        if args.output
        else project / "analysis" / "template_inheritance_plan.json"
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst template inheritance plan: {result['status']}")
        print(f"- output: {output}")
        for failure in result.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if result["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
