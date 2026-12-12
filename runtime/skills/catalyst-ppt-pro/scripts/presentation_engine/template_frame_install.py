#!/usr/bin/env python3
"""Install a validated reusable Frame Pack into one PPT Pro project.

Boundary: deterministic task-local Skill installation. This module validates
and projects a Core-materialized Frame Pack into the existing structured SVG
authoring contracts. It does not read the original PPTX, choose page content,
call a model, access user-level registries, or mutate Catalyst services.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import sys
from typing import Any
from xml.etree import ElementTree as ET


TOOLS_DIR = Path(__file__).resolve().parent
SKILL_SCRIPTS = TOOLS_DIR.parent
for candidate in (TOOLS_DIR, SKILL_SCRIPTS):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

import template_profile_contract as TEMPLATE_PROFILE  # noqa: E402
try:
    from schema_identity import product_schema  # noqa: E402
except ImportError:  # package import through scripts.presentation_engine
    from .schema_identity import product_schema  # type: ignore  # noqa: E402
from template_frame_pack import MANIFEST_NAME, ROLE_NAMES, validate_pack  # noqa: E402


REPORT_SCHEMA = "catalyst.ppt-template-frame-install-report.v1"
TEMPLATE_MANIFEST_SCHEMA = "catalyst.template-source-manifest.v1"
EXECUTION_MANIFEST_SCHEMA = product_schema("template-execution-manifest.v1")
CHECKOUT_RECEIPT_SCHEMA = "catalyst.ppt-template-checkout-receipt.v1"
HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def _view_box(path: Path) -> str:
    root = ET.parse(path).getroot()
    value = (root.get("viewBox") or "").strip()
    if not value:
        raise ValueError(f"Frame has no viewBox: {path}")
    return value


def _layout_drawable_count(path: Path) -> int:
    """Count the direct, exportable Layout atoms in an installed frame.

    A compiled frame may also carry its Master background. Counting only direct
    Layout-layer atoms keeps the inheritance minimum aligned with the objects
    that the PPTX exporter actually writes into the native Layout part.
    """
    root = ET.parse(path).getroot()
    structural = {"defs", "style", "title", "desc", "metadata"}
    return sum(
        1
        for element in list(root)
        if element.tag.rsplit("}", 1)[-1] not in structural
        and element.get("data-pptx-layer") == "layout"
    )


def _profile_completion(pack: dict[str, Any], brand: dict[str, Any]) -> dict[str, object]:
    theme = brand.get("theme") if isinstance(brand.get("theme"), dict) else {}
    raw_colors = theme.get("colors") if isinstance(theme.get("colors"), dict) else {}
    raw_fonts = theme.get("fonts") if isinstance(theme.get("fonts"), dict) else {}
    font_contract = brand.get("font_contract") if isinstance(brand.get("font_contract"), dict) else {}
    major_contract = font_contract.get("major") if isinstance(font_contract.get("major"), dict) else {}
    minor_contract = font_contract.get("minor") if isinstance(font_contract.get("minor"), dict) else {}

    def color(*keys: str, fallback: str) -> str:
        for key in keys:
            value = raw_colors.get(key)
            if isinstance(value, str) and HEX.fullmatch(value):
                return value.upper()
        return fallback

    def font(*keys: str, fallback: str) -> str:
        for key in keys:
            value = raw_fonts.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return fallback

    roles = [role for role in ROLE_NAMES if pack.get("roles", {}).get(role) is not None]
    return {
        "template_name": "Customer Frame Pack",
        "summary": "Compiled reusable customer identity frames: " + ", ".join(roles),
        "mode": brand.get("surface_mode") if brand.get("surface_mode") in {"light", "dark"} else "mixed",
        "colors": {
            "background": color("lt1", "dk1", fallback="#FFFFFF"),
            "primary": color("accent1", "dk1", fallback="#1F4E79"),
            "accent": color("accent2", "accent1", fallback="#5B9BD5"),
            "text": color("dk1", "lt1", fallback="#111827"),
        },
        "title_font": str(major_contract.get("east_asian") or "").strip()
        or font("majorEastAsia", "majorScriptHans", "majorLatin", fallback="Arial"),
        "body_font": str(minor_contract.get("east_asian") or "").strip()
        or font("minorEastAsia", "minorScriptHans", "minorLatin", fallback="Arial"),
        "layout_guidance": [
            "Choose the compiled role frame that matches the current story page.",
            "Keep authored content inside the frame-pack safe areas.",
        ],
        "preserve_rules": [
            "Preserve compiled Master/Layout identity and protected frame assets.",
            "Repeat the body frame for ordinary content pages.",
        ],
        "avoid_rules": [
            "Do not recover or imitate source-deck business content.",
            "Do not place charts, tables, or prose outside the declared safe area.",
        ],
    }


def _snapshot(project: Path) -> set[Path]:
    return {path.resolve() for path in project.rglob("*") if path.is_file()}


def _remove_new(project: Path, before: set[Path]) -> None:
    for path in sorted(
        (item for item in project.rglob("*") if item.is_file()),
        key=lambda item: len(item.parts),
        reverse=True,
    ):
        if path.resolve() not in before:
            path.unlink(missing_ok=True)
    for path in sorted(
        (item for item in project.rglob("*") if item.is_dir()),
        key=lambda item: len(item.parts),
        reverse=True,
    ):
        try:
            path.rmdir()
        except OSError:
            pass


def install(frame_pack: Path, project: Path) -> dict[str, object]:
    frame_pack = frame_pack.resolve()
    project = project.resolve()
    if not project.is_dir():
        raise FileNotFoundError(f"project does not exist: {project}")
    issues = validate_pack(frame_pack)
    if issues:
        raise ValueError("invalid Frame Pack: " + " | ".join(issues))
    for path in (project / "template_source", project / "templates"):
        if path.exists() and any(path.iterdir()):
            raise ValueError(f"template capability is already installed: {path}")

    pack = _read_object(frame_pack / MANIFEST_NAME)
    native = _read_object(frame_pack / str(pack["native_structure"]))
    brand = _read_object(frame_pack / str(pack["brand_profile"]))
    native_slides = {
        int(item["index"]): item
        for item in native.get("slides", [])
        if isinstance(item, dict) and isinstance(item.get("index"), int)
    }
    native_layouts = {
        str(item["key"]): item
        for item in native.get("layouts", [])
        if isinstance(item, dict) and isinstance(item.get("key"), str)
    }
    before = _snapshot(project)
    try:
        template_source = project / "template_source"
        import_root = template_source / "import"
        templates = project / "templates"
        assets = project / "assets"
        import_assets = import_root / "assets"
        for path in (import_root, templates):
            path.mkdir(parents=True, exist_ok=True)
        shutil.copy2(frame_pack / MANIFEST_NAME, template_source / "frame-pack.json")
        source_assets = frame_pack / "assets"
        if source_assets.is_dir():
            shutil.copytree(source_assets, assets)
            shutil.copytree(source_assets, import_assets)

        prototypes: list[dict[str, object]] = []
        execution_rows: list[dict[str, object]] = []
        emitted_layouts: set[str] = set()
        for role in ROLE_NAMES:
            frame = pack["roles"].get(role)
            if frame is None:
                continue
            source_slide = int(frame["source_slide"])
            native_slide = native_slides.get(source_slide)
            if native_slide is None:
                raise ValueError(f"Frame role {role} has no native slide contract")
            master_key = str(frame["master_key"])
            layout_key = str(frame["layout_key"])
            if layout_key not in native_layouts:
                raise ValueError(f"Frame role {role} has no native Layout contract")
            source_frame = frame_pack / str(frame["prototype"])
            prototype_name = f"frame_{role}.svg"
            layout_name = f"layout_{layout_key}.svg"
            shutil.copy2(source_frame, templates / prototype_name)
            view_box = _view_box(source_frame)
            # The planning manifest exposes reusable Master/Layout capability.
            # Source-page provenance stays in the Frame Pack and execution manifest;
            # a top-level source_slide would classify this frame as strict reuse.
            prototypes.append(
                {
                    "id": Path(prototype_name).stem,
                    "kind": "compiled-frame",
                    "prototype": f"../templates/{prototype_name}",
                    "page_type": role,
                    "master": master_key,
                    "layout": layout_key,
                    "title_safe_area": frame.get("title_safe_area"),
                    "content_safe_area": frame.get("content_safe_area"),
                    "header_bottom": frame.get("header_bottom"),
                }
            )
            execution_rows.append(
                {
                    "prototype": prototype_name,
                    "page_type": role,
                    "viewBox": view_box,
                    "master": master_key,
                    "layout": layout_key,
                    "source_slide": source_slide,
                    "title_safe_area": frame.get("title_safe_area"),
                    "content_safe_area": frame.get("content_safe_area"),
                    "header_bottom": frame.get("header_bottom"),
                }
            )
            if layout_key not in emitted_layouts:
                shutil.copy2(source_frame, templates / layout_name)
                native_layouts[layout_key]["drawableShapeCount"] = (
                    _layout_drawable_count(source_frame)
                )
                execution_rows.append(
                    {
                        "prototype": layout_name,
                        "page_type": "layout-definition",
                        "viewBox": view_box,
                        "master": master_key,
                        "layout": layout_key,
                    }
                )
                emitted_layouts.add(layout_key)

        _write_json(import_root / "native_structure.json", native)

        source_hash = str(pack["source_pptx"]["sha256"])
        template_manifest = {
            "schema": TEMPLATE_MANIFEST_SCHEMA,
            "source_pptx": "frame-pack-source-not-materialized.pptx",
            "source_pptx_sha256": source_hash,
            "import_workspace": "import",
            "native_structure": "import/native_structure.json",
            "structured_workspace": "..",
            "template_graph_policy": "compiled-frame-pack",
            "frame_pack": {
                "schema": pack["schema"],
                "compiler_version": pack["compiler_version"],
                "manifest": "frame-pack.json",
            },
            "prototypes": prototypes,
        }
        _write_json(template_source / "template_manifest.json", template_manifest)
        _write_json(
            templates / "template_execution_manifest.json",
            {
                "schema": EXECUTION_MANIFEST_SCHEMA,
                "template_count": len(execution_rows),
                "templates": execution_rows,
            },
        )
        _write_json(
            project / ".catalyst-template-registry-receipt.json",
            {
                "schema": CHECKOUT_RECEIPT_SCHEMA,
                "template_id": f"frame-pack-{source_hash[:16]}",
                "kind": "personal",
                "source_sha256": source_hash,
                "compiler_version": pack["compiler_version"],
                "frame_pack_sha256": _sha256(frame_pack / MANIFEST_NAME),
            },
        )
        TEMPLATE_PROFILE.build_profile_input(project)
        profile_report = TEMPLATE_PROFILE.compile_profile(
            project,
            _profile_completion(pack, brand),
        )
    except Exception:
        _remove_new(project, before)
        raise
    return {
        "schema": REPORT_SCHEMA,
        "status": "installed",
        "project": str(project),
        "frame_pack": str(frame_pack),
        "source_pptx_sha256": source_hash,
        "roles": [item["page_type"] for item in prototypes],
        "template_manifest": str(template_source / "template_manifest.json"),
        "template_profile": profile_report,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Install a customer-template Frame Pack.")
    parser.add_argument("frame_pack", type=Path)
    parser.add_argument("project", type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    project = args.project.resolve()
    try:
        result = install(args.frame_pack, project)
    except (OSError, ValueError, KeyError, json.JSONDecodeError, ET.ParseError) as exc:
        result = {"schema": REPORT_SCHEMA, "status": "failed", "issues": [str(exc)]}
    if project.is_dir():
        _write_json(project / "analysis/template_frame_install_report.json", result)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "installed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
