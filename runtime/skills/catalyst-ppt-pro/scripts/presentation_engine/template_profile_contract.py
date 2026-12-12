#!/usr/bin/env python3
# Boundary: deterministic PPT Pro template-profile compilation; owns task-local contracts, never shared registries or model calls.
"""Compile the task-local semantic profile for one prepared PPTX template.

Boundary: deterministic PPT Pro Skill contract compilation. It projects native
template facts into a compact model input, validates model-owned visual meaning,
and writes task-local profile/spec artifacts. It does not choose slide content,
call a model, access Catalyst services, or mutate shared template registries.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys
from typing import Any

from project_canvas import ProjectCanvas, resolve_project_canvas


INPUT_SCHEMA = "catalyst.template-profile-input.v1"
PROFILE_SCHEMA = "catalyst.template-brand-profile.v1"
REPORT_SCHEMA = "catalyst.template-profile-report.v1"
ANALYSIS_VERSION = 1
TOOLS_DIR = Path(__file__).resolve().parent
SKILL_ROOT = TOOLS_DIR.parents[1]
PRESET_PATH = (
    SKILL_ROOT
    / "assets"
    / "presentation-engine"
    / "builtin_template_profiles.json"
)
HEX = re.compile(r"^#[0-9A-Fa-f]{6}$")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_object(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def write_text_atomic(path: Path, value: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(value, encoding="utf-8")
    temporary.replace(path)


def write_json_atomic(path: Path, payload: object) -> None:
    write_text_atomic(
        path,
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
    )


def nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def single_line_text(value: object) -> str:
    """Normalize one model-authored prose field for Markdown/YAML emission."""
    return " ".join(str(value).split())


def yaml_string(value: object) -> str:
    """Return one JSON-quoted string, which is also a valid YAML scalar."""
    return json.dumps(single_line_text(value), ensure_ascii=False)


def _task_template_row(project: Path) -> dict[str, Any] | None:
    manifest = read_object(project.parent / "ppt-pro-inputs" / "manifest.json") or {}
    rows = manifest.get("inputs")
    candidates = [
        item
        for item in rows if isinstance(item, dict) and item.get("role") == "template"
    ] if isinstance(rows, list) else []
    if len(candidates) != 1:
        return None
    return candidates[0]


def _template_identity(project: Path, source_sha256: str) -> dict[str, str]:
    row = _task_template_row(project) or {}
    identity = row.get("templateIdentity")
    if (
        isinstance(identity, dict)
        and nonempty(identity.get("templateId"))
        and identity.get("kind") in {"builtin", "personal"}
        and row.get("sha256") == source_sha256
    ):
        return {
            "template_id": str(identity["templateId"]),
            "kind": str(identity["kind"]),
            "authority": "workbench-core",
        }
    return {
        "template_id": f"task-template-{source_sha256[:16]}",
        "kind": "personal",
        "authority": "task-fallback",
    }


def _compact_native(native: dict[str, Any]) -> dict[str, object]:
    masters = native.get("masters")
    layouts = native.get("layouts")
    slides = native.get("slides")
    master_rows = masters if isinstance(masters, list) else []
    layout_rows = layouts if isinstance(layouts, list) else []
    slide_rows = slides if isinstance(slides, list) else []
    return {
        "slide_size": native.get("slideSize"),
        "strategy": native.get("strategy"),
        "font_contract": native.get("fontContract"),
        "masters": [
            {
                "key": item.get("key"),
                "name": item.get("name"),
                "theme": item.get("theme"),
                "layout_keys": item.get("layoutKeys", []),
                "drawable_shape_count": item.get("drawableShapeCount", 0),
            }
            for item in master_rows
            if isinstance(item, dict)
        ],
        "layouts": [
            {
                "key": item.get("key"),
                "name": item.get("name"),
                "type": item.get("type"),
                "master_key": item.get("masterKey"),
                "drawable_shape_count": item.get("drawableShapeCount", 0),
                "placeholder_roles": sorted(
                    {
                        str(slot.get("semanticRole"))
                        for slot in item.get("placeholders", [])
                        if isinstance(slot, dict) and nonempty(slot.get("semanticRole"))
                    }
                ),
                "used_by_slides": item.get("usedBySlides", []),
            }
            for item in layout_rows
            if isinstance(item, dict)
        ],
        "source_slide_roles": [
            {
                "index": item.get("index"),
                "page_type": item.get("pageType"),
                "master_key": item.get("masterKey"),
                "layout_key": item.get("layoutKey"),
            }
            for item in slide_rows
            if isinstance(item, dict)
        ],
    }


def build_profile_input(project: Path) -> dict[str, object]:
    project = project.resolve()
    manifest_path = project / "template_source" / "template_manifest.json"
    native_path = project / "template_source" / "import" / "native_structure.json"
    manifest = read_object(manifest_path)
    native = read_object(native_path)
    if manifest is None or native is None:
        raise FileNotFoundError("canonical template manifest/native structure is missing")
    source_sha256 = manifest.get("source_pptx_sha256")
    if not nonempty(source_sha256):
        raise ValueError("template manifest has no source_pptx_sha256")
    prototypes = manifest.get("prototypes")
    if not isinstance(prototypes, list) or not prototypes:
        raise ValueError("template manifest has no prototypes")
    payload: dict[str, object] = {
        "schema": INPUT_SCHEMA,
        "analysis_version": ANALYSIS_VERSION,
        "template_identity": _template_identity(project, str(source_sha256)),
        "source_pptx_sha256": source_sha256,
        "native": _compact_native(native),
        "prototypes": [
            {
                key: item.get(key)
                for key in (
                    "id",
                    "kind",
                    "page_type",
                    "source_slide",
                    "master",
                    "layout",
                )
                if item.get(key) is not None
            }
            for item in prototypes
            if isinstance(item, dict)
        ],
        "source_fingerprints": {
            "template_manifest": sha256(manifest_path),
            "native_structure": sha256(native_path),
        },
    }
    write_json_atomic(project / "analysis" / "template_profile_input.json", payload)
    return payload


def completion_schema() -> dict[str, object]:
    text = {"type": "string", "minLength": 1}
    colors = {
        "type": "object",
        "required": ["background", "primary", "accent", "text"],
        "properties": {
            key: {"type": "string", "pattern": "^#[0-9A-Fa-f]{6}$"}
            for key in ("background", "primary", "accent", "text")
        },
        "additionalProperties": False,
    }
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Catalyst PPT Pro template profile completion",
        "type": "object",
        "required": [
            "template_name",
            "summary",
            "mode",
            "colors",
            "title_font",
            "body_font",
            "layout_guidance",
            "preserve_rules",
            "avoid_rules",
        ],
        "properties": {
            "template_name": text,
            "summary": text,
            "mode": {"type": "string", "enum": ["light", "dark", "mixed"]},
            "colors": colors,
            "title_font": text,
            "body_font": text,
            "layout_guidance": {"type": "array", "minItems": 1, "items": text},
            "preserve_rules": {"type": "array", "minItems": 1, "items": text},
            "avoid_rules": {"type": "array", "minItems": 1, "items": text},
        },
        "additionalProperties": False,
    }


def completion_issues(payload: object) -> list[str]:
    if not isinstance(payload, dict):
        return ["$: completion must be an object"]
    schema = completion_schema()
    allowed = set(schema["properties"])
    required = set(schema["required"])
    issues = [f"{key}: unexpected field" for key in sorted(set(payload) - allowed)]
    for key in sorted(required):
        value = payload.get(key)
        if key in {"layout_guidance", "preserve_rules", "avoid_rules"}:
            if not isinstance(value, list) or not value or not all(nonempty(item) for item in value):
                issues.append(f"{key}: requires one or more non-empty strings")
        elif key == "colors":
            if not isinstance(value, dict):
                issues.append("colors: required object")
            else:
                for color_key in ("background", "primary", "accent", "text"):
                    color = value.get(color_key)
                    if not isinstance(color, str) or HEX.fullmatch(color) is None:
                        issues.append(f"colors.{color_key}: requires #RRGGBB")
                for extra in sorted(set(value) - {"background", "primary", "accent", "text"}):
                    issues.append(f"colors.{extra}: unexpected field")
        elif key == "mode":
            if value not in {"light", "dark", "mixed"}:
                issues.append("mode: requires light, dark, or mixed")
        elif not nonempty(value):
            issues.append(f"{key}: required non-empty text")
    return issues


def _render_design_spec(
    profile: dict[str, Any],
    profile_input: dict[str, Any],
    canvas: ProjectCanvas,
) -> str:
    identity = profile_input["template_identity"]
    colors = profile["visual_identity"]["colors"]
    native = profile_input["native"]
    prototypes = profile_input["prototypes"]
    page_types = sorted(
        {
            str(item.get("page_type"))
            for item in prototypes
            if isinstance(item, dict) and nonempty(item.get("page_type"))
        }
    )
    lines = [
        "---",
        f"deck_id: {yaml_string(identity['template_id'])}",
        "kind: deck",
        f"summary: {yaml_string(profile['summary'])}",
        f"primary_color: {yaml_string(colors['primary'])}",
        f"canvas: {yaml_string(canvas.format_label)}",
        "replication_mode: native",
        "native_structure_mode: structured",
        f"page_count: {len(prototypes)}",
        "page_types: " + json.dumps(page_types, ensure_ascii=False),
        "---",
        f"# {profile['template_name']}",
        "",
        "## Template Overview",
        "",
        profile["summary"],
        "",
        "## Visual Identity",
        "",
        f"- Mode: {profile['visual_identity']['mode']}",
        f"- Colors: background {colors['background']}; primary {colors['primary']}; accent {colors['accent']}; text {colors['text']}",
        f"- Title font: {profile['typography']['title']}",
        f"- Body font: {profile['typography']['body']}",
        "",
        "## Native Structure",
        "",
        f"- Masters: {len(native.get('masters', []))}",
        f"- Layouts: {len(native.get('layouts', []))}",
        f"- Selectable prototypes: {len(prototypes)}",
        "- Preserve the selected prototype's exact Master/Layout identity and inherited-shape flags.",
        "",
        "## Layout Guidance",
        "",
        *[f"- {item}" for item in profile["layout_guidance"]],
        "",
        "## Preserve",
        "",
        *[f"- {item}" for item in profile["usage_rules"]["preserve"]],
        "",
        "## Avoid",
        "",
        *[f"- {item}" for item in profile["usage_rules"]["avoid"]],
        "- Never retain source-slide business text or example data unless current project evidence independently supports it.",
        "- Do not use SVG <style> blocks or class-based styling; use element-level presentation attributes.",
        "",
    ]
    return "\n".join(lines)


def compile_profile(project: Path, completion: dict[str, Any]) -> dict[str, object]:
    project = project.resolve()
    issues = completion_issues(completion)
    if issues:
        raise ValueError("invalid template profile completion: " + " | ".join(issues))
    profile_input = read_object(project / "analysis" / "template_profile_input.json")
    if profile_input is None:
        profile_input = build_profile_input(project)
    input_path = project / "analysis" / "template_profile_input.json"
    identity = profile_input["template_identity"]
    profile: dict[str, Any] = {
        "schema": PROFILE_SCHEMA,
        "analysis_version": ANALYSIS_VERSION,
        "template_identity": identity,
        "source_pptx_sha256": profile_input["source_pptx_sha256"],
        "template_name": single_line_text(completion["template_name"]),
        "summary": single_line_text(completion["summary"]),
        "visual_identity": {
            "mode": completion["mode"],
            "colors": completion["colors"],
        },
        "typography": {
            "title": single_line_text(completion["title_font"]),
            "body": single_line_text(completion["body_font"]),
        },
        "layout_guidance": [
            single_line_text(item) for item in completion["layout_guidance"]
        ],
        "usage_rules": {
            "preserve": [
                single_line_text(item) for item in completion["preserve_rules"]
            ],
            "avoid": [single_line_text(item) for item in completion["avoid_rules"]],
        },
        "source_fingerprints": {
            **profile_input["source_fingerprints"],
            "template_profile_input": sha256(input_path),
        },
    }
    spec_path = project / "templates" / "design_spec.md"
    canvas = resolve_project_canvas(project)
    write_text_atomic(
        spec_path,
        _render_design_spec(profile, profile_input, canvas),
    )
    profile["design_spec_sha256"] = sha256(spec_path)
    profile_path = project / "analysis" / "template_brand_profile.json"
    write_json_atomic(profile_path, profile)
    return {
        "schema": REPORT_SCHEMA,
        "status": "completed",
        "profile": str(profile_path),
        "design_spec": str(spec_path),
        "template_identity": identity,
    }


def _builtin_completion(profile_input: dict[str, Any]) -> dict[str, Any] | None:
    registry = read_object(PRESET_PATH) or {}
    presets = registry.get("profiles")
    if not isinstance(presets, list):
        return None
    identity = profile_input.get("template_identity")
    source_sha = profile_input.get("source_pptx_sha256")
    if not isinstance(identity, dict) or identity.get("kind") != "builtin":
        return None
    matches = [
        item
        for item in presets
        if isinstance(item, dict)
        and item.get("template_id") == identity.get("template_id")
        and item.get("source_pptx_sha256") == source_sha
        and isinstance(item.get("completion"), dict)
    ]
    if len(matches) != 1:
        return None
    return dict(matches[0]["completion"])


def prepare_profile(project: Path) -> dict[str, object]:
    profile_input = build_profile_input(project)
    completion = _builtin_completion(profile_input)
    if completion is None:
        return {
            "schema": REPORT_SCHEMA,
            "status": "awaiting-model-completion",
            "input": str(project / "analysis" / "template_profile_input.json"),
            "template_identity": profile_input["template_identity"],
        }
    result = compile_profile(project, completion)
    result["status"] = "completed-from-builtin-profile"
    return result


def profile_issues(project: Path) -> list[str]:
    project = project.resolve()
    input_path = project / "analysis" / "template_profile_input.json"
    profile_path = project / "analysis" / "template_brand_profile.json"
    spec_path = project / "templates" / "design_spec.md"
    profile_input = read_object(input_path)
    profile = read_object(profile_path)
    if profile_input is None:
        return [f"missing template profile input: {input_path}"]
    if profile is None:
        return [f"missing template brand profile: {profile_path}"]
    issues: list[str] = []
    if profile.get("schema") != PROFILE_SCHEMA:
        issues.append("template brand profile schema is invalid")
    if profile.get("analysis_version") != ANALYSIS_VERSION:
        issues.append("template brand profile analysis version is stale")
    for key in ("template_identity", "source_pptx_sha256"):
        if profile.get(key) != profile_input.get(key):
            issues.append(f"template brand profile is stale for {key}")
    fingerprints = profile.get("source_fingerprints")
    expected = profile_input.get("source_fingerprints")
    if not isinstance(fingerprints, dict) or not isinstance(expected, dict):
        issues.append("template brand profile source fingerprints are missing")
    else:
        for key, value in expected.items():
            if fingerprints.get(key) != value:
                issues.append(f"template brand profile is stale for {key}")
        if fingerprints.get("template_profile_input") != sha256(input_path):
            issues.append("template brand profile is stale for template_profile_input")
    if not spec_path.is_file():
        issues.append(f"missing template design spec: {spec_path}")
    elif profile.get("design_spec_sha256") != sha256(spec_path):
        issues.append("template design spec is stale for template brand profile")
    return issues


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Compile a prepared template profile.")
    parser.add_argument("project", type=Path)
    parser.add_argument("action", choices=("prepare", "complete", "status"))
    parser.add_argument("--completion-json")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.action == "prepare":
            result = prepare_profile(args.project)
        elif args.action == "complete":
            if not args.completion_json:
                raise ValueError("complete requires --completion-json")
            payload = json.loads(args.completion_json)
            if not isinstance(payload, dict):
                raise ValueError("completion JSON must be an object")
            result = compile_profile(args.project, payload)
        else:
            issues = profile_issues(args.project)
            result = {
                "schema": REPORT_SCHEMA,
                "status": "ready" if not issues else "not-ready",
                "issues": issues,
            }
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
        result = {"schema": REPORT_SCHEMA, "status": "failed", "issues": [str(exc)]}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] not in {"failed", "not-ready"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
