#!/usr/bin/env python3
# Boundary: deterministic PPT Pro project-file tooling; owns task-local artifacts, never product services or model behavior.
"""PPT Master project management helpers.

Boundary: deterministic PPT project-file tooling. It owns task-local project
scaffolding and source import, not product state, model behavior, or services.

Usage:
    python3 scripts/project_manager.py init <project_name> [--format ppt169] [--dir <path>]
    python3 scripts/project_manager.py bootstrap-create <project_name> --workflow-route <route> --slides <count> [--format ppt169] [--dir <path>]
    python3 scripts/project_manager.py compile-create-contract <project_path>
    python3 scripts/project_manager.py compile-context-plan <project_path>
    python3 scripts/project_manager.py compile-context-receipts <project_path>
    python3 scripts/project_manager.py compile-context-package <project_path>
    python3 scripts/project_manager.py compile-planning-contract <project_path>
    python3 scripts/project_manager.py import-sources <project_path> <source1> [<source2> ...] [--move | --copy]
    python3 scripts/project_manager.py scaffold-spec <project_path>
    python3 scripts/project_manager.py scaffold-lock <project_path>
    python3 scripts/project_manager.py validate <project_path>
    python3 scripts/project_manager.py info <project_path>
    python3 scripts/project_manager.py page-context <project_path> P07 [--bundle] [--record-usage]
    python3 scripts/project_manager.py page-context-report <project_path>
"""

from __future__ import annotations

import argparse
import filecmp
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

_ENGINE_SCRIPTS = Path(__file__).resolve().parent
_SKILL_SCRIPTS = _ENGINE_SCRIPTS.parent
_SKILL_ROOT = _SKILL_SCRIPTS.parent
for _IMPORT_ROOT in (_SKILL_ROOT, _SKILL_SCRIPTS, _ENGINE_SCRIPTS):
    if str(_IMPORT_ROOT) not in sys.path:
        sys.path.insert(0, str(_IMPORT_ROOT))

import process_control as PROCESS  # noqa: E402
from scripts.validate.content_density_gate import resolve_density_policy
from scripts.validate.typography_contract import (  # noqa: E402
    DEFAULT_LATIN_FONT,
    DEFAULT_SVG_FONT_STACK,
    default_east_asian_font,
)

from console_encoding import configure_utf8_stdio
from page_context import (
    build_page_context,
    page_context_usage_report,
    record_page_context_usage,
    render_page_context,
)
from project_specs import scaffold_project_artifact, validate_project_artifacts
from project_canvas import resolve_project_canvas

try:
    from project_utils import (
        CANVAS_FORMATS,
        get_project_info as get_project_info_common,
        normalize_canvas_format,
        validate_project_structure,
        validate_svg_viewbox,
    )
except ImportError:
    tools_dir = Path(__file__).resolve().parent
    if str(tools_dir) not in sys.path:
        sys.path.insert(0, str(tools_dir))
    from project_utils import (  # type: ignore
        CANVAS_FORMATS,
        get_project_info as get_project_info_common,
        normalize_canvas_format,
        validate_project_structure,
        validate_svg_viewbox,
    )

TOOLS_DIR = Path(__file__).resolve().parent
SKILL_DIR = TOOLS_DIR.parent
REPO_ROOT = SKILL_DIR.parent.parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
SOURCE_TO_MD_TOOLS_DIR = TOOLS_DIR / "source_to_md"
if str(SOURCE_TO_MD_TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(SOURCE_TO_MD_TOOLS_DIR))

from _dispatcher import (  # noqa: E402
    DOC_SUFFIXES,
    EXCEL_SUFFIXES,
    LEGACY_EXCEL_SUFFIXES,
    PDF_SUFFIXES,
    PRESENTATION_SUFFIXES,
    build_conversion_command,
)
from planning_contract import (  # noqa: E402
    CANONICAL_PAGE_ROLES,
    PLANNING_CONTRACT_SCHEMA,
    PLANNING_SEMANTIC_INPUT_PATH,
    STRUCTURAL_ROLES,
    canonical_page_role,
    canonical_planning_contract,
    planning_completion_schema,
    planning_semantic_input_issues,
)
from context_contract import (  # noqa: E402
    context_plan_semantic_input_issues,
    context_package_semantic_input_issues,
)
from svg_to_pptx.drawingml.theme_fonts import (  # noqa: E402
    ThemeFontError,
    ThemeFontFace,
    ThemeFontSpec,
    load_pptx_theme_font_spec,
)

SOURCE_DIRNAME = "sources"
BOOTSTRAP_DOCTOR_ENV = "CATALYST_PPT_BOOTSTRAP_DOCTOR_JSON"
WORKFLOW_TIMING_SCRIPT = SKILL_DIR / "author" / "workflow_timing.py"
INTAKE_GUIDANCE_SCRIPT = SKILL_DIR / "validate" / "intake_guidance_gate.py"
PREFERENCE_GATE_SCRIPT = SKILL_DIR / "validate" / "preference_contract_gate.py"
CREATE_CONTRACT_SCHEMA = "catalyst.ppt-create-contract.v1"
CREATE_CONTRACT_RECEIPT_SCHEMA = "catalyst.ppt-create-contract-receipt.v1"
TEMPLATE_STYLE_FALLBACK_APPROVAL_SCHEMA = (
    "catalyst.template-style-fallback-approval.v1"
)
CONTEXT_CONTRACT_SCHEMA = "catalyst.ppt-context-contract.v1"
CONTEXT_PACKAGE_CONTRACT_SCHEMA = "catalyst.ppt-context-package-contract.v1"
CONTEXT_DISPATCH_SCHEMA = "catalyst.ppt-context-dispatch.v1"
CONTEXT_MEMBER_FACTS_SCHEMA = "catalyst.ppt-context-member-facts.v1"
CONTEXT_MEMBER_SOURCES_SCHEMA = "catalyst.ppt-context-member-sources.v1"
MAX_CONTEXT_SLOTS = 3
CREATE_RECOMMENDATION_FIELDS = (
    "scenario",
    "core_request",
    "material_policy",
    "length",
    "consumption_mode",
    "information_density",
    "template_adherence",
    "visual_style",
    "image_policy",
)
MODEL_CREATE_RECOMMENDATION_FIELDS = tuple(
    field for field in CREATE_RECOMMENDATION_FIELDS if field != "template_adherence"
)
IMAGE_POLICIES = {
    "none",
    "user-only",
    "licensed-library",
    "ai-allowed",
    "mixed",
}
TEXT_SOURCE_SUFFIXES = {".md", ".markdown", ".txt"}
TABLE_TEXT_SUFFIXES = {".csv", ".tsv"}
IMAGE_ASSET_SUFFIXES = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif",
    ".emf", ".wmf", ".svg",
}

CONTEXT_SELECTOR_SCRIPT = SKILL_DIR / "plan" / "select_context_route.py"
CONTEXT_GATE_SCRIPT = SKILL_DIR / "validate" / "context_package_gate.py"
CONTEXT_ROUTE_CATALOG = SKILL_DIR.parent / "assets" / "templates" / "context-route-catalog.json"
SCALE_READINESS_SCRIPT = SKILL_DIR / "validate" / "scale_readiness_gate.py"
STORYBOARD_GATE_SCRIPT = SKILL_DIR / "validate" / "deck_storyboard_gate.py"
TEMPLATE_INHERITANCE_PLAN_SCRIPT = SKILL_DIR / "plan" / "template_inheritance_plan.py"


configure_utf8_stdio()


def _compiled_frame_pack_theme_font_contract(
    project: Path,
) -> ThemeFontSpec | None:
    """Load the primary Theme font authority from an installed Frame Pack."""
    manifest_path = project / "template_source" / "template_manifest.json"
    if not manifest_path.is_file():
        return None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"invalid template manifest: {exc}") from exc
    if not isinstance(manifest, dict):
        raise ValueError("template manifest root must be an object")
    if manifest.get("template_graph_policy") != "compiled-frame-pack":
        return None

    profile_input_path = project / "analysis" / "template_profile_input.json"
    try:
        profile_input = json.loads(profile_input_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(
            f"compiled Frame Pack has no valid template profile input: {exc}"
        ) from exc
    if not isinstance(profile_input, dict):
        raise ValueError("template profile input root must be an object")
    if profile_input.get("source_pptx_sha256") != manifest.get("source_pptx_sha256"):
        raise ValueError("template profile input source hash does not match Frame Pack")
    native = profile_input.get("native")
    font_contract = native.get("font_contract") if isinstance(native, dict) else None
    if isinstance(font_contract, dict):
        def contract_face(role: str) -> ThemeFontFace:
            value = font_contract.get(role)
            if not isinstance(value, dict):
                raise ValueError(f"compiled Frame Pack font contract has no {role} face")
            latin = str(value.get("latin") or "").strip()
            east_asian = str(value.get("east_asian") or "").strip()
            complex_script = str(value.get("cs") or latin).strip()
            if not latin or not east_asian:
                raise ValueError(
                    f"compiled Frame Pack font contract {role} requires Latin and East Asian faces"
                )
            return ThemeFontFace(latin=latin, ea=east_asian, cs=complex_script)

        major = contract_face("major")
        minor = contract_face("minor")
        family = lambda face: ", ".join((face.latin, face.ea))
        return ThemeFontSpec(
            major=major,
            minor=minor,
            major_family=family(major),
            minor_family=family(minor),
            enforce=True,
        )
    masters = native.get("masters") if isinstance(native, dict) else None
    primary = masters[0] if isinstance(masters, list) and masters else None
    theme = primary.get("theme") if isinstance(primary, dict) else None
    fonts = theme.get("fonts") if isinstance(theme, dict) else None
    if not isinstance(fonts, dict):
        raise ValueError("compiled Frame Pack primary Master has no Theme font contract")

    def slot(name: str, *, required: bool = False) -> str:
        value = fonts.get(name, "")
        if not isinstance(value, str):
            raise ValueError(f"compiled Frame Pack Theme font slot {name} must be text")
        value = value.strip()
        if required and not value:
            raise ValueError(f"compiled Frame Pack Theme font slot {name} is required")
        return value

    major = ThemeFontFace(
        latin=slot("majorLatin", required=True),
        ea=slot("majorEastAsia") or slot("majorScriptHans"),
        cs=slot("majorComplexScript"),
    )
    minor = ThemeFontFace(
        latin=slot("minorLatin", required=True),
        ea=slot("minorEastAsia") or slot("minorScriptHans"),
        cs=slot("minorComplexScript"),
    )

    def family(face: ThemeFontFace) -> str:
        return ", ".join(value for value in (face.latin, face.ea) if value)

    return ThemeFontSpec(
        major=major,
        minor=minor,
        major_family=family(major),
        minor_family=family(minor),
        enforce=True,
    )


def _planning_theme_font_contract(
    project: Path,
    *,
    structured_template: bool,
) -> ThemeFontSpec | None:
    """Return the source Theme font authority for structured-template Planning."""
    if not structured_template:
        return None
    compiled_frame_pack = _compiled_frame_pack_theme_font_contract(project)
    if compiled_frame_pack is not None:
        return compiled_frame_pack
    source = project / "template_source" / "source.pptx"
    if not source.is_file():
        raise FileNotFoundError(
            f"structured-template Planning requires source template PPTX: {source}"
        )
    try:
        return load_pptx_theme_font_spec(source)
    except ThemeFontError as exc:
        raise ValueError(f"invalid source template Theme font contract: {exc}") from exc


def _planning_typography_lines(
    theme_fonts: ThemeFontSpec | None,
) -> tuple[list[str], list[str]]:
    """Render design prose and machine lock rows from one font authority."""
    if theme_fonts is None:
        east_asian = default_east_asian_font()
        return (
            [
                f"- Latin and digits: {DEFAULT_LATIN_FONT}",
                f"- East Asian: {east_asian}",
            ],
            [
                f"- font_family: {DEFAULT_SVG_FONT_STACK}",
                f"- latin_family: {DEFAULT_LATIN_FONT}",
                f"- east_asian_family: {east_asian}",
            ],
        )
    major = theme_fonts.major
    minor = theme_fonts.minor
    return (
        [
            f"- Title Theme fonts: Latin={major.latin}; East Asian={major.ea}; CS={major.cs}",
            f"- Body Theme fonts: Latin={minor.latin}; East Asian={minor.ea}; CS={minor.cs}",
        ],
        [
            f"- font_family: {theme_fonts.minor_family}",
            f"- title_family: {theme_fonts.major_family}",
            f"- body_family: {theme_fonts.minor_family}",
            f"- title_latin_family: {major.latin}",
            f"- title_east_asian_family: {major.ea}",
            f"- title_cs_family: {major.cs}",
            f"- body_latin_family: {minor.latin}",
            f"- body_east_asian_family: {minor.ea}",
            f"- body_cs_family: {minor.cs}",
            "- enforce_template_fonts: true",
        ],
    )


def _content_header_lock_lines(
    canvas: ProjectCanvas,
    *,
    title_family: str,
    title_color: str,
    rule_color: str,
    title_size: float = 36.0,
) -> list[str]:
    """Compile one flat content-page title bar from the project canvas.

    The contract fixes only the deck-wide header surface.  Body composition
    remains page-specific and model-authored.
    """
    x = round(canvas.width * 0.05)
    y = round(canvas.height * 0.055)
    width = round(canvas.width * 0.90)
    height = round(canvas.height * 0.145)
    baseline = round(y + title_size)
    line_height = round(title_size * 1.2, 1)
    # The title area is a validation envelope, not a visible blank band. Keep
    # the divider tied to the title baseline so the body can start compactly.
    rule_y = round(baseline + title_size)
    return [
        "- scope: flat-content-pages",
        "- variant: main-title-only",
        f"- title_area: {x},{y},{width},{height}",
        f"- title_anchor: {x},{baseline}",
        "- title_id_prefix: pptx-title-",
        f"- title_font_family: {title_family}",
        f"- title_font_size: {title_size:g}",
        f"- title_line_height: {line_height:g}",
        "- title_font_weight: 700",
        f"- title_color: {title_color}",
        "- rule_shape: rect",
        "- rule_id_prefix: pptx-title-rule-",
        f"- rule_geometry: {x},{rule_y},{width},2",
        f"- rule_color: {rule_color}",
        "- max_lines: 1",
        "- subtitle: forbidden",
        "- eyebrow: forbidden",
        "- title_zone_page_number: forbidden",
    ]


def write_json_exclusive(path: Path, payload: dict[str, object]) -> None:
    """Create one bootstrap-owned JSON artifact without overwriting user work."""
    serialized = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    with path.open("x", encoding="utf-8") as stream:
        stream.write(serialized)


def write_json_atomic(path: Path, payload: object) -> None:
    """Replace one machine-owned JSON artifact atomically."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def write_text_atomic(path: Path, text: str) -> None:
    """Replace one machine-owned text artifact atomically."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(text, encoding="utf-8")
    temporary.replace(path)


def write_bytes_atomic(path: Path, payload: bytes) -> None:
    """Replace one machine-owned artifact with previously captured bytes."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".restore.part")
    temporary.write_bytes(payload)
    temporary.replace(path)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nonempty_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def create_template_adherence(project: Path) -> str:
    """Derive normal Create template use from the Core-owned task manifest."""
    manifest_path = project.parent / "ppt-pro-inputs" / "manifest.json"
    if not manifest_path.is_file():
        return "not-applicable"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"task input manifest is invalid: {exc}") from exc
    if not isinstance(manifest, dict):
        raise ValueError("task input manifest root must be an object")
    inputs = manifest.get("inputs", [])
    if not isinstance(inputs, list):
        raise ValueError("task input manifest inputs must be an array")
    templates = [
        item
        for item in inputs
        if isinstance(item, dict) and item.get("role") == "template"
    ]
    if len(templates) > 1:
        raise ValueError("normal Create accepts at most one task template input")
    return "brand-recompose" if templates else "not-applicable"


def canonical_enum(value: object) -> str:
    """Normalize a model-authored enum token without inferring its meaning."""
    return re.sub(r"_+", "_", str(value or "").strip().casefold().replace("-", "_"))


def canonical_source_scope(value: object) -> str:
    """Normalize the three source-scope tokens to their canonical hyphenated form."""
    return re.sub(r"-+", "-", str(value or "").strip().casefold().replace("_", "-"))


def context_gap_types() -> list[str]:
    payload = json.loads(CONTEXT_ROUTE_CATALOG.read_text(encoding="utf-8"))
    values = {
        str(gap_type)
        for route in payload.get("routes", [])
        if isinstance(route, dict)
        for gap_type in route.get("gap_types", [])
        if nonempty_text(gap_type)
    }
    return sorted(values)


def load_local_module(name: str, path: Path) -> Any:
    """Load one sibling deterministic module without widening package imports."""
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load deterministic module: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def normalize_preliminary_context(value: object) -> dict[str, object]:
    """Normalize lexical Context fields without inventing semantic decisions."""
    if not isinstance(value, dict):
        raise ValueError("preliminary_context must be an object")
    normalized = dict(value)
    topics = normalized.get("recognized_topics", [])
    if not isinstance(topics, list) or any(not nonempty_text(item) for item in topics):
        raise ValueError(
            "preliminary_context.recognized_topics must be a text array"
        )
    normalized["recognized_topics"] = [str(item).strip() for item in topics]
    if normalized.get("material_richness") not in {
        "sufficient",
        "partial",
        "insufficient",
    }:
        raise ValueError("preliminary_context.material_richness is invalid")
    for field in ("audience", "decision_or_action"):
        if normalized.get(field) is not None and not nonempty_text(normalized.get(field)):
            raise ValueError(f"preliminary_context.{field} must be text or null")
    gaps = normalized.get("gaps", [])
    if not isinstance(gaps, list):
        raise ValueError("preliminary_context.gaps must be an array")
    compiled_gaps: list[dict[str, object]] = []
    for index, item in enumerate(gaps):
        if not isinstance(item, dict):
            raise ValueError(
                f"preliminary_context.gaps[{index}] must be an object"
            )
        if not nonempty_text(item.get("gap")) or not nonempty_text(item.get("reason")):
            raise ValueError(
                f"preliminary_context.gaps[{index}] needs model-authored gap and reason"
            )
        criticality = item.get("criticality")
        if criticality not in {"critical", "supporting"}:
            raise ValueError(
                f"preliminary_context.gaps[{index}].criticality is invalid"
            )
        owner = item.get("resolution_owner")
        if owner not in {"background", "user"}:
            raise ValueError(
                f"preliminary_context.gaps[{index}].resolution_owner is invalid"
            )
        compiled: dict[str, object] = {
            "gap": str(item["gap"]).strip(),
            "reason": str(item["reason"]).strip(),
            "criticality": str(criticality),
            "resolution_owner": str(owner),
        }
        if nonempty_text(item.get("gap_type")):
            compiled["gap_type"] = canonical_enum(item.get("gap_type"))
        if nonempty_text(item.get("source_scope")):
            compiled["source_scope"] = canonical_source_scope(item.get("source_scope"))
        if nonempty_text(item.get("objective")):
            compiled["objective"] = str(item["objective"]).strip()
        if nonempty_text(item.get("question")):
            compiled["question"] = str(item["question"]).strip()
        compiled_gaps.append(compiled)
    normalized["gaps"] = compiled_gaps
    return normalized


def normalize_image_policy(value: object) -> str:
    """Normalize only lexical variants of the published image-policy enum."""
    if not nonempty_text(value):
        raise ValueError(
            "image_policy must use one of the allowed values: "
            + ", ".join(sorted(IMAGE_POLICIES))
        )
    normalized = re.sub(r"[-_\s]+", "-", str(value).strip().lower())
    if normalized not in IMAGE_POLICIES:
        raise ValueError(
            f"image_policy {value!r} is invalid; allowed values: "
            + ", ".join(sorted(IMAGE_POLICIES))
        )
    return normalized


def context_contract_template() -> dict[str, object]:
    """Return the model-authored semantic surface for Context planning."""
    return {
        "schema": CONTEXT_CONTRACT_SCHEMA,
        "field_contract": {
            "topic_item": {
                "topic": "required semantic topic text",
                "criticality": ["critical", "supporting"],
                "gap_type": "optional one-gap shorthand; use one allowed_gap_type",
                "objective": "required when gap_type is present",
                "question": "optional; compiler derives it from objective when omitted",
                "source_scope": [
                    "provided-materials",
                    "public-research",
                    "private-required",
                ],
                "gaps": "optional array using the same gap fields when one topic has multiple gaps",
            },
            "allowed_gap_types": context_gap_types(),
            "gap_type_guard": (
                "Use business_model only when the task explicitly names one target "
                "company. Industry-wide business-model questions use market_research; "
                "never route an industry as a company-research target."
            ),
            "enum_normalization": "hyphens are normalized to underscores",
        },
        "topics": [],
    }


def context_package_contract_template() -> dict[str, object]:
    """Return the semantic Context synthesis surface."""
    return {
        "schema": CONTEXT_PACKAGE_CONTRACT_SCHEMA,
        "field_contract": {
            "source_item": {
                "source_key": "required local semantic key",
                "title": "required source title",
                "url_or_file": "required URL or project-relative source",
            },
            "fact_item": {
                "fact_key": "required local semantic key",
                "claim": "required factual claim",
                "status": ["verified", "qualified", "unverified", "conflicted"],
                "fact_type": ["researched", "provided", "derived"],
                "evidence_requirement": (
                    "required non-empty array for researched/provided facts; "
                    "derived facts use input_fact_keys"
                ),
                "evidence": [
                    {
                        "source_key": "must match sources[].source_key",
                        "locator": "required section, page, table, or URL locator",
                        "supports": "required explanation of what this evidence supports",
                    }
                ],
            },
            "topic_item": {
                "topic_id": "machine-generated T<NN> from context_assessment.json",
                "status": ["covered", "limited", "blocked"],
                "supporting_fact_keys": "array of local fact_key values",
                "resolved_gap_ids": "array of machine-generated G<NN> values",
            },
        },
        "sources": [],
        "facts": [],
        "topics": [],
        "contradictions": [],
        "stale_items": [],
        "accepted_limitations": [],
        "blocking_gaps": [],
    }


def semantic_topic_gaps(
    item: dict[str, object],
    topic_index: int,
) -> list[dict[str, object]]:
    """Normalize only a provably redundant one-gap shorthand."""
    gaps = item.get("gaps", [])
    if not isinstance(gaps, list):
        raise ValueError(f"context topics[{topic_index}].gaps must be an array")
    has_shorthand = nonempty_text(item.get("gap_type"))
    if not has_shorthand:
        return gaps
    shorthand = {
        key: item[key]
        for key in (
            "gap_type",
            "objective",
            "question",
            "source_scope",
            "criticality",
            "completion_criteria",
            "requested_outputs",
        )
        if key in item
    }
    if not gaps:
        return [shorthand]
    if len(gaps) != 1 or not isinstance(gaps[0], dict):
        raise ValueError(
            f"context topics[{topic_index}] has conflicting gap_type and gaps"
        )
    detailed = gaps[0]

    def comparable(field: str, value: object) -> object:
        if field == "gap_type":
            return canonical_enum(value)
        if field == "source_scope":
            return canonical_source_scope(value)
        if isinstance(value, str):
            return value.strip()
        if isinstance(value, list):
            return [str(entry).strip() for entry in value if nonempty_text(entry)]
        return value

    for field, shorthand_value in shorthand.items():
        if field not in detailed:
            continue
        if comparable(field, shorthand_value) != comparable(field, detailed[field]):
            raise ValueError(
                f"context topics[{topic_index}] has conflicting gap_type and gaps"
            )
    return gaps


def build_context_dispatches(
    project: Path,
    route_path: Path,
    route_plan: dict[str, object],
    research_plan: dict[str, object],
) -> list[dict[str, object]]:
    """Compile research-build tasks into one to three domain work items."""
    dispatch_dir = project / "analysis" / "context-orchestration" / "dispatches"
    dispatch_dir.mkdir(parents=True, exist_ok=True)
    for stale in dispatch_dir.glob("research-*.dispatch.json"):
        stale.unlink()
    if route_plan.get("route") != "research-build":
        return []
    selected_tasks = route_plan.get("selected_tasks")
    if not isinstance(selected_tasks, list) or not selected_tasks:
        raise RuntimeError("research-build route has no selected tasks to dispatch")
    question_items = research_plan.get("questions")
    if not isinstance(question_items, list):
        raise RuntimeError("research-build route has no canonical research questions")
    questions = {
        str(item.get("question_id")): item
        for item in question_items
        if isinstance(item, dict) and nonempty_text(item.get("question_id"))
    }
    spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
    length = spec.get("length") if isinstance(spec, dict) else None
    slide_count = length.get("slides") if isinstance(length, dict) else None
    if not isinstance(slide_count, int) or slide_count <= 0:
        slide_count = 10
    deck_research_budget = research_build_deck_budget(
        len(questions),
        slide_count=slide_count,
    )
    package_count = min(MAX_CONTEXT_SLOTS, len(selected_tasks))
    packages: list[list[dict[str, object]]] = [[] for _ in range(package_count)]
    for index, task in enumerate(selected_tasks):
        if not isinstance(task, dict):
            raise RuntimeError("research-build selected task must be an object")
        packages[index % package_count].append(task)

    receipts: list[dict[str, object]] = []
    for index, tasks in enumerate(packages, start=1):
        dispatch_id = f"research-{index:02d}"
        work_mode = "main" if index == 1 else "delegated"
        compiled_tasks: list[dict[str, object]] = []
        assigned_question_count = 0
        for task in tasks:
            task_id = str(task.get("task_id"))
            question_ids = task.get("question_ids")
            if not nonempty_text(task_id) or not isinstance(question_ids, list):
                raise RuntimeError("research-build selected task is incomplete")
            work_dir = (
                project
                / "analysis"
                / "context-orchestration"
                / "member-work"
                / task_id
            )
            work_dir.mkdir(parents=True, exist_ok=True)
            compiled_task = dict(task)
            compiled_task["questions"] = [
                questions[str(question_id)]
                for question_id in question_ids
                if str(question_id) in questions
            ]
            if len(compiled_task["questions"]) != len(question_ids):
                raise RuntimeError(f"research-build task {task_id} references unknown questions")
            assigned_question_count += len(compiled_task["questions"])
            compiled_task["output_root"] = str(work_dir)
            compiled_task["required_outputs"] = {
                "research": str(work_dir / "research.md"),
                "facts": str(work_dir / "facts.json"),
                "sources": str(work_dir / "sources.json"),
            }
            compiled_task["output_contract"] = {
                "research.md": {
                    "required_question_references": [str(item) for item in question_ids],
                    "source_reference_rule": (
                        "cite the source_key values used by each conclusion"
                    ),
                },
                "facts.json": {
                    "schema": CONTEXT_MEMBER_FACTS_SCHEMA,
                    "root_keys": ["schema", "task_id", "facts"],
                    "fact_required_keys": [
                        "fact_key",
                        "claim",
                        "question_ids",
                        "source_keys",
                    ],
                },
                "sources.json": {
                    "schema": CONTEXT_MEMBER_SOURCES_SCHEMA,
                    "root_keys": ["schema", "task_id", "sources"],
                    "source_required_keys": [
                        "source_key",
                        "title",
                        "url_or_file",
                    ],
                },
            }
            compiled_task["stop_conditions"] = [
                "every assigned question satisfies its completion_criteria",
                "every critical question has at least one traceable source-backed fact",
                "each conclusion has a traceable source and an explicit limitation if qualified",
                "no unresolved critical contradiction remains",
                "do not broaden the subject after the assigned questions are answered",
                "source, fact, operation, and time limits are safety ceilings, never completion targets",
                "stop immediately when any time, source, fact, or external-operation cap is reached",
                "on budget exhaustion, return available evidence and name unanswered supporting questions instead of failing",
            ]
            compiled_tasks.append(compiled_task)
        dispatch_path = dispatch_dir / f"{dispatch_id}.dispatch.json"
        research_instruction = (
            f"Execute only the bounded Context research tasks in {dispatch_path}. "
            + (
                "Use the current task context without taking over another dispatch. Read "
                if work_mode == "main"
                else "This work item has no parent-history dependency. Read "
            )
            + f"exactly these two files: {dispatch_path} and {route_path}. Then use "
            "each task's declared skill_id and questions. Write the three "
            "required_outputs for every task and stop as soon as its stop_conditions "
            "are satisfied. Deliver only source ledgers, fact candidates, "
            "conflicts/gaps, and brief assigned-question conclusions. Write each "
            "artifact directly to its declared absolute required_output, one artifact "
            "at a time; use valid JSON literals for JSON outputs. Do not create "
            "temporary writer scripts, combined multi-artifact generators, or "
            "alternate output paths. Do not create or inspect Goals, delegate this "
            "work item further, explore unrelated Skills or references, build output "
            "infrastructure, draft a complete report or Storyboard, "
            "merge/deduplicate/grade the final Context package, edit route artifacts, "
            "or reconstruct PPT Skill paths. The dispatch research_budget is binding: "
            "stop normally as soon as every critical question has a traceable fact, its "
            "completion criteria are substantively addressed, and no critical contradiction "
            "remains. Do not research toward a time, source, fact, or operation quota; those "
            "values are safety ceilings only. Stop when the first ceiling is reached. "
            "Budget exhaustion is not task failure: write all three outputs with the "
            "available evidence and name any unanswered supporting question in research.md. "
            "Only one unanswered critical question may use the single declared extension; "
            "after that extension, stop and report the exact critical gap."
        )
        payload = {
            "schema": CONTEXT_DISPATCH_SCHEMA,
            "dispatch_id": dispatch_id,
            "work_mode": work_mode,
            "work_instruction": research_instruction,
            "tasks": compiled_tasks,
            "research_budget": {
                "deck": deck_research_budget,
                "agent": {
                    "target_seconds": deck_research_budget["target_seconds"],
                    "hard_seconds": deck_research_budget["hard_seconds"],
                    "single_critical_extension_seconds": 120,
                    "max_external_operations": deck_research_budget[
                        "max_external_operations_per_agent"
                    ],
                    "max_sources": min(8, deck_research_budget["source_range"][1]),
                    "min_facts": 0,
                    "max_facts": min(15, max(3, assigned_question_count * 3)),
                    "normal_stop_condition": "critical-question-evidence-sufficient",
                    "stop_on_first_reached_limit": True,
                    "deliver_available_evidence_on_budget_exhaustion": True,
                    "extension_requires_unanswered_critical_question": True,
                },
            },
        }
        write_json_atomic(dispatch_path, payload)
        receipt: dict[str, object] = {
            "dispatch_id": dispatch_id,
            "work_mode": work_mode,
            "dispatch_path": str(dispatch_path),
            "dispatch_sha256": sha256_file(dispatch_path),
            "task_ids": [str(task["task_id"]) for task in compiled_tasks],
            "research_budget": payload["research_budget"],
        }
        receipts.append(receipt)
    return receipts


def research_build_deck_budget(
    question_count: int,
    *,
    slide_count: int | None = None,
) -> dict[str, object]:
    """Bound specialist research by canonical questions, never by output pages.

    The ranges have a zero lower bound intentionally: they are runaway safety
    ceilings, not quotas that research should try to fill.
    """
    if not isinstance(question_count, int) or question_count <= 0:
        raise ValueError("question_count must be a positive integer")
    if slide_count is not None and (
        not isinstance(slide_count, int) or slide_count <= 0
    ):
        raise ValueError("slide_count must be a positive integer when provided")
    if question_count <= 2:
        target_seconds, hard_seconds = 120, 180
        source_range, fact_range = [0, 6], [0, 10]
        max_external_operations = 8
    elif question_count <= 4:
        target_seconds, hard_seconds = 180, 300
        source_range, fact_range = [0, 10], [0, 18]
        max_external_operations = 10
    else:
        target_seconds, hard_seconds = 360, 480
        source_range, fact_range = [0, 16], [0, 30]
        max_external_operations = 12
    return {
        "slide_count": slide_count,
        "question_count": question_count,
        "target_seconds": target_seconds,
        "hard_seconds": hard_seconds,
        "single_critical_extension_seconds": 120,
        "source_range": source_range,
        "fact_range": fact_range,
        "facts_per_question_range": [0, 3],
        "max_external_operations_per_agent": max_external_operations,
        "max_work_items": MAX_CONTEXT_SLOTS,
        "normal_stop_condition": "critical-question-evidence-sufficient",
        "budget_semantics": "safety-ceilings-not-completion-targets",
        "stop_on_first_reached_limit": True,
        "budget_exhaustion_is_failure": False,
    }


def first_nonempty_text(*values: object) -> str | None:
    for value in values:
        if nonempty_text(value):
            return str(value).strip()
    return None


def unique_text_items(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return list(
        dict.fromkeys(str(item).strip() for item in value if nonempty_text(item))
    )


def compile_semantic_slide(
    raw: dict[str, object],
    *,
    index: int,
    density: object,
    usable_fact_ids: set[str],
    spec: dict[str, Any] | None = None,
) -> tuple[dict[str, object], bool]:
    """Fill mechanical planning fields without choosing page meaning or geometry."""
    title = first_nonempty_text(raw.get("title"), raw.get("headline"), raw.get("conclusion"))
    if title is None:
        raise ValueError(f"planning slides[{index - 1}] needs title")
    key_message = first_nonempty_text(
        raw.get("key_message"), raw.get("conclusion"), raw.get("message")
    )
    if key_message is None:
        raise ValueError(f"planning slides[{index - 1}] needs model-authored key_message")
    page_necessity = first_nonempty_text(
        raw.get("page_necessity"),
        raw.get("purpose"),
        raw.get("page_task"),
    )
    if page_necessity is None:
        raise ValueError(f"planning slides[{index - 1}] needs model-authored page_necessity")
    role_value = first_nonempty_text(raw.get("role"))
    if role_value is None:
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored role from the canonical values: "
            + ", ".join(CANONICAL_PAGE_ROLES)
        )
    visual_plan = first_nonempty_text(
        raw.get("visual_or_data_plan"), raw.get("composition")
    )
    if visual_plan is None:
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored visual_or_data_plan"
        )
    page_rhythm = raw.get("page_rhythm")
    if page_rhythm not in {"anchor", "dense", "breathing"}:
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored page_rhythm"
        )
    transition = first_nonempty_text(raw.get("transition_to_next"))
    if transition is None:
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored transition_to_next"
        )
    role = canonical_page_role(role_value)
    if role not in CANONICAL_PAGE_ROLES:
        raise ValueError(
            f"planning slides[{index - 1}] role must be one of: "
            + ", ".join(CANONICAL_PAGE_ROLES)
        )
    structural = role in STRUCTURAL_ROLES
    slide: dict[str, object] = {
        "slide_number": index,
        "role": role,
        "title": title,
        "key_message": str(key_message),
        "page_necessity": str(page_necessity),
        "content_blocks": raw.get("content_blocks", []),
        "financial_visual_type": raw.get("financial_visual_type"),
        "data_binding": raw.get("data_binding"),
        "layout_prototype": raw.get("layout_prototype"),
        "template_layout_binding": raw.get("template_layout_binding"),
        "density_target": raw.get("density_target", density),
        "speaker_note_points": [],
        "transition_to_next": transition,
        "page_rhythm": page_rhythm,
        "visual_or_data_plan": visual_plan,
    }
    if structural:
        slide["supporting_fact_ids"] = unique_text_items(
            raw.get("supporting_fact_ids")
        )
        return slide, True

    primary_value = raw.get("primary_evidence")
    if not isinstance(primary_value, dict):
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored primary_evidence"
        )
    primary = dict(primary_value)
    primary_ids = unique_text_items(
        primary.get("fact_ids")
    )
    carrier = first_nonempty_text(primary.get("carrier"))
    if not primary_ids or carrier is None:
        raise ValueError(
            f"planning slides[{index - 1}] primary_evidence needs model-authored carrier and fact_ids"
        )
    supports_value = raw.get("supporting_evidence")
    if not isinstance(supports_value, list):
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored supporting_evidence"
        )
    supports: list[dict[str, object]] = []
    assigned_fact_ids = set(primary_ids)
    for support_index, value in enumerate(supports_value, start=1):
        if not isinstance(value, dict):
            raise ValueError(
                f"planning slides[{index - 1}] supporting_evidence[{support_index - 1}] must be an object"
            )
        support = dict(value)
        support["region"] = first_nonempty_text(
            support.get("region"), support.get("label"), f"support-{support_index:02d}"
        )
        support_fact_ids = [
            fact_id
            for fact_id in unique_text_items(support.get("fact_ids"))
            if fact_id not in assigned_fact_ids
        ]
        assigned_fact_ids.update(support_fact_ids)
        if not support_fact_ids:
            continue
        support["fact_ids"] = support_fact_ids
        supports.append(support)
    hierarchy_fact_ids = [
        *primary_ids,
        *[
            fact_id
            for support in supports
            for fact_id in unique_text_items(support.get("fact_ids"))
        ],
    ]
    all_fact_ids = hierarchy_fact_ids
    unknown = [fact_id for fact_id in all_fact_ids if fact_id not in usable_fact_ids]
    if unknown:
        raise ValueError(
            f"planning slides[{index - 1}] references unusable fact_ids: {unknown}"
        )
    primary["carrier"] = carrier
    primary["fact_ids"] = primary_ids
    page_fact_ids = list(
        dict.fromkeys(
            [
                *primary_ids,
                *[
                    fact_id
                    for support in supports
                    for fact_id in unique_text_items(support.get("fact_ids"))
                ],
            ]
        )
    )
    content_value = raw.get("content_surface")
    if not isinstance(content_value, dict):
        raise ValueError(
            f"planning slides[{index - 1}] needs model-authored content_surface"
        )
    content = dict(content_value)
    evidence_blocks = content.get("evidence_blocks")
    if not isinstance(evidence_blocks, list) or not evidence_blocks:
        raise ValueError(
            f"planning slides[{index - 1}] content_surface.evidence_blocks must be model-authored"
        )
    numeric_anchors = content.get("numeric_anchors")
    if not isinstance(numeric_anchors, list) and not nonempty_text(
        content.get("numeric_anchor_exception")
    ):
        raise ValueError(
            f"planning slides[{index - 1}] content_surface needs model-authored numeric_anchors or exception"
        )
    for field in (
        "logic_line",
        "claim",
        "so_what",
        "takeaway",
        "layout_rationale",
        "composition_signature",
    ):
        if not nonempty_text(content.get(field)):
            raise ValueError(
                f"planning slides[{index - 1}] content_surface.{field} must be model-authored"
            )
    content.update(
        {
            "evidence_blocks": evidence_blocks,
            "numeric_anchors": numeric_anchors,
        }
    )
    density_budget_value = raw.get("density_budget")
    density_budget = (
        dict(density_budget_value) if isinstance(density_budget_value, dict) else {}
    )
    if density == "finance-dense":
        profile, minimum, _ = resolve_density_policy(spec, {**slide, "density_budget": density_budget})
        minimum = max(3, minimum)  # Preserve the existing default floor for other profiles.
        density_budget.setdefault("effective_body_chars_hard_min", 300)
        density_budget.setdefault("effective_body_chars_target_min", 420)
        density_budget.setdefault("effective_body_chars_target_max", 760)
        density_budget.setdefault("density_profile", profile)
        density_budget.setdefault("quantitative_facts_min", minimum)
        density_budget.setdefault("quantitative_fact_ids", page_fact_ids[:minimum])
    slide.update(
        {
            "supporting_fact_ids": page_fact_ids,
            "content_surface": content,
            "primary_evidence": primary,
            "supporting_evidence": supports,
            "density_budget": density_budget,
            "visual_or_data_plan": first_nonempty_text(
                raw.get("visual_or_data_plan"), raw.get("composition")
            ),
            "source_display": first_nonempty_text(
                raw.get("source_display"),
                "页脚短来源，完整来源保留在证据台账",
            ),
        }
    )
    return slide, False


def run_project_gate(script: Path, project: Path, label: str) -> dict[str, object]:
    """Run one existing deterministic gate and return its JSON response."""
    process = PROCESS.run(
        [sys.executable, str(script), str(project), "--json"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        category="validator",
        label=label,
        receipt_dir=project / "analysis" / "process-timeouts",
    )
    try:
        payload = json.loads(process.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"{label} did not return JSON: {process.stdout[-2000:]}") from exc
    if process.returncode != 0 or payload.get("status") != "passed":
        failures = payload.get("failures")
        detail = " | ".join(str(item) for item in failures[:8]) if isinstance(failures, list) else process.stdout[-2000:]
        raise RuntimeError(f"{label} failed: {detail}")
    return payload


def create_contract_template(
    workflow_route: str,
    slide_count: int,
    speaker_notes: str,
) -> dict[str, object]:
    """Return the small semantic input edited by the Agent before compilation."""
    return {
        "schema": CREATE_CONTRACT_SCHEMA,
        "field_contract": {
            "compiler_owned": [
                "schema",
                "workflow_route",
                "slides",
                "speaker_notes",
                "interaction_mode",
                "template_adherence",
                "recommendation_rationales.template_adherence",
            ],
            "required_text": [
                "user_request",
                "scenario",
                "core_request",
                "visual_style",
            ],
            "material_policy": {
                "transformation_scope": ["faithful", "restructure", "expand"],
                "external_research": ["prohibited", "allowed", "required"],
            },
            "consumption_mode": ["readable", "spoken", "balanced"],
            "information_density": [
                "finance-dense",
                "standard",
                "roadshow-lean",
                "custom",
            ],
            "template_invariants": {
                "information_density": (
                    "derive from the user request, fixed slide count, material richness, "
                    "and consumption mode; template presence or template whitespace must "
                    "not raise or lower the recommendation"
                ),
            },
            "image_policy": sorted(IMAGE_POLICIES),
            "recommendation_rationale_keys": list(
                MODEL_CREATE_RECOMMENDATION_FIELDS
            ),
            "material_inventory_item": {
                "required_text": [
                    "display_name",
                    "reference",
                    "format",
                    "role_basis",
                ],
                "role": [
                    "content-source",
                    "template",
                    "brand-asset",
                    "historical-reference",
                    "unclassified",
                ],
                "readability": ["readable", "unsupported", "missing"],
                "supports_topics": "array of model-authored non-empty text",
            },
            "preliminary_context": {
                "audience": "null or model-authored non-empty text",
                "decision_or_action": "null or model-authored non-empty text",
                "material_richness": ["sufficient", "partial", "insufficient"],
                "recognized_topics": "array of model-authored non-empty text",
                "gaps": "array of preliminary_gap_item objects, never strings",
            },
            "preliminary_gap_item": {
                "required_text": ["gap", "reason"],
                "criticality": ["critical", "supporting"],
                "resolution_owner": ["background", "user"],
            },
            "confirmation": {
                "direct-create": None,
                "full-create": {
                    "source": ["catalyst-front-door", "chat-fallback"],
                    "confirmed_at": "ISO-8601 timestamp with timezone",
                },
            },
            "enum_normalization": "case, spaces, and underscores normalize lexically",
        },
        "workflow_route": workflow_route,
        "slides": slide_count,
        "speaker_notes": speaker_notes,
        "interaction_mode": "chat-fallback",
        "user_request": "",
        "scenario": "",
        "core_request": "",
        "material_policy": {
            "transformation_scope": "restructure",
            "external_research": "allowed",
        },
        "consumption_mode": "balanced",
        "information_density": "standard",
        "visual_style": "professional-finance",
        "image_policy": "mixed",
        "material_inventory": [],
        "preliminary_context": {
            "audience": None,
            "decision_or_action": None,
            "material_richness": "insufficient",
            "recognized_topics": [],
            "gaps": [],
        },
        "recommendation_rationales": {
            field: "" for field in MODEL_CREATE_RECOMMENDATION_FIELDS
        },
        "open_decisions": [],
        "confirmation": (
            None
            if workflow_route == "direct-create"
            else {"source": "chat-fallback", "confirmed_at": ""}
        ),
    }


def bootstrap_doctor_snapshot() -> dict[str, object]:
    """Read the qualified Doctor receipt injected by the public Engine router."""
    raw = os.environ.get(BOOTSTRAP_DOCTOR_ENV)
    if not raw:
        raise RuntimeError(
            "bootstrap-create must run through catalyst_ppt_engine.py so Doctor runs once"
        )
    try:
        snapshot = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError("bootstrap-create Doctor receipt is invalid") from exc
    expected = {
        "status": "passed",
        "core_ready": True,
        "core_qualified": True,
    }
    if not isinstance(snapshot, dict) or any(
        snapshot.get(key) != value for key, value in expected.items()
    ):
        raise RuntimeError("bootstrap-create Doctor receipt is not qualified")
    return snapshot


def is_url(value: str) -> bool:
    """Return whether a string looks like an HTTP(S) URL."""
    parsed = urlparse(value)
    return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


def sanitize_name(value: str) -> str:
    """Sanitize a user-facing name into a filesystem-safe token."""
    safe = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in value.strip())
    safe = safe.strip("._")
    while "__" in safe:
        safe = safe.replace("__", "_")
    return safe[:120] or "source"


def derive_url_basename(url: str) -> str:
    """Derive a stable base filename from a URL."""
    parsed = urlparse(url)
    parts = [sanitize_name(parsed.netloc)]
    if parsed.path and parsed.path != "/":
        path_part = sanitize_name(parsed.path.strip("/").replace("/", "_"))
        if path_part:
            parts.append(path_part)
    return "_".join(part for part in parts if part) or "web_source"


def is_within_path(path: Path, parent: Path) -> bool:
    """Return whether `path` resolves inside `parent`."""
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


class ProjectManager:
    """Create, inspect, validate, and populate project folders."""

    CANVAS_FORMATS = CANVAS_FORMATS

    def __init__(self, base_dir: str | Path | None = None) -> None:
        self.base_dir = Path(base_dir) if base_dir is not None else Path.cwd() / "projects"

    def scaffold_artifact(self, project_path: str, artifact: str) -> str:
        """Delegate deterministic Markdown scaffold rendering."""
        return scaffold_project_artifact(Path(project_path), artifact)

    def init_project(
        self,
        project_name: str,
        canvas_format: str = "ppt169",
        base_dir: str | None = None,
        *,
        emit_summary: bool = True,
    ) -> str:
        base_path = Path(base_dir) if base_dir else self.base_dir

        normalized_format = normalize_canvas_format(canvas_format)
        if normalized_format not in self.CANVAS_FORMATS:
            available = ", ".join(sorted(self.CANVAS_FORMATS.keys()))
            raise ValueError(
                f"Unsupported canvas format: {canvas_format} "
                f"(available: {available}; common alias: xhs -> xiaohongshu)"
            )

        date_str = datetime.now().strftime("%Y%m%d")
        # A name already carrying a `_<format>_<YYYYMMDD>` suffix (e.g. a full
        # project dir name pasted back into init) is used as-is — re-appending
        # would produce `name_ppt169_20260101_ppt169_20260102`.
        if re.search(rf"_{re.escape(normalized_format)}_\d{{8}}$", project_name):
            project_dir_name = project_name
        else:
            project_dir_name = f"{project_name}_{normalized_format}_{date_str}"
        project_path = base_path / project_dir_name

        if project_path.exists():
            raise FileExistsError(f"Project directory already exists: {project_path}")

        for rel_path in (
            "svg_output",
            "svg_final",
            "images",
            "icons",
            "notes",
            "templates",
            "live_preview",
            SOURCE_DIRNAME,
            "analysis",
            "exports",
        ):
            (project_path / rel_path).mkdir(parents=True, exist_ok=True)

        canvas = resolve_project_canvas(
            project_path,
            fallback_format=normalized_format,
        )
        readme_path = project_path / "README.md"
        readme_path.write_text(
            (
                f"# {project_name}\n\n"
                f"- Canvas: {canvas.format_label} ({canvas.viewbox})\n"
                f"- Canvas authority: {canvas.source}\n"
                f"- Fallback format: {normalized_format}\n"
                f"- Created: {date_str}\n\n"
                "## Directories\n\n"
                "- `svg_output/`: raw SVG output\n"
                "- `svg_final/`: self-contained SVG visual preview; may be inserted manually as an SVG image, but PowerPoint Convert to Shape is unsupported\n"
                "- `images/`: runtime image pool; converter assets keep their original short filenames when possible\n"
                "- `icons/`: project icon set — selected library icons copied in (via icon_sync.py) plus any custom icons you add; embedded from here at export\n"
                "- `notes/`: speaker notes\n"
                "- `templates/`: project templates\n"
                "- `live_preview/`: browser preview runtime files and history (lock.json, server.log, edits.jsonl, annotations.jsonl)\n"
                "- `sources/`: source materials and normalized markdown\n"
                "- `analysis/`: machine-extracted intermediate analysis (PPTX intake, image_analysis.csv) — the pipeline's canonical must-read source/asset facts\n"
                "- `exports/`: native DrawingML pptx (timestamped); `_native_charts_tables.pptx` name with `--native-charts-and-tables`, `_narrated.pptx` name when narration audio is embedded\n"
                "- `backup/<timestamp>/`: svg_output/ archive (always written in default-flow mode; safe to delete old timestamps)\n"
            ),
            encoding="utf-8",
        )

        if emit_summary:
            print(f"Project created: {project_path}")
            print(f"Canvas: {canvas.format_label} ({canvas.source})")
        return str(project_path)

    def bootstrap_create(
        self,
        project_name: str,
        workflow_route: str,
        slide_count: int,
        canvas_format: str = "ppt169",
        base_dir: str | None = None,
        speaker_notes: str = "disabled",
        doctor: dict[str, object] | None = None,
    ) -> dict[str, object]:
        """Atomically create the deterministic project surface for a create route."""
        if workflow_route not in {"direct-create", "full-create"}:
            raise ValueError(f"Unsupported workflow route: {workflow_route}")
        if not isinstance(slide_count, int) or slide_count <= 0:
            raise ValueError("slide_count must be a positive integer")
        expected_route = "direct-create" if slide_count <= 4 else "full-create"
        if workflow_route != expected_route:
            raise ValueError(
                f"slide_count {slide_count} requires workflow route {expected_route}"
            )
        if speaker_notes not in {"disabled", "requested"}:
            raise ValueError(f"Unsupported speaker notes mode: {speaker_notes}")
        normalized_format = normalize_canvas_format(canvas_format)
        base_path = (Path(base_dir) if base_dir else self.base_dir).resolve()
        matching_projects: list[Path] = []
        if base_path.is_dir():
            for candidate in sorted(path for path in base_path.iterdir() if path.is_dir()):
                contract_path = candidate / "analysis" / "create_contract.json"
                if not contract_path.is_file():
                    continue
                try:
                    existing_contract = json.loads(contract_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if (
                    isinstance(existing_contract, dict)
                    and existing_contract.get("schema") == CREATE_CONTRACT_SCHEMA
                    and existing_contract.get("workflow_route") == workflow_route
                    and existing_contract.get("slides") == slide_count
                    and existing_contract.get("speaker_notes") == speaker_notes
                    and f"_{normalized_format}_" in candidate.name
                ):
                    matching_projects.append(candidate.resolve())
        if len(matching_projects) > 1:
            raise RuntimeError(
                "multiple matching active PPT create projects exist in the task directory: "
                + ", ".join(str(path) for path in matching_projects)
            )
        if matching_projects:
            project_path = matching_projects[0]
            artifacts = {
                "design_spec": project_path / "design_spec.md",
                "spec_lock": project_path / "spec_lock.md",
                "create_contract": project_path / "analysis" / "create_contract.json",
                "context_contract": project_path / "analysis" / "context_contract.json",
                "context_package_contract": (
                    project_path / "analysis" / "context_package_contract.json"
                ),
                "planning_semantic_input": project_path / PLANNING_SEMANTIC_INPUT_PATH,
                "workflow_timing": project_path / "analysis" / "workflow_timing.json",
            }
            missing = [name for name, path in artifacts.items() if not path.is_file()]
            if missing:
                raise RuntimeError(
                    f"matching PPT create project is incomplete ({project_path}); "
                    f"missing bootstrap artifacts: {missing}"
                )
            return {
                "schema_version": 1,
                "status": "ready-for-contract",
                "existing": True,
                "workflow_route": workflow_route,
                "slides": slide_count,
                "speaker_notes": speaker_notes,
                "project": str(project_path),
                "doctor": {
                    "status": "not-run",
                    "reason": "matching-project-reused",
                },
                "artifacts": {name: str(path) for name, path in artifacts.items()},
            }

        doctor_snapshot = doctor or bootstrap_doctor_snapshot()
        project_path: Path | None = None
        created_project = False
        try:
            project_path = Path(
                self.init_project(
                    project_name,
                    canvas_format,
                    base_dir=base_dir,
                    emit_summary=False,
                )
            ).resolve()
            created_project = True
            design_spec = Path(
                self.scaffold_artifact(str(project_path), "design_spec")
            ).resolve()
            spec_lock = Path(
                self.scaffold_artifact(str(project_path), "spec_lock")
            ).resolve()
            create_contract = project_path / "analysis" / "create_contract.json"
            write_json_exclusive(
                create_contract,
                create_contract_template(
                    workflow_route,
                    slide_count,
                    speaker_notes,
                ),
            )
            context_contract = project_path / "analysis" / "context_contract.json"
            context_package_contract = (
                project_path / "analysis" / "context_package_contract.json"
            )
            planning_semantic_input = project_path / PLANNING_SEMANTIC_INPUT_PATH
            write_json_exclusive(context_contract, context_contract_template())
            write_json_exclusive(
                context_package_contract,
                context_package_contract_template(),
            )
            write_json_exclusive(planning_semantic_input, {})
            timing = PROCESS.run(
                [
                    sys.executable,
                    str(WORKFLOW_TIMING_SCRIPT),
                    str(project_path),
                    "create",
                    "intake",
                    "start",
                    "--json",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                category="validator",
                label="workflow-timing-intake-start",
                receipt_dir=project_path / "analysis" / "process-timeouts",
            )
            if timing.returncode != 0:
                raise RuntimeError(
                    "failed to start Intake timing: " + timing.stdout.strip()
                )
            timing_result = json.loads(timing.stdout)
            timing_path = project_path / "analysis" / "workflow_timing.json"
            if timing_result.get("status") != "started" or not timing_path.is_file():
                raise RuntimeError("Intake timing did not produce a valid start receipt")
        except Exception:
            if created_project and project_path is not None and project_path.is_dir():
                shutil.rmtree(project_path)
            raise
        return {
            "schema_version": 1,
            "status": "ready-for-contract",
            "existing": False,
            "workflow_route": workflow_route,
            "slides": slide_count,
            "speaker_notes": speaker_notes,
            "project": str(project_path),
            "doctor": doctor_snapshot,
            "artifacts": {
                "design_spec": str(design_spec),
                "spec_lock": str(spec_lock),
                "create_contract": str(create_contract),
                "context_contract": str(context_contract),
                "context_package_contract": str(context_package_contract),
                "planning_semantic_input": str(planning_semantic_input),
                "workflow_timing": str(timing_path),
            },
        }

    def compile_create_contract(self, project_path: str | Path) -> dict[str, object]:
        """Compile one small semantic contract into the two canonical create files."""
        project = Path(project_path).resolve()
        contract_path = project / "analysis" / "create_contract.json"
        receipt_path = project / "analysis" / "create_contract_receipt.json"
        intake_path = project / "intake_assessment.json"
        spec_path = project / "presentation_spec.json"
        intake_report_path = project / "analysis" / "intake_guidance_report.json"
        preference_report_path = (
            project / "analysis" / "preference_confirmation_report.json"
        )

        if not contract_path.is_file():
            raise FileNotFoundError(f"create contract is missing: {contract_path}")
        try:
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise ValueError(f"create contract is invalid JSON: {exc}") from exc
        if not isinstance(contract, dict):
            raise ValueError("create contract root must be an object")

        if receipt_path.is_file():
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            expected = {
                "contract_sha256": sha256_file(contract_path),
                "intake_assessment_sha256": (
                    sha256_file(intake_path) if intake_path.is_file() else None
                ),
                "presentation_spec_sha256": (
                    sha256_file(spec_path) if spec_path.is_file() else None
                ),
            }
            if (
                receipt.get("schema") == CREATE_CONTRACT_RECEIPT_SCHEMA
                and all(receipt.get(key) == value for key, value in expected.items())
            ):
                return {
                    "schema": CREATE_CONTRACT_RECEIPT_SCHEMA,
                    "status": "ready-for-context",
                    "existing": True,
                    "project": str(project),
                    "receipt": str(receipt_path),
                }
            raise RuntimeError(
                "create contract was already compiled and its bound artifacts changed"
            )

        if intake_path.exists() or spec_path.exists():
            raise RuntimeError(
                "compile-create-contract refuses to overwrite hand-authored intake/spec"
            )
        if contract.get("schema") != CREATE_CONTRACT_SCHEMA:
            raise ValueError(f"create contract schema must be {CREATE_CONTRACT_SCHEMA}")

        route = contract.get("workflow_route")
        slides = contract.get("slides")
        speaker_notes = contract.get("speaker_notes")
        if route not in {"direct-create", "full-create"}:
            raise ValueError("workflow_route must be direct-create or full-create")
        if not isinstance(slides, int) or slides <= 0:
            raise ValueError("slides must be a positive integer")
        expected_route = "direct-create" if slides <= 4 else "full-create"
        if route != expected_route:
            raise ValueError(f"slides {slides} requires workflow_route {expected_route}")
        if speaker_notes not in {"disabled", "requested"}:
            raise ValueError("speaker_notes must be disabled or requested")
        for field in ("user_request", "scenario", "core_request", "visual_style"):
            if not nonempty_text(contract.get(field)):
                raise ValueError(f"{field} must be non-empty text")

        length = {"mode": "fixed", "slides": slides}
        image_policy = normalize_image_policy(contract.get("image_policy"))
        template_adherence = create_template_adherence(project)
        recommendations = {
            "scenario": contract["scenario"],
            "core_request": contract["core_request"],
            "material_policy": contract.get("material_policy"),
            "length": length,
            "consumption_mode": contract.get("consumption_mode"),
            "information_density": contract.get("information_density"),
            "template_adherence": template_adherence,
            "visual_style": contract["visual_style"],
            "image_policy": image_policy,
        }
        rationales = contract.get("recommendation_rationales")
        if not isinstance(rationales, dict):
            raise ValueError("recommendation_rationales must be an object")
        allowed_rationale_fields = set(CREATE_RECOMMENDATION_FIELDS)
        if not set(MODEL_CREATE_RECOMMENDATION_FIELDS).issubset(rationales) or (
            set(rationales) - allowed_rationale_fields
        ):
            raise ValueError(
                "recommendation_rationales must contain every model-owned field"
            )
        if any(
            not nonempty_text(rationales.get(field))
            for field in MODEL_CREATE_RECOMMENDATION_FIELDS
        ):
            raise ValueError(
                "model-owned recommendation_rationales must be non-empty text"
            )
        recommendation_rationales = {
            field: str(rationales[field]).strip()
            for field in MODEL_CREATE_RECOMMENDATION_FIELDS
        }
        recommendation_rationales["template_adherence"] = (
            "任务输入包含模板；新建主链保留原生 Theme/Master/Layout，"
            "并在内容区重新组织页面。"
            if template_adherence == "brand-recompose"
            else "任务输入不包含模板；新建主链不应用模板继承。"
        )

        materials = contract.get("material_inventory", [])
        if not isinstance(materials, list):
            raise ValueError("material_inventory must be an array")
        material_inventory: list[dict[str, object]] = []
        for index, item in enumerate(materials, start=1):
            if not isinstance(item, dict):
                raise ValueError(f"material_inventory[{index - 1}] must be an object")
            for field in ("display_name", "reference", "format", "role_basis"):
                if not nonempty_text(item.get(field)):
                    raise ValueError(
                        f"material_inventory[{index - 1}].{field} must be model-authored text"
                    )
            if item.get("role") not in {
                "content-source",
                "template",
                "brand-asset",
                "historical-reference",
                "unclassified",
            }:
                raise ValueError(f"material_inventory[{index - 1}].role is invalid")
            if item.get("readability") not in {"readable", "unsupported", "missing"}:
                raise ValueError(
                    f"material_inventory[{index - 1}].readability is invalid"
                )
            if not isinstance(item.get("supports_topics"), list) or any(
                not nonempty_text(topic) for topic in item["supports_topics"]
            ):
                raise ValueError(
                    f"material_inventory[{index - 1}].supports_topics must be a text array"
                )
            normalized = dict(item)
            normalized.setdefault("material_id", f"M{index:02d}")
            material_inventory.append(normalized)

        preliminary_context = normalize_preliminary_context(
            contract.get("preliminary_context")
        )
        preliminary_context["inferred_scenario"] = contract["scenario"]
        preliminary_context["inferred_core_request"] = contract["core_request"]

        intake = {
            "schema_version": 1,
            "interaction_mode": contract.get("interaction_mode", "chat-fallback"),
            "prepared_at": datetime.now().astimezone().isoformat(),
            "user_request": contract["user_request"],
            "pre_confirmation_research_performed": False,
            "material_inventory": material_inventory,
            "preliminary_context": preliminary_context,
            "recommendations": recommendations,
            "recommendation_rationales": recommendation_rationales,
            "blocking_questions": [],
            "status": "ready-to-confirm",
            "guidance": {
                "accept_phrase": "按建议继续",
                "allow_partial_override": True,
                "max_blocking_questions": 3,
                "internal_terms_hidden": True,
            },
        }

        spec: dict[str, object] = {
            "schema_version": 1,
            **recommendations,
            "workflow_route": route,
            "speaker_notes": speaker_notes,
            "open_decisions": contract.get("open_decisions", []),
        }
        if route == "full-create":
            confirmation = contract.get("confirmation")
            if not isinstance(confirmation, dict):
                raise ValueError("full-create requires confirmation")
            spec["confirmation"] = {
                "status": "confirmed",
                "source": confirmation.get("source"),
                "confirmed_by": "user",
                "confirmed_at": confirmation.get("confirmed_at"),
                "confirmed_fields": list(CREATE_RECOMMENDATION_FIELDS),
            }

        created_paths = [
            intake_path,
            spec_path,
            intake_report_path,
            preference_report_path,
        ]
        try:
            write_json_atomic(intake_path, intake)
            intake_report = run_project_gate(
                INTAKE_GUIDANCE_SCRIPT,
                project,
                "intake guidance gate",
            )
            if route == "full-create" and spec["confirmation"]["source"] == "chat-fallback":
                spec["intake"] = {"assessment_sha256": sha256_file(intake_path)}
            write_json_atomic(spec_path, spec)
            preference_report = run_project_gate(
                PREFERENCE_GATE_SCRIPT,
                project,
                "preference confirmation gate",
            )
            timing = PROCESS.run(
                [
                    sys.executable,
                    str(WORKFLOW_TIMING_SCRIPT),
                    str(project),
                    "create",
                    "intake",
                    "complete",
                    "--json",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
                category="validator",
                label="workflow-timing-intake-complete",
                receipt_dir=project / "analysis" / "process-timeouts",
            )
            timing_result = json.loads(timing.stdout)
            if timing.returncode != 0 or timing_result.get("status") != "completed":
                raise RuntimeError(
                    "failed to complete Intake timing: " + timing.stdout[-2000:]
                )
            receipt = {
                "schema": CREATE_CONTRACT_RECEIPT_SCHEMA,
                "status": "ready-for-context",
                "workflow_route": route,
                "slides": slides,
                "contract": str(contract_path.relative_to(project)),
                "contract_sha256": sha256_file(contract_path),
                "intake_assessment_sha256": sha256_file(intake_path),
                "presentation_spec_sha256": sha256_file(spec_path),
                "intake_report_sha256": sha256_file(intake_report_path),
                "preference_report_sha256": sha256_file(preference_report_path),
                "intake_gate_status": intake_report["status"],
                "preference_gate_status": preference_report["status"],
            }
            write_json_atomic(receipt_path, receipt)
        except Exception:
            for path in (*created_paths, receipt_path):
                path.unlink(missing_ok=True)
            raise

        return {
            "schema": CREATE_CONTRACT_RECEIPT_SCHEMA,
            "status": "ready-for-context",
            "existing": False,
            "project": str(project),
            "receipt": str(receipt_path),
            "artifacts": {
                "intake_assessment": str(intake_path),
                "presentation_spec": str(spec_path),
                "intake_report": str(intake_report_path),
                "preference_report": str(preference_report_path),
            },
        }

    def apply_template_style_fallback(
        self,
        project_path: str | Path,
        approval: dict[str, object],
    ) -> dict[str, object]:
        """Apply one explicit, evidence-bound style-only fallback before Planning."""
        project = Path(project_path).resolve()
        expected_approval_fields = {
            "user_response",
            "presented_at",
            "user_response_received_at",
            "approval_fingerprint",
            "failure_evidence",
        }
        if not isinstance(approval, dict) or set(approval) != expected_approval_fields:
            raise ValueError(
                "template style fallback approval has an invalid field contract"
            )
        if not nonempty_text(approval.get("user_response")):
            raise ValueError("template style fallback requires a non-empty user response")
        fingerprint = approval.get("approval_fingerprint")
        if not isinstance(fingerprint, str) or re.fullmatch(r"[0-9a-f]{64}", fingerprint) is None:
            raise ValueError("template style fallback approval fingerprint is invalid")
        for field in ("presented_at", "user_response_received_at"):
            value = approval.get(field)
            if not nonempty_text(value):
                raise ValueError(f"template style fallback {field} is required")
            try:
                parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
            except ValueError as exc:
                raise ValueError(
                    f"template style fallback {field} must be ISO-8601"
                ) from exc
            if parsed.tzinfo is None:
                raise ValueError(
                    f"template style fallback {field} must include a timezone"
                )

        evidence = approval.get("failure_evidence")
        issues = evidence.get("issues") if isinstance(evidence, dict) else None
        files = evidence.get("files") if isinstance(evidence, dict) else None
        if (
            not isinstance(issues, list)
            or not issues
            or not all(nonempty_text(item) for item in issues)
            or not isinstance(files, list)
            or not files
        ):
            raise ValueError(
                "template style fallback requires non-empty typed failure evidence"
            )
        for index, item in enumerate(files):
            if not isinstance(item, dict) or set(item) != {"path", "sha256"}:
                raise ValueError(
                    f"template fallback failure_evidence.files[{index}] is invalid"
                )
            relative = Path(str(item["path"]))
            if relative.is_absolute():
                raise ValueError("template fallback evidence paths must be project-relative")
            path = (project / relative).resolve()
            try:
                path.relative_to(project)
            except ValueError as exc:
                raise ValueError("template fallback evidence path escapes project") from exc
            if not path.is_file() or item["sha256"] != sha256_file(path):
                raise ValueError(
                    f"template fallback failure evidence is missing or stale: {relative}"
                )

        intake_path = project / "intake_assessment.json"
        spec_path = project / "presentation_spec.json"
        intake_report_path = project / "analysis/intake_guidance_report.json"
        preference_report_path = (
            project / "analysis/preference_confirmation_report.json"
        )
        create_receipt_path = project / "analysis/create_contract_receipt.json"
        approval_path = project / "analysis/template_style_fallback_approval.json"
        required_paths = (intake_path, spec_path, create_receipt_path)
        if any(not path.is_file() for path in required_paths):
            raise RuntimeError(
                "template style fallback requires compiled canonical Create artifacts"
            )

        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        intake = json.loads(intake_path.read_text(encoding="utf-8"))
        create_receipt = json.loads(
            create_receipt_path.read_text(encoding="utf-8")
        )
        if not all(
            isinstance(value, dict) for value in (spec, intake, create_receipt)
        ):
            raise ValueError("canonical Create artifacts must be JSON objects")
        if approval_path.is_file():
            existing = json.loads(approval_path.read_text(encoding="utf-8"))
            if (
                isinstance(existing, dict)
                and existing.get("status") == "approved"
                and existing.get("approval_fingerprint") == fingerprint
                and spec.get("template_adherence") == "style-only"
            ):
                return {
                    "schema": TEMPLATE_STYLE_FALLBACK_APPROVAL_SCHEMA,
                    "status": "ready-for-context",
                    "existing": True,
                    "project": str(project),
                    "approval": str(approval_path),
                }
            raise RuntimeError("template style fallback was already compiled differently")
        if spec.get("template_adherence") != "brand-recompose":
            raise RuntimeError(
                "template style fallback requires current brand-recompose adherence"
            )
        recommendations = intake.get("recommendations")
        rationales = intake.get("recommendation_rationales")
        if (
            not isinstance(recommendations, dict)
            or recommendations.get("template_adherence") != "brand-recompose"
            or not isinstance(rationales, dict)
        ):
            raise RuntimeError(
                "template style fallback requires matching canonical intake state"
            )
        if any(
            path.exists()
            for path in (
                project / "analysis/planning_contract.json",
                project / "deck_plan.json",
            )
        ):
            raise RuntimeError(
                "template style fallback must be approved before Planning compilation"
            )

        managed_paths = (
            intake_path,
            spec_path,
            intake_report_path,
            preference_report_path,
            create_receipt_path,
            approval_path,
        )
        originals = {
            path: path.read_bytes() if path.is_file() else None
            for path in managed_paths
        }
        prior_hashes = {
            path.relative_to(project).as_posix(): sha256_file(path)
            for path in managed_paths
            if path.is_file()
        }
        try:
            recommendations["template_adherence"] = "style-only"
            rationales["template_adherence"] = (
                "原生模板能力门禁失败；用户明确批准仅提取视觉风格，"
                "不继承 Theme/Master/Layout 结构。"
            )
            write_json_atomic(intake_path, intake)
            intake_report = run_project_gate(
                INTAKE_GUIDANCE_SCRIPT,
                project,
                "template-style-fallback-intake-gate",
            )

            spec["template_adherence"] = "style-only"
            spec["template_fallback_approval"] = {
                "status": "approved",
                "source": "conversation",
                "approval_fingerprint": fingerprint,
                "user_response_received_at": approval[
                    "user_response_received_at"
                ],
                "receipt": "analysis/template_style_fallback_approval.json",
            }
            confirmation = spec.get("confirmation")
            if (
                isinstance(confirmation, dict)
                and confirmation.get("source") == "chat-fallback"
            ):
                spec["intake"] = {
                    "assessment_sha256": sha256_file(intake_path)
                }
            write_json_atomic(spec_path, spec)
            preference_report = run_project_gate(
                PREFERENCE_GATE_SCRIPT,
                project,
                "template-style-fallback-preference-gate",
            )

            create_receipt.update(
                {
                    "intake_assessment_sha256": sha256_file(intake_path),
                    "presentation_spec_sha256": sha256_file(spec_path),
                    "intake_report_sha256": sha256_file(intake_report_path),
                    "preference_report_sha256": sha256_file(
                        preference_report_path
                    ),
                    "intake_gate_status": intake_report["status"],
                    "preference_gate_status": preference_report["status"],
                }
            )
            write_json_atomic(create_receipt_path, create_receipt)
            approval_receipt = {
                "schema": TEMPLATE_STYLE_FALLBACK_APPROVAL_SCHEMA,
                "status": "approved",
                "approved_by": "user",
                "approval_source": "conversation",
                "approved_at": datetime.now().astimezone().isoformat(
                    timespec="seconds"
                ),
                "user_response": str(approval["user_response"]).strip(),
                "presented_at": approval["presented_at"],
                "user_response_received_at": approval[
                    "user_response_received_at"
                ],
                "approval_fingerprint": fingerprint,
                "failure_evidence": evidence,
                "previous_template_adherence": "brand-recompose",
                "template_adherence": "style-only",
                "previous_artifact_sha256": prior_hashes,
                "canonical_artifact_sha256": {
                    path.relative_to(project).as_posix(): sha256_file(path)
                    for path in (
                        intake_path,
                        spec_path,
                        intake_report_path,
                        preference_report_path,
                        create_receipt_path,
                    )
                },
            }
            write_json_atomic(approval_path, approval_receipt)
        except Exception:
            for path, payload in originals.items():
                if payload is None:
                    path.unlink(missing_ok=True)
                else:
                    write_bytes_atomic(path, payload)
            raise

        return {
            "schema": TEMPLATE_STYLE_FALLBACK_APPROVAL_SCHEMA,
            "status": "ready-for-context",
            "existing": False,
            "project": str(project),
            "approval": str(approval_path),
            "artifacts": {
                "intake_assessment": str(intake_path),
                "presentation_spec": str(spec_path),
                "create_contract_receipt": str(create_receipt_path),
            },
        }

    def compile_context_plan(self, project_path: str | Path) -> dict[str, object]:
        """Compile semantic topics and gaps into the canonical Context route inputs."""
        project = Path(project_path).resolve()
        contract_path = project / "analysis" / "context_contract.json"
        spec_path = project / "presentation_spec.json"
        intake_path = project / "intake_assessment.json"
        assessment_path = project / "context_assessment.json"
        research_path = project / "research_plan.json"
        route_path = (
            project / "analysis" / "context-orchestration" / "context_route_plan.json"
        )
        for path in (contract_path, spec_path, intake_path):
            if not path.is_file():
                raise FileNotFoundError(f"required Context input is missing: {path}")
        semantic_issues = context_plan_semantic_input_issues(project)
        if semantic_issues:
            raise ValueError(
                "context plan semantic input issues: " + " | ".join(semantic_issues)
            )
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        intake = json.loads(intake_path.read_text(encoding="utf-8"))
        if not isinstance(contract, dict) or contract.get("schema") != CONTEXT_CONTRACT_SCHEMA:
            raise ValueError(f"context contract schema must be {CONTEXT_CONTRACT_SCHEMA}")
        topics_value = contract.get("topics")
        if not isinstance(topics_value, list) or not topics_value:
            raise ValueError("context contract topics must be a non-empty array")
        topics: list[dict[str, object]] = []
        gaps: list[dict[str, object]] = []
        questions: list[dict[str, object]] = []
        allowed_gap_types = set(context_gap_types())
        gap_number = 0
        for topic_index, item in enumerate(topics_value, start=1):
            if not isinstance(item, dict) or not nonempty_text(item.get("topic")):
                raise ValueError(f"context topics[{topic_index - 1}] needs topic")
            topic_id = f"T{topic_index:02d}"
            criticality = canonical_enum(item.get("criticality", "critical"))
            if criticality not in {"critical", "supporting"}:
                criticality = "critical"
            topics.append(
                {
                    "topic_id": topic_id,
                    "topic": str(item["topic"]).strip(),
                    "criticality": criticality,
                }
            )
            topic_gaps = semantic_topic_gaps(item, topic_index - 1)
            for local_index, gap in enumerate(topic_gaps):
                if not isinstance(gap, dict):
                    raise ValueError(
                        f"context topics[{topic_index - 1}].gaps[{local_index}] must be an object"
                    )
                for field in ("gap_type", "objective"):
                    if not nonempty_text(gap.get(field)):
                        raise ValueError(
                            f"context topics[{topic_index - 1}].gaps[{local_index}] needs {field}"
                        )
                gap_number += 1
                gap_id = f"G{gap_number:02d}"
                question_id = f"Q{gap_number:02d}"
                gap_type = canonical_enum(gap.get("gap_type"))
                if gap_type not in allowed_gap_types:
                    raise ValueError(
                        f"context topics[{topic_index - 1}].gaps[{local_index}] "
                        f"has unsupported gap_type {gap_type}"
                    )
                gap_criticality = canonical_enum(gap.get("criticality", criticality))
                if gap_criticality not in {"critical", "supporting"}:
                    gap_criticality = criticality
                source_scope = canonical_source_scope(
                    gap.get("source_scope", "public-research")
                )
                if source_scope not in {
                    "provided-materials",
                    "public-research",
                    "private-required",
                }:
                    source_scope = "public-research"
                gaps.append(
                    {
                        "gap_id": gap_id,
                        "topic_id": topic_id,
                        "gap_type": gap_type,
                        "criticality": gap_criticality,
                        "status": "open",
                        "source_scope": source_scope,
                        "objective": str(gap["objective"]).strip(),
                    }
                )
                criteria = gap.get("completion_criteria")
                if not isinstance(criteria, list) or not any(
                    nonempty_text(entry) for entry in criteria
                ):
                    criteria = ["形成至少一条可核验结论并登记来源与限制"]
                outputs = gap.get("requested_outputs")
                allowed_outputs = {
                    "facts", "evidence", "analysis", "calculation", "limitations"
                }
                normalized_outputs = (
                    [canonical_enum(output) for output in outputs]
                    if isinstance(outputs, list)
                    else []
                )
                if not normalized_outputs or any(
                    output not in allowed_outputs for output in normalized_outputs
                ):
                    outputs = ["facts", "evidence", "analysis", "limitations"]
                else:
                    outputs = normalized_outputs
                question = (
                    str(gap["question"]).strip()
                    if nonempty_text(gap.get("question"))
                    else str(gap["objective"]).strip()
                )
                questions.append(
                    {
                        "question_id": question_id,
                        "gap_id": gap_id,
                        "criticality": gap_criticality,
                        "question": question,
                        "completion_criteria": [
                            str(entry).strip() for entry in criteria if nonempty_text(entry)
                        ],
                        "requested_outputs": outputs,
                    }
                )
        materials = intake.get("material_inventory", [])
        if not isinstance(materials, list):
            raise ValueError("intake material_inventory must be an array")
        assessment = {
            "schema_version": 1,
            "workflow_route": spec.get("workflow_route"),
            "material_inventory": materials,
            "required_topics": topics,
            "gaps": gaps,
        }
        research_plan = {"schema_version": 1, "questions": questions}
        selector = load_local_module("catalyst_context_selector", CONTEXT_SELECTOR_SCRIPT)
        catalog = json.loads(CONTEXT_ROUTE_CATALOG.read_text(encoding="utf-8"))
        route_fingerprints = {
            "presentation_spec_sha256": sha256_file(spec_path),
            "context_assessment_sha256": None,
            "research_plan_sha256": None,
            "route_catalog_sha256": sha256_file(CONTEXT_ROUTE_CATALOG),
        }
        write_json_atomic(assessment_path, assessment)
        if questions:
            write_json_atomic(research_path, research_plan)
        else:
            research_path.unlink(missing_ok=True)
        route_fingerprints["context_assessment_sha256"] = sha256_file(assessment_path)
        route_fingerprints["research_plan_sha256"] = (
            sha256_file(research_path) if research_path.is_file() else None
        )
        route_plan = selector.build_route_plan(
            spec,
            assessment,
            research_plan if questions else None,
            catalog,
            route_fingerprints,
        )
        if route_plan.get("status") != "passed":
            assessment_path.unlink(missing_ok=True)
            research_path.unlink(missing_ok=True)
            raise RuntimeError(
                "context plan compilation failed: "
                + " | ".join(str(item) for item in route_plan.get("failures", []))
            )
        write_json_atomic(route_path, route_plan)
        dispatches = build_context_dispatches(
            project,
            route_path,
            route_plan,
            research_plan,
        )
        return {
            "schema": "catalyst.ppt-context-plan-receipt.v1",
            "status": "ready-for-context",
            "next_action": (
                "run-research-wave"
                if route_plan["route"] == "research-build"
                else "continue-context"
            ),
            "route": route_plan["route"],
            "selected_tasks": route_plan["selected_tasks"],
            "dispatches": dispatches,
            "artifacts": {
                "context_assessment": str(assessment_path),
                "research_plan": str(research_path) if research_path.is_file() else None,
                "route_plan": str(route_path),
            },
        }

    def compile_context_receipts(self, project_path: str | Path) -> dict[str, object]:
        """Hash completed member outputs into canonical research-build receipts."""
        project = Path(project_path).resolve()
        route_path = (
            project / "analysis" / "context-orchestration" / "context_route_plan.json"
        )
        if not route_path.is_file():
            raise FileNotFoundError(f"context route plan is missing: {route_path}")
        route_plan = json.loads(route_path.read_text(encoding="utf-8"))
        tasks = route_plan.get("selected_tasks")
        if route_plan.get("route") != "research-build":
            if tasks not in ([], None):
                raise RuntimeError("non-research route cannot retain selected tasks")
            return {
                "schema": "catalyst.ppt-context-member-receipts.v1",
                "status": "not-required",
                "receipts": [],
            }
        if not isinstance(tasks, list) or not tasks:
            raise RuntimeError("research-build route has no selected tasks")
        research_plan_path = project / "research_plan.json"
        research_plan = (
            json.loads(research_plan_path.read_text(encoding="utf-8"))
            if research_plan_path.is_file()
            else {}
        )
        question_items = research_plan.get("questions") if isinstance(research_plan, dict) else None
        question_meta = {
            str(item.get("question_id")): item
            for item in question_items or []
            if isinstance(item, dict) and nonempty_text(item.get("question_id"))
        }
        receipt_dir = project / "analysis" / "context-orchestration" / "member-receipts"
        work_root = project / "analysis" / "context-orchestration" / "member-work"
        normalized_path = (
            project
            / "analysis"
            / "context-orchestration"
            / "member_normalized.json"
        )
        receipt_dir.mkdir(parents=True, exist_ok=True)
        route_hash = sha256_file(route_path)
        compiled: list[tuple[Path, dict[str, object]]] = []
        normalized_sources: list[dict[str, object]] = []
        normalized_source_by_locator: dict[str, dict[str, object]] = {}
        normalized_facts: list[dict[str, object]] = []
        normalized_fact_by_identity: dict[str, dict[str, object]] = {}
        for task in tasks:
            if not isinstance(task, dict) or not nonempty_text(task.get("task_id")):
                raise RuntimeError("selected Context task is invalid")
            task_id = str(task["task_id"])
            if not re.fullmatch(r"CTX-[0-9]{2,}", task_id):
                raise RuntimeError(f"selected Context task id is invalid: {task_id}")
            question_ids = task.get("question_ids")
            if (
                not isinstance(question_ids, list)
                or not question_ids
                or any(not nonempty_text(item) for item in question_ids)
            ):
                raise RuntimeError(f"Context task has no assigned questions: {task_id}")
            assigned_questions = {str(item) for item in question_ids}
            work_dir = work_root / task_id
            research_path = work_dir / "research.md"
            facts_path = work_dir / "facts.json"
            sources_path = work_dir / "sources.json"
            outputs = [research_path, facts_path, sources_path]
            missing = [path.name for path in outputs if not path.is_file()]
            if missing:
                raise RuntimeError(
                    f"Context member output is missing for {task_id}: {', '.join(missing)}"
                )
            research = research_path.read_text(encoding="utf-8").strip()
            if not research:
                raise RuntimeError(f"Context member research.md is empty for {task_id}")
            try:
                facts_payload = json.loads(facts_path.read_text(encoding="utf-8"))
                sources_payload = json.loads(sources_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                raise RuntimeError(
                    f"Context member JSON is invalid for {task_id}: {exc}"
                ) from exc
            if (
                not isinstance(sources_payload, dict)
                or sources_payload.get("schema") != CONTEXT_MEMBER_SOURCES_SCHEMA
                or sources_payload.get("task_id") != task_id
                or not isinstance(sources_payload.get("sources"), list)
            ):
                raise RuntimeError(
                    f"Context member sources.json root contract is invalid for {task_id}"
                )
            source_keys: set[str] = set()
            normalized_source_keys: dict[str, str] = {}
            for index, source in enumerate(sources_payload["sources"]):
                if not isinstance(source, dict) or any(
                    not nonempty_text(source.get(field))
                    for field in ("source_key", "title", "url_or_file")
                ):
                    raise RuntimeError(
                        f"Context member source {index} is invalid for {task_id}"
                    )
                source_key = str(source["source_key"])
                if source_key in source_keys:
                    raise RuntimeError(
                        f"Context member source_key is duplicated for {task_id}: {source_key}"
                    )
                source_keys.add(source_key)
                locator = " ".join(str(source["url_or_file"]).split()).casefold()
                normalized_source = normalized_source_by_locator.get(locator)
                if normalized_source is None:
                    normalized_key = f"NSRC-{len(normalized_sources) + 1:03d}"
                    normalized_source = {
                        **source,
                        "source_key": normalized_key,
                        "member_source_refs": [f"{task_id}:{source_key}"],
                    }
                    normalized_sources.append(normalized_source)
                    normalized_source_by_locator[locator] = normalized_source
                else:
                    refs = normalized_source.setdefault("member_source_refs", [])
                    assert isinstance(refs, list)
                    refs.append(f"{task_id}:{source_key}")
                normalized_source_keys[source_key] = str(normalized_source["source_key"])
            if (
                not isinstance(facts_payload, dict)
                or facts_payload.get("schema") != CONTEXT_MEMBER_FACTS_SCHEMA
                or facts_payload.get("task_id") != task_id
                or not isinstance(facts_payload.get("facts"), list)
            ):
                raise RuntimeError(
                    f"Context member facts.json root contract is invalid for {task_id}"
                )
            referenced_sources: set[str] = set()
            covered_questions: set[str] = set()
            fact_keys: set[str] = set()
            for index, fact in enumerate(facts_payload["facts"]):
                if not isinstance(fact, dict) or any(
                    not nonempty_text(fact.get(field))
                    for field in ("fact_key", "claim")
                ):
                    raise RuntimeError(
                        f"Context member fact {index} is invalid for {task_id}"
                    )
                fact_key = str(fact["fact_key"])
                if fact_key in fact_keys:
                    raise RuntimeError(
                        f"Context member fact_key is duplicated for {task_id}: {fact_key}"
                    )
                fact_keys.add(fact_key)
                fact_questions = fact.get("question_ids")
                fact_sources = fact.get("source_keys")
                if (
                    not isinstance(fact_questions, list)
                    or not fact_questions
                    or any(str(item) not in assigned_questions for item in fact_questions)
                ):
                    raise RuntimeError(
                        f"Context member fact {fact_key} has invalid question references"
                    )
                if (
                    not isinstance(fact_sources, list)
                    or not fact_sources
                    or any(str(item) not in source_keys for item in fact_sources)
                ):
                    raise RuntimeError(
                        f"Context member fact {fact_key} has invalid source references"
                    )
                covered_questions.update(str(item) for item in fact_questions)
                referenced_sources.update(str(item) for item in fact_sources)
                normalized_fact_sources = sorted(
                    {normalized_source_keys[str(item)] for item in fact_sources}
                )
                identity = json.dumps(
                    {
                        "claim": " ".join(str(fact["claim"]).split()).casefold(),
                        "value": fact.get("value"),
                        "unit": fact.get("unit"),
                        "period": fact.get("period"),
                    },
                    sort_keys=True,
                    ensure_ascii=False,
                )
                normalized_fact = normalized_fact_by_identity.get(identity)
                if normalized_fact is None:
                    normalized_key = f"NFACT-{len(normalized_facts) + 1:03d}"
                    normalized_fact = {
                        **fact,
                        "fact_key": normalized_key,
                        "question_ids": sorted({str(item) for item in fact_questions}),
                        "source_keys": normalized_fact_sources,
                        "member_fact_refs": [f"{task_id}:{fact_key}"],
                    }
                    normalized_facts.append(normalized_fact)
                    normalized_fact_by_identity[identity] = normalized_fact
                else:
                    normalized_fact["question_ids"] = sorted(
                        set(normalized_fact.get("question_ids", []))
                        | {str(item) for item in fact_questions}
                    )
                    normalized_fact["source_keys"] = sorted(
                        set(normalized_fact.get("source_keys", []))
                        | set(normalized_fact_sources)
                    )
                    refs = normalized_fact.setdefault("member_fact_refs", [])
                    assert isinstance(refs, list)
                    refs.append(f"{task_id}:{fact_key}")
            missing_questions = sorted(assigned_questions - covered_questions)
            missing_critical_questions = [
                question_id
                for question_id in missing_questions
                if question_meta.get(question_id, {}).get("criticality") != "supporting"
            ]
            if missing_critical_questions:
                raise RuntimeError(
                    f"Context member facts do not cover critical assigned questions for {task_id}: "
                    + ", ".join(missing_critical_questions)
                )
            missing_research_questions = [
                question_id for question_id in missing_questions if question_id not in research
            ]
            if missing_research_questions:
                raise RuntimeError(
                    f"Context member research.md lacks budget-exhausted question references for {task_id}: "
                    + ", ".join(missing_research_questions)
                )
            missing_research_refs = sorted(
                reference
                for reference in assigned_questions | referenced_sources
                if reference not in research
            )
            if missing_research_refs:
                raise RuntimeError(
                    f"Context member research.md lacks question/source references for {task_id}: "
                    + ", ".join(missing_research_refs)
                )
            output_records = [
                {
                    "path": path.relative_to(project).as_posix(),
                    "sha256": sha256_file(path),
                }
                for path in outputs
            ]
            receipt = {
                "schema_version": 1,
                "task_id": task_id,
                "skill_id": task.get("skill_id"),
                "required_capability": task.get("required_capability"),
                "status": "completed",
                "completed_at": datetime.now().astimezone().isoformat(),
                "route_plan_sha256": route_hash,
                "resolved_gap_ids": [
                    gap_id
                    for gap_id in task.get("gap_ids", [])
                    if gap_id
                    not in {
                        question_meta.get(question_id, {}).get("gap_id")
                        for question_id in missing_questions
                    }
                ],
                "unresolved_gap_ids": [
                    question_meta[question_id]["gap_id"]
                    for question_id in missing_questions
                    if nonempty_text(question_meta.get(question_id, {}).get("gap_id"))
                ],
                "budget_exhausted_supporting_question_ids": missing_questions,
                "outputs": output_records,
            }
            receipt_path = receipt_dir / f"{task_id}.json"
            compiled.append((receipt_path, receipt))
        expected_receipts = {path for path, _ in compiled}
        for stale in receipt_dir.glob("CTX-*.json"):
            if stale not in expected_receipts:
                stale.unlink()
        for receipt_path, receipt in compiled:
            write_json_atomic(receipt_path, receipt)
        write_json_atomic(
            normalized_path,
            {
                "schema": "catalyst.ppt-context-member-normalized.v1",
                "route_plan_sha256": route_hash,
                "sources": normalized_sources,
                "facts": normalized_facts,
                "normalization": {
                    "source_identity": "normalized url_or_file",
                    "fact_identity": "normalized claim + value + unit + period",
                    "model_scope": "conflict resolution and semantic synthesis only",
                },
            },
        )
        return {
            "schema": "catalyst.ppt-context-member-receipts.v1",
            "status": "completed",
            "receipts": [str(path) for path, _ in compiled],
            "normalized_members": str(normalized_path),
        }

    def compile_context_package(self, project_path: str | Path) -> dict[str, object]:
        """Compile semantic facts, evidence, and coverage into the canonical package."""
        project = Path(project_path).resolve()
        contract_path = project / "analysis" / "context_package_contract.json"
        assessment_path = project / "context_assessment.json"
        route_path = (
            project / "analysis" / "context-orchestration" / "context_route_plan.json"
        )
        manuscript_path = project / "research_manuscript.md"
        for path in (contract_path, assessment_path, route_path, manuscript_path):
            if not path.is_file():
                raise FileNotFoundError(f"required Context package input is missing: {path}")
        semantic_issues = context_package_semantic_input_issues(project)
        if semantic_issues:
            raise ValueError(
                "context package semantic input issues: " + " | ".join(semantic_issues)
            )
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
        assessment = json.loads(assessment_path.read_text(encoding="utf-8"))
        route_plan = json.loads(route_path.read_text(encoding="utf-8"))
        if not isinstance(contract, dict) or contract.get("schema") != CONTEXT_PACKAGE_CONTRACT_SCHEMA:
            raise ValueError(
                f"context package contract schema must be {CONTEXT_PACKAGE_CONTRACT_SCHEMA}"
            )
        sources_value = contract.get("sources")
        facts_value = contract.get("facts")
        topics_value = contract.get("topics")
        if not isinstance(sources_value, list) or not isinstance(facts_value, list):
            raise ValueError("context package sources and facts must be arrays")
        if not isinstance(topics_value, list):
            raise ValueError("context package topics must be an array")
        source_ids: dict[str, str] = {}
        sources: list[dict[str, object]] = []
        for index, source in enumerate(sources_value, start=1):
            if not isinstance(source, dict) or not nonempty_text(source.get("source_key")):
                raise ValueError(f"sources[{index - 1}] needs source_key")
            key = str(source["source_key"])
            if key in source_ids:
                raise ValueError(f"duplicate source_key: {key}")
            source_id = f"S{index:03d}"
            source_ids[key] = source_id
            normalized = {key_name: value for key_name, value in source.items() if key_name != "source_key"}
            normalized["source_id"] = source_id
            sources.append(normalized)
        fact_ids: dict[str, str] = {}
        facts: list[dict[str, object]] = []
        mappings: list[dict[str, object]] = []
        pending_derivations: list[tuple[dict[str, object], object]] = []
        for index, fact in enumerate(facts_value, start=1):
            if not isinstance(fact, dict) or not nonempty_text(fact.get("fact_key")):
                raise ValueError(f"facts[{index - 1}] needs fact_key")
            key = str(fact["fact_key"])
            if key in fact_ids:
                raise ValueError(f"duplicate fact_key: {key}")
            fact_id = f"F{index:03d}"
            fact_ids[key] = fact_id
            status = fact.get("status")
            if status not in {"verified", "qualified", "unverified", "conflicted"}:
                raise ValueError(f"fact {key} has invalid status")
            fact_type = fact.get("fact_type")
            if fact_type not in {"provided", "researched", "derived"}:
                raise ValueError(f"fact {key} has invalid fact_type")
            evidence_items = fact.get("evidence", [])
            if fact_type != "derived" and (
                not isinstance(evidence_items, list) or not evidence_items
            ):
                raise ValueError(f"fact {key} needs evidence")
            normalized_fact = {
                key_name: value
                for key_name, value in fact.items()
                if key_name not in {"fact_key", "evidence", "input_fact_keys"}
            }
            normalized_fact["id"] = fact_id
            facts.append(normalized_fact)
            if fact_type == "derived":
                pending_derivations.append((normalized_fact, fact.get("input_fact_keys")))
            for evidence_item in evidence_items if isinstance(evidence_items, list) else []:
                if not isinstance(evidence_item, dict):
                    raise ValueError(f"fact {key} evidence must be objects")
                source_key = evidence_item.get("source_key")
                if source_key not in source_ids:
                    raise ValueError(f"fact {key} references unknown source_key {source_key}")
                mapping = {
                    key_name: value
                    for key_name, value in evidence_item.items()
                    if key_name != "source_key"
                }
                mapping.update(
                    {"fact_id": fact_id, "source_id": source_ids[str(source_key)]}
                )
                mappings.append(mapping)
        for normalized_fact, input_keys in pending_derivations:
            if not isinstance(input_keys, list) or not input_keys:
                raise ValueError(f"derived fact {normalized_fact['id']} needs input_fact_keys")
            try:
                input_ids = [fact_ids[str(key)] for key in input_keys]
            except KeyError as exc:
                raise ValueError(f"derived fact references unknown fact_key: {exc.args[0]}") from exc
            derivation = normalized_fact.get("derivation")
            derivation_payload = dict(derivation) if isinstance(derivation, dict) else {}
            derivation_payload["input_fact_ids"] = input_ids
            normalized_fact["derivation"] = derivation_payload
        facts_by_id = {str(item["id"]): item for item in facts}
        mappings_by_fact: dict[str, list[dict[str, object]]] = {}
        for mapping in mappings:
            mappings_by_fact.setdefault(str(mapping["fact_id"]), []).append(mapping)
        lineage_cache: dict[str, set[str]] = {}

        def evidence_lineage(fact_id: str, stack: tuple[str, ...] = ()) -> set[str]:
            if fact_id in lineage_cache:
                return set(lineage_cache[fact_id])
            if fact_id in stack:
                cycle = " -> ".join((*stack, fact_id))
                raise ValueError(f"derived fact evidence lineage contains a cycle: {cycle}")
            fact = facts_by_id[fact_id]
            if fact.get("status") not in {"verified", "qualified"}:
                raise ValueError(
                    f"derived fact evidence lineage uses non-usable input fact {fact_id}"
                )
            if fact.get("fact_type") != "derived":
                source_lineage = {
                    str(mapping["source_id"])
                    for mapping in mappings_by_fact.get(fact_id, [])
                    if nonempty_text(mapping.get("source_id"))
                }
                if not source_lineage:
                    raise ValueError(f"fact {fact_id} has no evidence source lineage")
                lineage_cache[fact_id] = source_lineage
                return set(source_lineage)
            derivation = fact.get("derivation")
            input_ids = (
                derivation.get("input_fact_ids")
                if isinstance(derivation, dict)
                else None
            )
            if not isinstance(input_ids, list) or not input_ids:
                raise ValueError(f"derived fact {fact_id} needs derivation.input_fact_ids")
            source_lineage: set[str] = set()
            for input_id in input_ids:
                source_lineage.update(
                    evidence_lineage(str(input_id), (*stack, fact_id))
                )
            if not source_lineage:
                raise ValueError(f"derived fact {fact_id} has no evidence source lineage")
            lineage_cache[fact_id] = source_lineage
            return set(source_lineage)

        for normalized_fact, _input_keys in pending_derivations:
            fact_id = str(normalized_fact["id"])
            derivation = normalized_fact["derivation"]
            input_ids = [str(item) for item in derivation["input_fact_ids"]]
            source_lineage = evidence_lineage(fact_id)
            existing_lineage_sources = {
                str(mapping["source_id"])
                for mapping in mappings_by_fact.get(fact_id, [])
                if nonempty_text(mapping.get("source_id"))
                and mapping.get("evidence_kind") == "derived-lineage"
            }
            for source_id in sorted(source_lineage - existing_lineage_sources):
                mapping = {
                    "fact_id": fact_id,
                    "source_id": source_id,
                    "evidence_kind": "derived-lineage",
                    "input_fact_ids": input_ids,
                }
                mappings.append(mapping)
                mappings_by_fact.setdefault(fact_id, []).append(mapping)
        assessment_topics = {
            str(item.get("topic_id")): item
            for item in assessment.get("required_topics", [])
            if isinstance(item, dict) and nonempty_text(item.get("topic_id"))
        }
        coverage_topics: list[dict[str, object]] = []
        seen_topics: set[str] = set()
        for item in topics_value:
            if not isinstance(item, dict) or item.get("topic_id") not in assessment_topics:
                raise ValueError("coverage topic references unknown topic_id")
            topic_id = str(item["topic_id"])
            if topic_id in seen_topics:
                raise ValueError(f"duplicate coverage topic: {topic_id}")
            seen_topics.add(topic_id)
            if "supporting_fact_ids" in item and "supporting_fact_keys" not in item:
                raise ValueError(
                    f"coverage topic {topic_id} uses compiled supporting_fact_ids; "
                    "the semantic contract must use supporting_fact_keys"
                )
            support_keys = item.get("supporting_fact_keys", [])
            if not isinstance(support_keys, list):
                raise ValueError(f"coverage topic {topic_id} supporting_fact_keys must be an array")
            try:
                support_ids = [fact_ids[str(key)] for key in support_keys]
            except KeyError as exc:
                raise ValueError(f"coverage topic {topic_id} references unknown fact_key {exc.args[0]}") from exc
            coverage_topics.append(
                {
                    "topic_id": topic_id,
                    "topic": assessment_topics[topic_id].get("topic"),
                    "status": item.get("status", "covered"),
                    "supporting_fact_ids": support_ids,
                    "resolved_gap_ids": item.get("resolved_gap_ids", []),
                    "gap": item.get("gap"),
                    "resolution": item.get("resolution"),
                }
            )
        missing_topics = sorted(set(assessment_topics) - seen_topics)
        if missing_topics:
            raise ValueError(f"context package omits topics: {missing_topics}")
        coverage = {
            "schema_version": 1,
            "route": route_plan.get("route"),
            "required_topics": coverage_topics,
            "contradictions": contract.get("contradictions", []),
            "stale_items": contract.get("stale_items", []),
            "accepted_limitations": contract.get("accepted_limitations", []),
            "blocking_gaps": contract.get("blocking_gaps", []),
            "gate_status": "pass",
        }
        facts_path = project / "facts.json"
        evidence_path = project / "evidence_map.json"
        coverage_path = project / "coverage_report.json"
        report_path = project / "analysis" / "context_package_report.json"
        created = (facts_path, evidence_path, coverage_path, report_path)
        try:
            write_json_atomic(facts_path, {"facts": facts})
            write_json_atomic(evidence_path, {"sources": sources, "mappings": mappings})
            write_json_atomic(coverage_path, coverage)
            gate = load_local_module("catalyst_context_gate", CONTEXT_GATE_SCRIPT)
            report = gate.validate_package(project)
            if report.get("status") != "passed":
                raise RuntimeError(
                    "context package gate failed: "
                    + " | ".join(str(item) for item in report.get("failures", []))
                )
            write_json_atomic(report_path, report)
        except Exception:
            for path in created:
                path.unlink(missing_ok=True)
            raise
        return {
            "schema": "catalyst.ppt-context-package-receipt.v1",
            "status": "ready-for-planning",
            "route": route_plan.get("route"),
            "facts": len(facts),
            "sources": len(sources),
            "report": str(report_path),
        }

    def compile_planning_contract(self, project_path: str | Path) -> dict[str, object]:
        """Compile semantic page decisions into canonical planning artifacts."""
        project = Path(project_path).resolve()
        semantic_input_path = project / PLANNING_SEMANTIC_INPUT_PATH
        contract_path = project / "analysis" / "planning_contract.json"
        spec_path = project / "presentation_spec.json"
        context_report_path = project / "analysis" / "context_package_report.json"
        facts_path = project / "facts.json"
        evidence_path = project / "evidence_map.json"
        for path in (
            semantic_input_path,
            spec_path,
            context_report_path,
            facts_path,
            evidence_path,
        ):
            if not path.is_file():
                raise FileNotFoundError(f"required planning input is missing: {path}")
        semantic_input = json.loads(semantic_input_path.read_text(encoding="utf-8"))
        if not isinstance(semantic_input, dict):
            raise ValueError("Planning semantic input root must be an object")
        semantic_issues = planning_semantic_input_issues(project, semantic_input)
        if semantic_issues:
            raise ValueError(
                "invalid Planning semantic input: " + " | ".join(semantic_issues)
            )
        contract = canonical_planning_contract(project, semantic_input)
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        canvas = resolve_project_canvas(project)
        structured_template = spec.get("template_adherence") in {
            "strict",
            "brand-recompose",
        }
        theme_font_contract = _planning_theme_font_contract(
            project,
            structured_template=structured_template,
        )
        typography_design_lines, typography_lock_lines = _planning_typography_lines(
            theme_font_contract
        )
        content_header_title_family = (
            theme_font_contract.major_family
            if theme_font_contract is not None
            else DEFAULT_SVG_FONT_STACK
        )
        facts_payload = json.loads(facts_path.read_text(encoding="utf-8"))
        evidence_payload = json.loads(evidence_path.read_text(encoding="utf-8"))
        if not isinstance(contract, dict) or contract.get("schema") != PLANNING_CONTRACT_SCHEMA:
            raise ValueError(f"planning contract schema must be {PLANNING_CONTRACT_SCHEMA}")
        slides_value = contract.get("slides")
        if not isinstance(slides_value, list) or not slides_value:
            raise ValueError("planning contract slides must be a non-empty array")
        expected = contract.get("slides_expected")
        if not isinstance(expected, int) or expected != len(slides_value):
            raise ValueError("planning contract slides_expected must match slides")
        required_text = (
            "deck_title",
            "deck_purpose",
            "audience",
            "communication_intent",
            "audience_outcome",
            "core_message",
            "delivery_context",
            "artifact_afterlife",
            "visual_style",
        )
        for field in required_text:
            if not nonempty_text(contract.get(field)):
                raise ValueError(f"planning contract {field} must be non-empty text")
        mode = contract.get("mode", "briefing")
        if mode not in {
            "pyramid", "narrative", "instructional", "showcase", "briefing", "custom"
        }:
            raise ValueError("planning contract mode is invalid")
        colors_value = contract.get("colors")
        colors = dict(colors_value) if isinstance(colors_value, dict) else {}
        for key, fallback in (
            ("bg", "#FFFFFF"),
            ("primary", "#17324D"),
            ("accent", "#2E6F95"),
            ("text", "#17212B"),
        ):
            if not nonempty_text(colors.get(key)):
                colors[key] = fallback
        density = spec.get("information_density")
        facts = facts_payload.get("facts") if isinstance(facts_payload, dict) else None
        mappings = (
            evidence_payload.get("mappings")
            if isinstance(evidence_payload, dict)
            else None
        )
        mapped_fact_ids = {
            str(item.get("fact_id"))
            for item in mappings or []
            if isinstance(item, dict) and nonempty_text(item.get("fact_id"))
        }
        usable_fact_ids = {
            str(item.get("id"))
            for item in facts or []
            if isinstance(item, dict)
            and nonempty_text(item.get("id"))
            and item.get("status") in {"verified", "qualified"}
            and str(item.get("id")) in mapped_fact_ids
        }
        slides: list[dict[str, object]] = []
        slide_sections: list[str] = []
        page_rhythm: list[str] = []
        for index, raw in enumerate(slides_value, start=1):
            if not isinstance(raw, dict):
                raise ValueError(f"planning slides[{index - 1}] must be an object")
            slide, structural = compile_semantic_slide(
                raw,
                index=index,
                density=density,
                usable_fact_ids=usable_fact_ids,
                spec=spec,
            )
            role = str(slide["role"])
            layout_text = str(raw.get("visual_or_data_plan") or role)
            source_display = str(raw.get("source_display") or "页脚短来源，完整来源保留在证据台账")
            evidence_summary = "结构页，无独立事实证据要求"
            if not structural:
                primary = slide["primary_evidence"]
                supports = slide["supporting_evidence"]
                assert isinstance(primary, dict) and isinstance(supports, list)
                primary_ids = primary.get("fact_ids", [])
                support_ids = [
                    fact_id
                    for support in supports
                    if isinstance(support, dict) and isinstance(support.get("fact_ids"), list)
                    for fact_id in support["fact_ids"]
                ]
                evidence_summary = "Fact IDs: " + ", ".join(
                    str(item) for item in list(primary_ids) + support_ids
                )
                layout_text = str(slide.get("visual_or_data_plan") or layout_text)
                source_display = str(slide.get("source_display") or source_display)
            slides.append(slide)
            rhythm = raw.get("page_rhythm")
            if rhythm not in {"anchor", "dense", "breathing"}:
                rhythm = "breathing" if structural else "dense"
            page_rhythm.append(f"- P{index:02d}: {rhythm}")
            slide_sections.append(
                "\n".join(
                    [
                        f"#### Slide {index:02d} - {slide['title']}",
                        "",
                        f"- **Audience move**: {slide['key_message']}",
                        f"- **Layout**: {layout_text}",
                        f"- **Title**: {slide['title']}",
                        f"- **Core message**: {slide['key_message']}",
                        f"- **Content**: {slide['page_necessity']}",
                        f"- **Evidence / sources**: {evidence_summary}",
                        f"- **Source display**: {source_display}",
                    ]
                )
            )
        deck_plan = {
            "schema_version": 1,
            "narrative": contract["deck_purpose"],
            "slide_count": len(slides),
            "sections": contract.get("sections", []),
            "slides": slides,
            "source_fingerprints": {
                "context_package_report": sha256_file(context_report_path),
            },
        }
        design_spec = "\n".join(
            [
                "<!-- catalyst-ppt-pro-schema: design-spec/v1 -->",
                f"# {contract['deck_title']} - Design Spec",
                "",
                "## I. Project Information",
                "",
                f"- Project Name: {contract['deck_title']}",
                f"- Canvas Format: {canvas.format_label}",
                f"- Page Count: {len(slides)}",
                f"- Target Audience: {contract['audience']}",
                f"- Communication Intent: {contract['communication_intent']}",
                f"- Desired Audience Outcome: {contract['audience_outcome']}",
                f"- Core Message / Ask / Action: {contract['core_message']}",
                f"- Delivery Context: {contract['delivery_context']}",
                f"- Artifact Afterlife: {contract['artifact_afterlife']}",
                f"- Reading Mode: {spec.get('consumption_mode', 'balanced')}",
                f"- Content Strategy: {contract['deck_purpose']}",
                f"- Design Style: {contract['visual_style']}",
                f"- Created Date: {datetime.now().date().isoformat()}",
                "",
                "## II. Canvas Specification",
                "",
                f"- Format: {canvas.name}",
                f"- Dimensions: {canvas.dimensions}",
                "- Safe area: 56px outer margin; page-specific composition remains model-authored",
                "",
                "## III. Visual Theme",
                "",
                f"- Style: {contract['visual_style']}",
                f"- Background: {colors['bg']}",
                f"- Primary: {colors['primary']}",
                f"- Accent: {colors['accent']}",
                f"- Text: {colors['text']}",
                "",
                "## IV. Typography System",
                "",
                *typography_design_lines,
                "- Title: 36px; body: 16px; annotation: 13px; source: 10px",
                "",
                "## V. Layout Principles",
                "",
                "- Follow each page's model-authored logic line, composition signature, evidence carrier and layout rationale.",
                "- Preserve editable native text, shapes, charts and connectors; do not rasterize the whole page.",
                "",
                "## VI. Icon Usage Specification",
                "",
                "- Library: tabler-outline; use icons only when they encode meaning.",
                "",
                "## VII. Visualization Reference List",
                "",
                "- Use only page-level visual or data plans declared below.",
                "",
                "## VIII. Image Resource List",
                "",
                "- No image is required unless a page contract explicitly requests one.",
                "",
                "## IX. Content Outline",
                "",
                "### Part 1: Main deck",
                "",
                *slide_sections,
                "",
                "## X. Speaker Notes Requirements",
                "",
                "- Speaker notes are disabled unless presentation_spec.json explicitly requests them.",
                "",
            ]
        )
        lock_prefix = [
            "<!-- catalyst-ppt-pro-schema: spec-lock/v1 -->",
            "# Execution Lock",
            "",
            "## canvas",
            f"- viewBox: {canvas.viewbox}",
            f"- format: {canvas.format_label}",
            "",
            "## communication",
            f"- audience: {contract['audience']}",
            f"- communication_intent: {contract['communication_intent']}",
            f"- audience_outcome: {contract['audience_outcome']}",
            f"- core_message: {contract['core_message']}",
            f"- delivery_context: {contract['delivery_context']}",
            f"- artifact_afterlife: {contract['artifact_afterlife']}",
            "- consumption_mode: balanced",
            "",
            "## mode",
            f"- mode: {mode}",
            "",
            "## visual_style",
            f"- visual_style: {contract['visual_style']}",
            "",
            "## colors",
            f"- bg: {colors['bg']}",
            f"- primary: {colors['primary']}",
            f"- accent: {colors['accent']}",
            f"- text: {colors['text']}",
            "",
            "## typography",
            *typography_lock_lines,
            "- body: 16",
            "- title: 36",
            "",
            "## content_header",
            *_content_header_lock_lines(
                canvas,
                title_family=content_header_title_family,
                title_color=str(colors["text"]),
                rule_color=str(colors["text"]),
            ),
            "",
            "## icons",
            "- library: tabler-outline",
            "- inventory: project icons only",
            "- stroke_width: 2",
            "",
            "## page_rhythm",
            *page_rhythm,
            "",
        ]
        deck_path = project / "deck_plan.json"
        design_path = project / "design_spec.md"
        lock_path = project / "spec_lock.md"
        decision_path = project / "analysis" / "strategist_decision.json"
        storyboard_path = project / "deck_storyboard.md"
        scale_report_path = project / "analysis" / "scale_readiness_report.json"
        storyboard_draft_report_path = (
            project / "analysis" / "storyboard_draft_report.json"
        )
        scale_draft_report_path = (
            project / "analysis" / "scale_readiness_draft_report.json"
        )
        inheritance_plan_path = project / "analysis" / "template_inheritance_plan.json"
        created = (
            contract_path,
            deck_path,
            design_path,
            lock_path,
            decision_path,
            storyboard_path,
            scale_report_path,
            storyboard_draft_report_path,
            scale_draft_report_path,
            inheritance_plan_path,
        )
        try:
            write_json_atomic(contract_path, contract)
            write_json_atomic(deck_path, deck_plan)
            write_text_atomic(design_path, design_spec)
            if spec.get("workflow_route") == "full-create" or structured_template:
                strategist = contract.get("strategist")
                if not isinstance(strategist, dict):
                    raise ValueError("full-create or structured-template planning needs strategist")
                for field in (
                    "selection_rationale",
                    "section_rhythm",
                    "page_logic",
                    "visual_language",
                ):
                    if not nonempty_text(strategist.get(field)):
                        raise ValueError(f"strategist {field} must be non-empty text")
                decision = {
                    "schema": "catalyst.strategist-decision.v1",
                    "directions": [{"id": "D01", "name": contract["visual_style"]}],
                    "selected_direction_id": "D01",
                    "selection_rationale": strategist["selection_rationale"],
                    "section_rhythm": strategist["section_rhythm"],
                    "page_logic": strategist["page_logic"],
                    "visual_language": strategist["visual_language"],
                    "template_mode": (
                        "structured"
                        if structured_template
                        else strategist.get("template_mode", "none")
                    ),
                    "prototype_mapping": strategist.get("prototype_mapping", []),
                    "source_fingerprints": {
                        "presentation_spec": sha256_file(spec_path),
                        "context_package_report": sha256_file(context_report_path),
                        "facts": sha256_file(facts_path),
                        "evidence_map": sha256_file(evidence_path),
                        "deck_plan": sha256_file(deck_path),
                    },
                }
                write_json_atomic(decision_path, decision)
            else:
                decision_path.unlink(missing_ok=True)

            if structured_template:
                inheritance_module = load_local_module(
                    "catalyst_template_inheritance_plan",
                    TEMPLATE_INHERITANCE_PLAN_SCRIPT,
                )
                inheritance_plan = inheritance_module.build_plan(project)
                if inheritance_plan.get("status") != "passed":
                    raise RuntimeError(
                        "template inheritance planning failed: "
                        + " | ".join(
                            str(item) for item in inheritance_plan.get("failures", [])
                        )
                    )
                write_json_atomic(inheritance_plan_path, inheritance_plan)
                application = inheritance_plan["application"]
                pages = [
                    item for item in inheritance_plan.get("pages", [])
                    if isinstance(item, dict)
                ]
                selected_layout_keys = {
                    str(item.get("layout_key")) for item in pages if item.get("layout_key")
                }
                layouts = [
                    item for item in inheritance_plan.get("layouts", [])
                    if isinstance(item, dict)
                    and (
                        application.get("template_graph_policy") == "preserve-complete"
                        or item.get("key") in selected_layout_keys
                    )
                ]
                selected_master_keys = {
                    str(item.get("master_key")) for item in layouts if item.get("master_key")
                }
                masters = [
                    item for item in inheritance_plan.get("masters", [])
                    if isinstance(item, dict) and item.get("key") in selected_master_keys
                ]
                structure_lines = [
                    "## pptx_structure",
                    "- mode: structured",
                    f"- template_reuse_scope: {application['template_reuse_scope']}",
                    f"- template_adherence: {application['exporter_template_adherence']}",
                    "",
                    "## pptx_masters",
                    *[
                        f"- {item['key']}: {item.get('name') or item['key']}"
                        for item in masters
                    ],
                    "",
                    "## pptx_layouts",
                    *[
                        f"- {item['key']}: {item['master_key']} | "
                        f"{item.get('name') or item['key']} | "
                        f"template:{Path(str(item['definition'])).stem}"
                        for item in layouts
                    ],
                    "",
                    "## page_pptx_layouts",
                    *[
                        f"- {item['page']}: {item['layout_key']}"
                        for item in pages
                    ],
                    "",
                    "## page_layouts",
                    *[
                        f"- {item['page']}: {item['materialized_prototype']}"
                        for item in pages
                    ],
                    "",
                ]
            else:
                inheritance_plan_path.unlink(missing_ok=True)
                structure_lines = [
                    "## pptx_structure",
                    "- mode: flat",
                    "",
                ]
            lock_lines = [
                *lock_prefix,
                *structure_lines,
                "## forbidden",
                "- whole-slide rasterization; unsupported fonts; unsourced factual claims; decorative filler; default speaker notes",
                "",
            ]
            write_text_atomic(lock_path, "\n".join(lock_lines))

            if spec.get("workflow_route") == "full-create":
                storyboard = [
                    "# 逐页内容方案",
                    "",
                    "## 汇报概览",
                    "",
                    f"- 主题：{contract['deck_title']}",
                    f"- 汇报目标：{contract['deck_purpose']}",
                    f"- 受众：{contract['audience']}",
                    "",
                ]
                for slide in slides:
                    evidence_summary = str(
                        slide.get("visual_or_data_plan")
                        or slide.get("layout_prototype")
                        or slide["role"]
                    )
                    storyboard.extend(
                        [
                            f"## P{int(slide['slide_number']):02d}｜{slide['title']}",
                            "",
                            f"- **页面任务**：{slide['page_necessity']}",
                            f"- **核心观点**：{slide['key_message']}",
                            f"- **证据与图表**：{evidence_summary}；来源呈现：{slide.get('source_display', '结构页不单列来源')}。",
                            f"- **本页结论**：{slide['key_message']}",
                            "- **请确认**：本页任务、核心观点、证据安排和页面结论是否准确。",
                            "",
                        ]
                    )
                write_text_atomic(storyboard_path, "\n".join(storyboard))
            else:
                storyboard_path.unlink(missing_ok=True)
            if spec.get("workflow_route") == "full-create":
                artifact_errors, _ = validate_project_artifacts(project)
                if artifact_errors:
                    raise RuntimeError(
                        "project artifact contract failed: " + " | ".join(artifact_errors)
                    )
                process = PROCESS.run(
                    [
                        sys.executable,
                        str(STORYBOARD_GATE_SCRIPT),
                        str(project),
                        "--draft-only",
                        "--json",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                    category="validator",
                    label="storyboard-draft-gate",
                    receipt_dir=project / "analysis" / "process-timeouts",
                )
                report = json.loads(process.stdout)
                if process.returncode != 0 or report.get("status") != "passed":
                    raise RuntimeError(
                        "storyboard draft gate failed: "
                        + " | ".join(str(item) for item in report.get("failures", []))
                    )
                process = PROCESS.run(
                    [
                        sys.executable,
                        str(SCALE_READINESS_SCRIPT),
                        str(project),
                        "--storyboard-draft-only",
                        "--output",
                        str(scale_draft_report_path),
                        "--json",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=False,
                    category="validator",
                    label="planning-readiness-before-storyboard",
                    receipt_dir=project / "analysis" / "process-timeouts",
                )
                report = json.loads(process.stdout)
                if process.returncode != 0 or report.get("status") != "passed":
                    raise RuntimeError(
                        "Planning readiness before Storyboard failed: "
                        + " | ".join(str(item) for item in report.get("failures", []))
                    )
            else:
                report = run_project_gate(
                    SCALE_READINESS_SCRIPT,
                    project,
                    "scale readiness gate",
                )
        except Exception:
            for path in created:
                path.unlink(missing_ok=True)
            raise
        return {
            "schema": "catalyst.ppt-planning-receipt.v1",
            "status": (
                "ready-for-storyboard-confirmation"
                if spec.get("workflow_route") == "full-create"
                else "ready-for-authoring"
            ),
            "workflow_route": spec.get("workflow_route"),
            "slides": len(slides),
            "planning_gate": report.get("status"),
            "artifacts": {
                "deck_plan": str(deck_path),
                "design_spec": str(design_path),
                "spec_lock": str(lock_path),
                "strategist_decision": str(decision_path) if decision_path.is_file() else None,
                "deck_storyboard": str(storyboard_path) if storyboard_path.is_file() else None,
                "template_inheritance_plan": (
                    str(inheritance_plan_path)
                    if inheritance_plan_path.is_file()
                    else None
                ),
                "planning_report": str(
                    scale_draft_report_path
                    if spec.get("workflow_route") == "full-create"
                    else scale_report_path
                ),
            },
        }

    def _source_dir(self, project_path: Path) -> Path:
        sources_dir = project_path / SOURCE_DIRNAME
        sources_dir.mkdir(parents=True, exist_ok=True)
        return sources_dir

    def _analysis_dir(self, project_path: Path) -> Path:
        analysis_dir = project_path / "analysis"
        analysis_dir.mkdir(parents=True, exist_ok=True)
        return analysis_dir

    def _ensure_unique_path(self, path: Path) -> Path:
        if not path.exists():
            return path

        suffix = path.suffix
        stem = path.stem
        counter = 2
        while True:
            candidate = path.with_name(f"{stem}_{counter}{suffix}")
            if not candidate.exists():
                return candidate
            counter += 1

    def _copy_or_move_file(self, source: Path, destination: Path, move: bool) -> Path:
        try:
            if source.resolve() == destination.resolve():
                return destination
        except FileNotFoundError:
            pass

        destination = self._ensure_unique_path(destination)
        if move:
            shutil.move(str(source), str(destination))
        else:
            shutil.copy2(source, destination)
        return destination

    def _copy_or_move_tree(self, source: Path, destination: Path, move: bool) -> Path:
        try:
            if source.resolve() == destination.resolve():
                return destination
        except FileNotFoundError:
            pass

        destination = self._ensure_unique_path(destination)
        if move:
            shutil.move(str(source), str(destination))
        else:
            shutil.copytree(source, destination)
        return destination

    def _run_tool(self, args: list[str]) -> None:
        child_env = os.environ.copy()
        child_env["PYTHONUTF8"] = "1"
        child_env["PYTHONIOENCODING"] = "utf-8:replace"
        try:
            result = PROCESS.run(
                args,
                cwd=REPO_ROOT,
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=child_env,
                category="conversion",
                label="project-source-import",
            )
        except FileNotFoundError as exc:
            raise RuntimeError(f"Missing executable: {args[0]}") from exc
        except subprocess.CalledProcessError as exc:
            details = (exc.stderr or exc.stdout or "").strip()
            raise RuntimeError(details or "tool execution failed") from exc

        if result.stdout.strip():
            print(result.stdout.strip())

    def _import_pdf(self, pdf_path: Path, markdown_path: Path) -> None:
        route = build_conversion_command(
            str(pdf_path),
            markdown_path,
            forced_type="pdf",
        )
        self._run_tool(route.command)

    def _import_doc(self, doc_path: Path, markdown_path: Path) -> None:
        route = build_conversion_command(
            str(doc_path),
            markdown_path,
            forced_type="doc",
        )
        self._run_tool(route.command)

    def _import_presentation(self, presentation_path: Path, markdown_path: Path) -> None:
        route = build_conversion_command(
            str(presentation_path),
            markdown_path,
            forced_type="pptx",
        )
        self._run_tool(route.command)

    def _import_pptx_intake(self, presentation_path: Path, project_dir: Path) -> Path:
        # Multi-deck intake: each PPTX writes its own `<stem>.identity.json` /
        # `<stem>.slide_library.json` and is merged into the single multi-deck
        # index `analysis/source_profile.json` (one entry per source deck).
        analysis_dir = self._analysis_dir(project_dir)
        self._run_tool(
            [
                sys.executable,
                str(TOOLS_DIR / "pptx_intake.py"),
                str(presentation_path),
                "-o",
                str(analysis_dir),
            ]
        )
        return analysis_dir

    def _import_excel(self, excel_path: Path, markdown_path: Path) -> None:
        route = build_conversion_command(
            str(excel_path),
            markdown_path,
            forced_type="excel",
        )
        self._run_tool(route.command)

    def _import_url(self, url: str, markdown_path: Path) -> None:
        route = build_conversion_command(
            url,
            markdown_path,
            forced_type="web",
        )
        self._run_tool(route.command)

    def _is_valid_imported_url_markdown(self, markdown_path: Path) -> bool:
        """Return whether web_to_md produced a usable Markdown source."""
        if not markdown_path.is_file():
            return False
        content = markdown_path.read_text(encoding="utf-8", errors="replace")
        if "[Failed URLs]:" in content:
            return False
        return bool(content.strip())

    def _archive_url_record(self, sources_dir: Path, url: str) -> Path:
        file_path = self._ensure_unique_path(sources_dir / f"{derive_url_basename(url)}.url.txt")
        file_path.write_text(
            f"URL: {url}\nImported: {datetime.now().isoformat(timespec='seconds')}\n",
            encoding="utf-8",
        )
        return file_path

    def _normalize_text_source(self, source_path: Path, sources_dir: Path) -> Path:
        target = self._ensure_unique_path(sources_dir / f"{source_path.stem}.md")
        content = source_path.read_text(encoding="utf-8", errors="replace")
        target.write_text(content, encoding="utf-8")
        return target

    def _canonicalize_markdown_content(self, content: str) -> str:
        canonical = content.replace("\r\n", "\n")
        canonical = re.sub(r"(?m)^(\s*Crawled:\s+).*$", r"\1__IGNORED__", canonical)
        canonical = re.sub(r"(?m)^(\s*Imported:\s+).*$", r"\1__IGNORED__", canonical)
        canonical = re.sub(r"([^\s\]()/]+_files)/", "__ASSET_DIR__/", canonical)
        return canonical.strip()

    def _find_equivalent_markdown(self, source_path: Path, sources_dir: Path) -> Path | None:
        source_content = source_path.read_text(encoding="utf-8", errors="replace")
        canonical_source = self._canonicalize_markdown_content(source_content)

        for existing in sorted(sources_dir.iterdir()):
            if existing.suffix.lower() not in {".md", ".markdown"}:
                continue
            try:
                if existing.resolve() == source_path.resolve():
                    continue
            except FileNotFoundError:
                pass

            existing_content = existing.read_text(encoding="utf-8", errors="replace")
            if self._canonicalize_markdown_content(existing_content) == canonical_source:
                return existing

        return None

    def _companion_asset_dir(self, source_path: Path) -> Path | None:
        candidate = source_path.with_name(f"{source_path.stem}_files")
        if candidate.exists() and candidate.is_dir():
            return candidate
        return None

    def _rewrite_markdown_asset_refs(
        self,
        markdown_path: Path,
        original_asset_dirname: str,
        imported_asset_dirname: str,
    ) -> None:
        if original_asset_dirname == imported_asset_dirname:
            return

        content = markdown_path.read_text(encoding="utf-8", errors="replace")
        updated = content.replace(f"{original_asset_dirname}/", f"{imported_asset_dirname}/")
        if updated != content:
            markdown_path.write_text(updated, encoding="utf-8")

    def _merge_image_manifest(self, source_items: list[dict], destination_manifest: Path) -> None:
        """Merge per-source manifest items into the project-level manifest, keyed by filename."""
        existing_data: list[object] = []
        if destination_manifest.is_file():
            try:
                loaded = json.loads(destination_manifest.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    existing_data = loaded
                else:
                    print(f"[WARN] Replacing non-list image manifest: {destination_manifest}")
            except (OSError, json.JSONDecodeError) as exc:
                print(f"[WARN] Replacing unreadable image manifest {destination_manifest}: {exc}")

        new_by_filename: dict[str, dict] = {}
        new_order: list[str] = []
        for item in source_items:
            filename = item.get("filename")
            if not isinstance(filename, str):
                continue
            if filename not in new_by_filename:
                new_order.append(filename)
            new_by_filename[filename] = item

        merged: list[dict] = []
        seen: set[str] = set()
        for item in existing_data:
            if not isinstance(item, dict):
                continue
            filename = item.get("filename")
            if not isinstance(filename, str):
                continue
            if filename in new_by_filename:
                merged.append(new_by_filename[filename])
            else:
                merged.append(item)
            seen.add(filename)

        for filename in new_order:
            if filename not in seen:
                merged.append(new_by_filename[filename])

        destination_manifest.write_text(
            json.dumps(merged, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    @staticmethod
    def _namespace_from_asset_dir(asset_dir: Path) -> str:
        """Derive a per-source namespace from a `<stem>_files` companion directory name."""
        name = asset_dir.name
        suffix = "_files"
        return name[:-len(suffix)] if name.endswith(suffix) else name

    def _image_destination_name(
        self,
        images_dir: Path,
        source_file: Path,
        namespace: str,
        existing_manifest: dict[str, dict],
    ) -> str:
        """Return a short unique image filename for the runtime image pool."""
        candidate = images_dir / source_file.name
        if not candidate.exists():
            return source_file.name
        try:
            meta = existing_manifest.get(candidate.name, {})
            if (
                meta.get("source_namespace") == namespace
                and candidate.is_file()
                and filecmp.cmp(source_file, candidate, shallow=False)
            ):
                return candidate.name
        except OSError:
            pass

        stem = source_file.stem
        suffix = source_file.suffix
        counter = 2
        while True:
            candidate = images_dir / f"{stem}_{counter}{suffix}"
            if not candidate.exists():
                return candidate.name
            try:
                meta = existing_manifest.get(candidate.name, {})
                if (
                    meta.get("source_namespace") == namespace
                    and candidate.is_file()
                    and filecmp.cmp(source_file, candidate, shallow=False)
                ):
                    return candidate.name
            except OSError:
                pass
            counter += 1

    def _propagate_image_assets(self, asset_dir: Path, project_dir: Path) -> None:
        """Copy converter-generated image assets and manifest into project images/.

        Filenames are preserved when possible because source Markdown commonly
        uses short names that are meaningful in context. Only real collisions
        receive a compact numeric suffix.
        """
        manifest_path = asset_dir / "image_manifest.json"
        if not manifest_path.is_file():
            return

        try:
            source_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"[WARN] Cannot read image manifest {manifest_path}: {exc}")
            return
        if not isinstance(source_data, list):
            print(f"[WARN] Ignoring non-list image manifest: {manifest_path}")
            return

        images_dir = project_dir / "images"
        images_dir.mkdir(parents=True, exist_ok=True)

        namespace = self._namespace_from_asset_dir(asset_dir)
        existing_manifest: dict[str, dict] = {}
        destination_manifest = images_dir / "image_manifest.json"
        if destination_manifest.is_file():
            try:
                data = json.loads(destination_manifest.read_text(encoding="utf-8"))
                if isinstance(data, list):
                    existing_manifest = {
                        item["filename"]: item
                        for item in data
                        if isinstance(item, dict) and isinstance(item.get("filename"), str)
                    }
            except (OSError, json.JSONDecodeError):
                existing_manifest = {}
        rename_map: dict[str, str] = {}

        copied_count = 0
        for source_file in sorted(asset_dir.iterdir()):
            if not source_file.is_file():
                continue
            if source_file.suffix.lower() not in IMAGE_ASSET_SUFFIXES:
                continue
            new_name = self._image_destination_name(
                images_dir,
                source_file,
                namespace,
                existing_manifest,
            )
            destination = images_dir / new_name
            if source_file.resolve() != destination.resolve():
                shutil.copy2(source_file, destination)
            rename_map[source_file.name] = new_name
            copied_count += 1

        rebased_items: list[dict] = []
        for item in source_data:
            if not isinstance(item, dict):
                continue
            original = item.get("filename")
            if not isinstance(original, str):
                continue
            new_item = dict(item)
            new_item["filename"] = rename_map.get(original, original)
            new_item["source_namespace"] = namespace
            rebased_items.append(new_item)

        self._merge_image_manifest(rebased_items, images_dir / "image_manifest.json")
        print(
            f"Propagated {copied_count} image asset(s) + manifest "
            f"from {asset_dir} → images/ (namespace: {namespace})"
        )

    def _propagate_companion_image_assets(self, markdown_path: Path, project_dir: Path) -> None:
        asset_dir = markdown_path.with_name(f"{markdown_path.stem}_files")
        if asset_dir.is_dir():
            self._propagate_image_assets(asset_dir, project_dir)

    def _import_markdown_with_assets(
        self,
        source_path: Path,
        sources_dir: Path,
        move: bool,
    ) -> tuple[Path, Path | None, str | None]:
        archived_markdown = self._copy_or_move_file(
            source_path,
            sources_dir / source_path.name,
            move=move,
        )

        profile_src = source_path.with_name(f"{source_path.stem}.conversion_profile.json")
        if profile_src.is_file():
            self._copy_or_move_file(
                profile_src,
                sources_dir / f"{archived_markdown.stem}.conversion_profile.json",
                move=move,
            )

        asset_dir = self._companion_asset_dir(source_path)
        if asset_dir is None:
            return archived_markdown, None, None

        imported_asset_dir = self._copy_or_move_tree(
            asset_dir,
            sources_dir / f"{archived_markdown.stem}_files",
            move=move,
        )
        self._rewrite_markdown_asset_refs(
            archived_markdown,
            original_asset_dirname=asset_dir.name,
            imported_asset_dirname=imported_asset_dir.name,
        )

        note = None
        if archived_markdown.stem != source_path.stem:
            note = (
                f"{source_path}: renamed imported markdown to {archived_markdown.name} "
                f"and rewrote asset references to {imported_asset_dir.name}/"
            )
        return archived_markdown, imported_asset_dir, note

    def import_sources(
        self,
        project_path: str,
        source_items: list[str],
        move: bool = False,
        copy: bool = False,
    ) -> dict[str, list[str]]:
        if move and copy:
            raise ValueError("--move and --copy are mutually exclusive")
        project_dir = Path(project_path).expanduser().resolve()
        if not project_dir.exists() or not project_dir.is_dir():
            raise FileNotFoundError(f"Project directory not found: {project_dir}")
        if not source_items:
            raise ValueError("At least one source path or URL is required")

        sources_dir = self._source_dir(project_dir)
        summary: dict[str, list[str]] = {
            "archived": [],
            "markdown": [],
            "assets": [],
            "analysis": [],
            "notes": [],
            "skipped": [],
        }

        expanded_items: list[str] = []
        for item in source_items:
            if is_url(item):
                expanded_items.append(item)
                continue
            item_path = Path(item)
            if item_path.is_dir():
                directory_files = sorted(
                    path for path in item_path.iterdir() if path.is_file()
                )
                if directory_files:
                    expanded_items.extend(str(path) for path in directory_files)
                    summary["notes"].append(
                        f"{item}: expanded directory into {len(directory_files)} file(s)"
                    )
                else:
                    summary["skipped"].append(f"{item}: directory contains no files")
                continue
            expanded_items.append(item)

        explicit_markdown_stems = {
            Path(item).stem
            for item in expanded_items
            if not is_url(item)
            and Path(item).exists()
            and Path(item).is_file()
            and Path(item).suffix.lower() in {".md", ".markdown"}
        }

        for item in expanded_items:
            if is_url(item):
                markdown_path = self._ensure_unique_path(
                    sources_dir / f"{derive_url_basename(item)}.md"
                )
                try:
                    self._import_url(item, markdown_path)
                except Exception as exc:  # pragma: no cover - summary path
                    archived = self._archive_url_record(sources_dir, item)
                    summary["archived"].append(str(archived))
                    summary["skipped"].append(f"{item}: {exc}")
                    continue

                if not self._is_valid_imported_url_markdown(markdown_path):
                    markdown_path.unlink(missing_ok=True)
                    archived = self._archive_url_record(sources_dir, item)
                    summary["archived"].append(str(archived))
                    summary["skipped"].append(f"{item}: URL conversion produced no usable Markdown")
                    continue

                summary["markdown"].append(str(markdown_path))
                self._propagate_companion_image_assets(markdown_path, project_dir)
                continue

            source_path = Path(item)
            if not source_path.exists():
                summary["skipped"].append(f"{item}: path not found")
                continue
            if source_path.is_dir():
                summary["skipped"].append(f"{item}: directories are not supported")
                continue

            if copy:
                effective_move = False
            elif move:
                effective_move = True
            elif is_within_path(source_path, REPO_ROOT):
                effective_move = True
                print(
                    f"note: {source_path} is inside the ppt-master repo; moved "
                    f"(not copied) to avoid accidental commit. Pass --copy to override.",
                    file=sys.stderr,
                )
            else:
                effective_move = False
            suffix = source_path.suffix.lower()

            if suffix in {".md", ".markdown"}:
                duplicate_markdown = self._find_equivalent_markdown(source_path, sources_dir)
                if duplicate_markdown is not None:
                    summary["markdown"].append(str(duplicate_markdown))
                    self._propagate_companion_image_assets(duplicate_markdown, project_dir)
                    summary["notes"].append(
                        f"{item}: skipped duplicate markdown import because equivalent content already exists as {duplicate_markdown.name}"
                    )
                    continue

                archived_markdown, asset_dir, note = self._import_markdown_with_assets(
                    source_path,
                    sources_dir,
                    move=effective_move,
                )
                summary["archived"].append(str(archived_markdown))
                summary["markdown"].append(str(archived_markdown))
                if asset_dir is not None:
                    summary["assets"].append(str(asset_dir))
                    self._propagate_image_assets(asset_dir, project_dir)
                if note:
                    summary["notes"].append(note)
                continue

            archived_path = self._copy_or_move_file(
                source_path,
                sources_dir / source_path.name,
                move=effective_move,
            )
            summary["archived"].append(str(archived_path))

            if suffix in PDF_SUFFIXES:
                canonical_markdown_path = sources_dir / f"{archived_path.stem}.md"
                if archived_path.stem in explicit_markdown_stems:
                    summary["notes"].append(
                        f"{item}: skipped PDF auto-conversion because a same-stem Markdown source was provided"
                    )
                    continue
                if canonical_markdown_path.exists():
                    summary["markdown"].append(str(canonical_markdown_path))
                    self._propagate_companion_image_assets(canonical_markdown_path, project_dir)
                    summary["notes"].append(
                        f"{item}: skipped PDF auto-conversion because {canonical_markdown_path.name} already exists"
                    )
                    continue
                markdown_path = canonical_markdown_path
                try:
                    self._import_pdf(archived_path, markdown_path)
                    summary["markdown"].append(str(markdown_path))
                    self._propagate_companion_image_assets(markdown_path, project_dir)
                except Exception as exc:  # pragma: no cover - summary path
                    summary["skipped"].append(f"{item}: PDF conversion failed ({exc})")
            elif suffix in PRESENTATION_SUFFIXES:
                canonical_markdown_path = sources_dir / f"{archived_path.stem}.md"
                try:
                    intake_dir = self._import_pptx_intake(archived_path, project_dir)
                    intake_str = str(intake_dir)
                    if intake_str not in summary["analysis"]:
                        summary["analysis"].append(intake_str)
                except Exception as exc:  # pragma: no cover - summary path
                    summary["notes"].append(f"{item}: PPTX intake analysis failed ({exc})")
                if archived_path.stem in explicit_markdown_stems:
                    summary["notes"].append(
                        f"{item}: skipped presentation auto-conversion because a same-stem Markdown source was provided"
                    )
                    continue
                if canonical_markdown_path.exists():
                    summary["markdown"].append(str(canonical_markdown_path))
                    self._propagate_companion_image_assets(canonical_markdown_path, project_dir)
                    summary["notes"].append(
                        f"{item}: skipped presentation auto-conversion because {canonical_markdown_path.name} already exists"
                    )
                    continue
                markdown_path = canonical_markdown_path
                try:
                    self._import_presentation(archived_path, markdown_path)
                    summary["markdown"].append(str(markdown_path))
                    self._propagate_companion_image_assets(markdown_path, project_dir)
                except Exception as exc:  # pragma: no cover - summary path
                    summary["skipped"].append(f"{item}: presentation conversion failed ({exc})")
            elif suffix in EXCEL_SUFFIXES:
                canonical_markdown_path = sources_dir / f"{archived_path.stem}.md"
                if archived_path.stem in explicit_markdown_stems:
                    summary["notes"].append(
                        f"{item}: skipped Excel auto-conversion because a same-stem Markdown source was provided"
                    )
                    continue
                if canonical_markdown_path.exists():
                    summary["markdown"].append(str(canonical_markdown_path))
                    self._propagate_companion_image_assets(canonical_markdown_path, project_dir)
                    summary["notes"].append(
                        f"{item}: skipped Excel auto-conversion because {canonical_markdown_path.name} already exists"
                    )
                    continue
                markdown_path = canonical_markdown_path
                try:
                    self._import_excel(archived_path, markdown_path)
                    summary["markdown"].append(str(markdown_path))
                    self._propagate_companion_image_assets(markdown_path, project_dir)
                except Exception as exc:  # pragma: no cover - summary path
                    summary["skipped"].append(f"{item}: Excel conversion failed ({exc})")
            elif suffix in LEGACY_EXCEL_SUFFIXES:
                summary["notes"].append(
                    f"{item}: archived only; legacy .xls is not converted automatically. "
                    "Resave as .xlsx to generate Markdown."
                )
            elif suffix in TABLE_TEXT_SUFFIXES:
                summary["notes"].append(
                    f"{item}: archived as a plain-text table source; no Markdown conversion needed"
                )
            elif suffix in DOC_SUFFIXES:
                canonical_markdown_path = sources_dir / f"{archived_path.stem}.md"
                if archived_path.stem in explicit_markdown_stems:
                    summary["notes"].append(
                        f"{item}: skipped document auto-conversion because a same-stem Markdown source was provided"
                    )
                    continue
                if canonical_markdown_path.exists():
                    summary["markdown"].append(str(canonical_markdown_path))
                    self._propagate_companion_image_assets(canonical_markdown_path, project_dir)
                    summary["notes"].append(
                        f"{item}: skipped document auto-conversion because {canonical_markdown_path.name} already exists"
                    )
                    continue
                markdown_path = canonical_markdown_path
                try:
                    self._import_doc(archived_path, markdown_path)
                    summary["markdown"].append(str(markdown_path))
                    self._propagate_companion_image_assets(markdown_path, project_dir)
                except Exception as exc:  # pragma: no cover - summary path
                    summary["skipped"].append(f"{item}: document conversion failed ({exc})")
            elif suffix == ".txt":
                markdown_path = self._normalize_text_source(archived_path, sources_dir)
                summary["markdown"].append(str(markdown_path))
            else:
                summary["notes"].append(f"{item}: archived only, no automatic conversion")

        return summary

    def validate_project(self, project_path: str) -> tuple[bool, list[str], list[str]]:
        project_path_obj = Path(project_path)
        _, errors, warnings = validate_project_structure(
            str(project_path_obj),
            validate_communication=False,
        )

        if project_path_obj.exists() and project_path_obj.is_dir():
            project_info = get_project_info_common(str(project_path_obj))
            artifact_errors, artifact_warnings = validate_project_artifacts(
                project_path_obj,
                project_info,
            )
            errors.extend(artifact_errors)
            warnings.extend(artifact_warnings)

        if project_path_obj.exists() and project_path_obj.is_dir():
            info = get_project_info_common(str(project_path_obj))
            if info.get("svg_files"):
                svg_files = [project_path_obj / "svg_output" / name for name in info["svg_files"]]
                expected_format = info.get("format")
                if expected_format == "unknown":
                    expected_format = None
                warnings.extend(validate_svg_viewbox(svg_files, expected_format))

        return not errors, list(dict.fromkeys(errors)), warnings

    def get_project_info(self, project_path: str) -> dict[str, object]:
        shared = get_project_info_common(project_path)
        return {
            "name": shared.get("name", Path(project_path).name),
            "path": shared.get("path", str(project_path)),
            "exists": shared.get("exists", False),
            "svg_count": shared.get("svg_count", 0),
            "has_spec": shared.get("has_spec", False),
            "has_source": shared.get("has_source", False),
            "source_count": shared.get("source_count", 0),
            "canvas_format": shared.get("format_name", "Unknown"),
            "create_date": shared.get("date_formatted", "Unknown"),
        }


def build_parser() -> argparse.ArgumentParser:
    """Build the command-line parser."""
    parser = argparse.ArgumentParser(
        description="PPT Master project management helpers.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""Examples:
  python3 scripts/project_manager.py init demo --format ppt169
  python3 scripts/project_manager.py bootstrap-create demo --workflow-route direct-create --slides 2 --format ppt169
  python3 scripts/project_manager.py compile-create-contract projects/demo_ppt169_20260807
  python3 scripts/project_manager.py compile-context-plan projects/demo_ppt169_20260807
  python3 scripts/project_manager.py compile-context-receipts projects/demo_ppt169_20260807
  python3 scripts/project_manager.py compile-context-package projects/demo_ppt169_20260807
  python3 scripts/project_manager.py compile-planning-contract projects/demo_ppt169_20260807
  python3 scripts/project_manager.py import-sources projects/demo file.md --move
  python3 scripts/project_manager.py scaffold-spec projects/demo_ppt169_20260718
  python3 scripts/project_manager.py scaffold-lock projects/demo_ppt169_20260718
  python3 scripts/project_manager.py validate projects/demo
  python3 scripts/project_manager.py info projects/demo
  python3 scripts/project_manager.py page-context projects/demo P07 --bundle --record-usage
  python3 scripts/project_manager.py page-context-report projects/demo
""",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    init = subparsers.add_parser("init", help="Create a project directory")
    init.add_argument("project_name", help="Project name")
    init.add_argument("--format", default="ppt169", help="Canvas format (default: ppt169)")
    init.add_argument("--dir", default=None, help="Base directory for the project")

    bootstrap_create = subparsers.add_parser(
        "bootstrap-create",
        help="Create and scaffold one create-route project atomically",
    )
    bootstrap_create.add_argument("project_name", help="Project name")
    bootstrap_create.add_argument(
        "--workflow-route",
        required=True,
        choices=("direct-create", "full-create"),
        help="Confirmed create workflow route",
    )
    bootstrap_create.add_argument(
        "--slides",
        required=True,
        type=int,
        help="Locked positive slide count; 1-4 direct-create, 5+ full-create",
    )
    bootstrap_create.add_argument(
        "--format",
        default="ppt169",
        help="Canvas format (default: ppt169)",
    )
    bootstrap_create.add_argument(
        "--dir",
        default=None,
        help="Base directory for the project",
    )
    bootstrap_create.add_argument(
        "--speaker-notes",
        default="disabled",
        choices=("disabled", "requested"),
        help="Speaker notes policy (default: disabled)",
    )

    compile_create_contract = subparsers.add_parser(
        "compile-create-contract",
        help="Compile analysis/create_contract.json into validated create artifacts",
    )
    compile_create_contract.add_argument("project_path", help="Project directory")

    compile_context_plan = subparsers.add_parser(
        "compile-context-plan",
        help="Compile analysis/context_contract.json into Context route inputs",
    )
    compile_context_plan.add_argument("project_path", help="Project directory")

    compile_context_receipts = subparsers.add_parser(
        "compile-context-receipts",
        help="Hash research member outputs into canonical receipts",
    )
    compile_context_receipts.add_argument("project_path", help="Project directory")

    compile_context_package = subparsers.add_parser(
        "compile-context-package",
        help="Compile semantic facts/evidence/coverage into the Context package",
    )
    compile_context_package.add_argument("project_path", help="Project directory")

    compile_planning_contract = subparsers.add_parser(
        "compile-planning-contract",
        help="Compile semantic page decisions into canonical planning artifacts",
    )
    compile_planning_contract.add_argument("project_path", help="Project directory")

    import_sources = subparsers.add_parser(
        "import-sources",
        help="Import source files or URLs into a project",
    )
    import_sources.add_argument("project_path", help="Project directory")
    import_sources.add_argument("sources", nargs="+", help="Source files, directories, or URLs")
    mode = import_sources.add_mutually_exclusive_group()
    mode.add_argument("--move", action="store_true", help="Move local source files")
    mode.add_argument("--copy", action="store_true", help="Copy local source files")

    scaffold_spec = subparsers.add_parser(
        "scaffold-spec",
        help="Create design_spec.md from the versioned scaffold",
    )
    scaffold_spec.add_argument("project_path", help="Project directory")

    scaffold_lock = subparsers.add_parser(
        "scaffold-lock",
        help="Create spec_lock.md from the versioned scaffold",
    )
    scaffold_lock.add_argument("project_path", help="Project directory")

    validate = subparsers.add_parser("validate", help="Validate a project directory")
    validate.add_argument("project_path", help="Project directory")

    info = subparsers.add_parser("info", help="Print project metadata")
    info.add_argument("project_path", help="Project directory")

    page_context = subparsers.add_parser(
        "page-context",
        help="Print one deterministic per-page execution view",
    )
    page_context.add_argument("project_path", help="Project directory")
    page_context.add_argument("page", help="Positive page key such as P07")
    page_context.add_argument(
        "--bundle",
        action="store_true",
        help="Include the selected min sidecar and complete prototype SVG",
    )
    page_context.add_argument(
        "--pretty",
        action="store_true",
        help="Pretty-print the page-context JSON payload",
    )
    page_context.add_argument(
        "--record-usage",
        action="store_true",
        help="With --bundle, write token telemetry under analysis/page-context/",
    )

    page_context_report = subparsers.add_parser(
        "page-context-report",
        help="Summarize fresh per-page context telemetry",
    )
    page_context_report.add_argument("project_path", help="Project directory")
    return parser


def main(argv: list[str] | None = None) -> int:
    """Run the CLI entry point."""
    parser = build_parser()
    args = parser.parse_args(argv)
    manager = ProjectManager()

    try:
        if args.command == "init":
            project_path = manager.init_project(
                args.project_name,
                args.format,
                base_dir=args.dir,
            )
            print(f"[OK] Project initialized: {project_path}")
            print("Next:")
            print("1. Put source files into sources/ (or use import-sources)")
            print("2. Save your design spec to the project root")
            print("3. Generate SVG files into svg_output/")
            return 0

        if args.command == "bootstrap-create":
            result = manager.bootstrap_create(
                args.project_name,
                args.workflow_route,
                args.slides,
                args.format,
                base_dir=args.dir,
                speaker_notes=args.speaker_notes,
            )
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "compile-create-contract":
            result = manager.compile_create_contract(args.project_path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "compile-context-plan":
            result = manager.compile_context_plan(args.project_path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "compile-context-receipts":
            result = manager.compile_context_receipts(args.project_path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "compile-context-package":
            result = manager.compile_context_package(args.project_path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "compile-planning-contract":
            result = manager.compile_planning_contract(args.project_path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "import-sources":
            summary = manager.import_sources(
                args.project_path,
                args.sources,
                move=args.move,
                copy=args.copy,
            )
            print(f"[OK] Imported sources into: {args.project_path}")
            if summary["archived"]:
                print("\nArchived originals / URL records:")
                for item in summary["archived"]:
                    print(f"  - {item}")
            if summary["markdown"]:
                print("\nNormalized markdown:")
                for item in summary["markdown"]:
                    print(f"  - {item}")
            if summary["assets"]:
                print("\nImported asset directories:")
                for item in summary["assets"]:
                    print(f"  - {item}")
            if summary["analysis"]:
                print("\nAnalysis artifacts:")
                for item in summary["analysis"]:
                    print(f"  - {item}")
            if summary["notes"]:
                print("\nNotes:")
                for item in summary["notes"]:
                    print(f"  - {item}")
            if summary["skipped"]:
                print("\nSkipped:")
                for item in summary["skipped"]:
                    print(f"  - {item}")
            return 0

        if args.command == "scaffold-spec":
            artifact_path = manager.scaffold_artifact(args.project_path, "design_spec")
            print(f"[OK] Design spec scaffold created: {artifact_path}")
            return 0

        if args.command == "scaffold-lock":
            artifact_path = manager.scaffold_artifact(args.project_path, "spec_lock")
            print(f"[OK] Execution lock scaffold created: {artifact_path}")
            return 0

        if args.command == "validate":
            project_path = args.project_path
            is_valid, errors, warnings = manager.validate_project(project_path)

            print(f"\nProject validation: {project_path}")
            print("=" * 60)

            if errors:
                print("\n[ERROR]")
                for error in errors:
                    print(f"  - {error}")

            if warnings:
                print("\n[WARN]")
                for warning in warnings:
                    print(f"  - {warning}")

            if is_valid and not warnings:
                print("\n[OK] Project structure is complete.")
            elif is_valid:
                print("\n[OK] Project structure is valid, with warnings.")
            else:
                print("\n[ERROR] Project structure is invalid.")
                return 1
            return 0

        if args.command == "info":
            project_path = args.project_path
            info = manager.get_project_info(project_path)

            print(f"\nProject info: {info['name']}")
            print("=" * 60)
            print(f"Path: {info['path']}")
            print(f"Exists: {'Yes' if info['exists'] else 'No'}")
            print(f"SVG files: {info['svg_count']}")
            print(f"Design spec: {'Yes' if info['has_spec'] else 'No'}")
            print(f"Source materials: {'Yes' if info['has_source'] else 'No'}")
            print(f"Source count: {info['source_count']}")
            print(f"Canvas format: {info['canvas_format']}")
            print(f"Created: {info['create_date']}")
            return 0

        if args.command == "page-context":
            if args.record_usage and not args.bundle:
                parser.error("page-context --record-usage requires --bundle")
            result = build_page_context(args.project_path, args.page)
            output, measured_reads = render_page_context(
                result,
                bundle=args.bundle,
                pretty=args.pretty,
            )
            if args.record_usage:
                _usage_path, token_status = record_page_context_usage(
                    result,
                    output,
                    measured_reads,
                )
                if token_status != "exact":
                    print(
                        "[WARN] tiktoken/o200k_base unavailable; recorded bytes "
                        "and hashes without token counts",
                        file=sys.stderr,
                    )
            print(output, end="")
            return 0

        if args.command == "page-context-report":
            report = page_context_usage_report(args.project_path)
            print(json.dumps(report, ensure_ascii=False, indent=2))
            return 0

        parser.error(f"Unknown command: {args.command}")
    except Exception as exc:
        print(f"[ERROR] {exc}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
