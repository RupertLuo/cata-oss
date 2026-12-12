#!/usr/bin/env python3
# Boundary: deterministic PPT Pro page-scaffold planning adapter; never authors slide content or owns product state.
"""Append the finance layout-geometry scaffold to an upstream page context.

Boundary: deterministic standalone Skill planning adapter. It preserves the
vendored page-context output byte-for-byte, then appends a compact finance
authoring contract plus prior-page actual-composition evidence. It does not
choose a layout, write SVG, infer page meaning, or modify Catalyst product state.
"""

from __future__ import annotations

import json
import hashlib
from pathlib import Path
import sys


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))
PRESENTATION_ENGINE_ROOT = SKILL_ROOT / "scripts" / "presentation_engine"
if str(PRESENTATION_ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(PRESENTATION_ENGINE_ROOT))

from scripts.engine_paths import engine_environment, resolve_engine_paths
from scripts.author.deterministic_failure_receipt import require_mutation_allowed
from scripts import process_control as PROCESS
from project_canvas import ProjectCanvas, resolve_project_canvas
from project_specs import parse_markdown_artifact
from template_frame_pack import area_attribute, frame_geometry_from_svg
from scripts.validate.typography_contract import (
    TARGET_BODY_MEDIAN_PX,
    TARGET_TITLE_PX,
    author_body_median_minimum,
    author_title_minimum,
)


ENGINE_PATHS = resolve_engine_paths(SKILL_ROOT)
PROJECT_MANAGER = ENGINE_PATHS.scripts / "project_manager.py"
TEMPLATE_ROOT = SKILL_ROOT / "assets" / "templates"
DEFAULTS_PATH = TEMPLATE_ROOT / "finance-defaults.json"
CONTRACT_SCHEMA = "catalyst.finance-layout-geometry-authoring.v1"
EVIDENCE_SCHEMA = "catalyst.finance-layout-geometry-scaffold-evidence.v1"
DIVERSITY_SCHEMA = "catalyst.actual-layout-diversity-report.v1"
STRUCTURAL_ROLES = {
    "cover",
    "agenda",
    "section-divider",
    "section",
    "closing",
    "appendix-divider",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def canonical_sha256(payload: object) -> str:
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def load_geometry_defaults() -> dict[str, float | int | bool]:
    """Read geometry thresholds from the finance policy overlay."""
    payload = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    visual = payload["visual"]
    return {
        "min_occupancy": float(visual["effective_content_occupancy_min"]),
        "tolerance": float(visual["layout_alignment_tolerance_px"]),
        "min_content_bottom": float(visual["content_box_bottom_min_ratio"]),
        "max_bottom_gap": float(visual["bottom_dead_zone_max_ratio"]),
        "contract_version": int(visual["layout_contract_version"]),
        "container_required": bool(visual["container_integrity_required"]),
        "container_clearance": float(visual["container_text_clearance_px"]),
    }


def extract_page_context(bundle: str) -> dict[str, object] | None:
    """Read the current page context from the first upstream bundle part."""
    marker = "<<<page-context:stdout:page-context>>>"
    end_marker = "<<<end:page-context>>>"
    start = bundle.find(marker)
    if start < 0:
        return None
    start += len(marker)
    end = bundle.find(end_marker, start)
    if end < 0:
        return None
    try:
        payload = json.loads(bundle[start:end].strip())
    except json.JSONDecodeError:
        return None
    return payload if isinstance(payload, dict) else None


def extract_page_rhythm(bundle: str) -> str | None:
    """Read the current page rhythm from the first page-context bundle part."""
    payload = extract_page_context(bundle)
    if payload is None:
        return None
    page_context = payload.get("page_context")
    if not isinstance(page_context, dict):
        return None
    rhythm = page_context.get("rhythm")
    return str(rhythm) if rhythm else None


def extract_page_role(bundle: str) -> str:
    """Read the planner-owned page role from the upstream page context."""
    payload = extract_page_context(bundle)
    page_context = payload.get("page_context") if isinstance(payload, dict) else None
    role = page_context.get("role") if isinstance(page_context, dict) else None
    return str(role or "content").strip().casefold()


def _section_fields(project: Path, heading: str) -> dict[str, str]:
    sections = parse_markdown_artifact(
        project / "spec_lock.md",
        report_duplicate_fields=True,
    )
    matches = [
        item
        for item in sections
        if str(item.get("heading") or "").strip().casefold() == heading.casefold()
    ]
    if len(matches) != 1:
        raise ValueError(f"spec_lock.md requires one {heading} section")
    fields = matches[0].get("fields")
    return dict(fields) if isinstance(fields, dict) else {}


def _number_fields(raw: str, expected: int, label: str) -> list[float]:
    try:
        values = [float(item.strip()) for item in raw.split(",")]
    except ValueError as exc:
        raise ValueError(f"{label} must contain numeric comma-separated values") from exc
    if len(values) != expected:
        raise ValueError(f"{label} must contain exactly {expected} values")
    return values


def load_content_header_contract(
    project: Path,
    page: str,
    page_role: str,
    template_binding: dict[str, object] | None,
) -> dict[str, object]:
    """Project the Planning-owned title-bar contract into one page scaffold."""
    if page == "P01":
        return {
            "mode": "semantic-title-only",
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "max_lines": 2,
            "instruction": (
                "Use exactly one editable semantic title text with a pptx-title-* id. "
                "Cover composition remains otherwise unconstrained."
            ),
        }
    if page_role in STRUCTURAL_ROLES:
        return {
            "mode": "not-applicable",
            "require_semantic_title": False,
            "reason": f"structural page role: {page_role}",
        }
    if (
        isinstance(template_binding, dict)
        and template_binding.get("mode") == "structured"
        and template_binding.get("frame_role") == "body"
    ):
        raw_title_area = template_binding.get("title_safe_area")
        title_area = (
            [
                float(raw_title_area[key])
                for key in ("x", "y", "width", "height")
            ]
            if isinstance(raw_title_area, dict)
            and all(key in raw_title_area for key in ("x", "y", "width", "height"))
            else raw_title_area
        )
        return {
            "mode": "native-title-placeholder",
            "require_semantic_title": True,
            "semantic_locator": "native-title-or-pptx-title-id",
            "title_area": title_area,
            "max_lines": 1,
            "forbid_other_title_zone_text": True,
            "instruction": (
                "Use exactly one native editable title placeholder as the main title. "
                "Keep it on one visible line by shortening the wording while preserving "
                "the core assertion. Do not add a subtitle, eyebrow, or title-zone page number."
            ),
        }

    fields = _section_fields(project, "content_header")
    if fields.get("scope") != "flat-content-pages" or fields.get("variant") != "main-title-only":
        raise ValueError("content_header must declare flat-content-pages/main-title-only")
    title_area = _number_fields(fields.get("title_area", ""), 4, "content_header.title_area")
    title_anchor = _number_fields(fields.get("title_anchor", ""), 2, "content_header.title_anchor")
    rule_geometry = _number_fields(
        fields.get("rule_geometry", ""), 4, "content_header.rule_geometry"
    )
    if title_area[2] <= 0 or title_area[3] <= 0:
        raise ValueError("content_header.title_area must have positive width and height")
    if rule_geometry[2] <= 0 or rule_geometry[3] <= 0:
        raise ValueError("content_header.rule_geometry must have positive width and height")
    return {
        "mode": "flat-main-title-only",
        "require_semantic_title": True,
        "semantic_locator": "pptx-title-id-prefix",
        "title_area": title_area,
        "title_anchor": title_anchor,
        "title_id_prefix": fields.get("title_id_prefix", "pptx-title-"),
        "font_family": fields.get("title_font_family"),
        "font_size": float(fields.get("title_font_size", "0")),
        "line_height": float(fields.get("title_line_height", "0")),
        "font_weight": fields.get("title_font_weight"),
        "color": fields.get("title_color"),
        "rule_shape": fields.get("rule_shape"),
        "rule_id_prefix": fields.get("rule_id_prefix"),
        "rule_geometry": rule_geometry,
        "rule_color": fields.get("rule_color"),
        "max_lines": int(fields.get("max_lines", "0")),
        "forbid_other_title_zone_text": True,
        "forbidden_elements": ["subtitle", "eyebrow", "title-zone-page-number"],
        "root_attributes": {
            "data-catalyst-title-safe-area": ",".join(f"{value:g}" for value in title_area),
            "data-catalyst-require-semantic-title": "true",
        },
        "instruction": (
            "Use this exact title bar on every ordinary flat content page: one main "
            "title plus one editable rect named with rule_id_prefix at rule_geometry "
            "and filled with rule_color. Keep one "
            "main title only, with no subtitle, eyebrow, or page number in title_area; "
            "shorten the wording while preserving the core assertion so the title stays "
            "on one visible line. Treat title_area as a validation envelope, not reserved "
            "blank space, and begin the body composition compactly below the rule. Do not "
            "wrap or change the locked font and bar geometry."
        ),
    }


def load_typography_contract(project: Path) -> dict[str, object]:
    """Expose the same locked targets and export floors used by typography QA."""
    fields = _section_fields(project, "typography")
    try:
        body = float(fields["body"])
        title = float(fields["title"])
    except (KeyError, ValueError) as exc:
        raise ValueError("spec_lock typography body/title must be numeric") from exc
    return {
        "locked_body_px": body,
        "locked_title_px": title,
        "minimum_body_median_px": author_body_median_minimum(body),
        "minimum_title_px": author_title_minimum(title),
        "production_target_body_median_px": TARGET_BODY_MEDIAN_PX,
        "production_target_title_px": TARGET_TITLE_PX,
        "instruction": (
            "Treat the locked sizes as the normal authoring targets. Expand or simplify "
            "the layout before reducing text; the minimum body median and title values "
            "are Hard export floors, not suggested targets."
        ),
    }


def _page_number(value: object) -> int:
    return int(str(value).strip().lstrip("Pp"))


def _planned_pages(project: Path) -> list[dict[str, object]]:
    plan_path = project / "deck_plan.json"
    payload = json.loads(plan_path.read_text(encoding="utf-8"))
    raw_pages = (
        payload.get("slides")
        if isinstance(payload.get("slides"), list)
        else payload.get("pages")
    )
    return [item for item in (raw_pages or []) if isinstance(item, dict)]


def load_actual_composition_history(project: Path, page: str) -> dict[str, object]:
    """Load the latest passed per-page geometry report before authoring ``page``."""
    project = project.resolve()
    current = _page_number(page)
    prior_content: list[int] = []
    for index, planned in enumerate(_planned_pages(project), start=1):
        number = _page_number(planned.get("slide_number", planned.get("page", index)))
        if number >= current:
            continue
        role = str(planned.get("role") or "content")
        if role not in STRUCTURAL_ROLES:
            prior_content.append(number)
    if not prior_content:
        return {
            "status": "no-prior-content",
            "recent_pages": [],
            "avoid_next": {"motifs": [], "silhouettes": []},
        }

    previous = max(prior_content)
    previous_page = f"P{previous:02d}"
    report_path = (
        project / "analysis" / "layout-diversity" / f"{previous_page}.report.json"
    )
    if not report_path.is_file():
        raise FileNotFoundError(
            f"missing actual-composition report for prior content page {previous_page}: "
            f"{report_path}; run layout-diversity-check after rendering that page"
        )
    report = json.loads(report_path.read_text(encoding="utf-8"))
    if report.get("schema") != DIVERSITY_SCHEMA:
        raise ValueError(f"unsupported layout-diversity report schema: {report_path}")
    if report.get("status") != "passed":
        raise ValueError(
            f"prior content page {previous_page} has not passed actual layout diversity"
        )
    if str(report.get("current_page") or "").upper() != previous_page:
        raise ValueError(
            f"layout-diversity report is not scoped through {previous_page}: {report_path}"
        )
    previous_svg = project / "svg_output" / f"{previous_page}.svg"
    fingerprint = report.get("source_fingerprint")
    raw_files = fingerprint.get("files") if isinstance(fingerprint, dict) else []
    source_files = {
        str(item.get("file")): str(item.get("sha256"))
        for item in raw_files or []
        if isinstance(item, dict)
    }
    if not previous_svg.is_file() or source_files.get(previous_svg.name) != sha256(previous_svg):
        raise ValueError(
            f"layout-diversity report is stale for prior content page {previous_page}"
        )

    recent = [
        {
            "page": str(item.get("page")),
            "silhouette": str(item.get("silhouette")),
            "motifs": [str(value) for value in item.get("motifs", [])],
        }
        for item in (report.get("pages") or [])
        if isinstance(item, dict)
        and str(item.get("role") or "content") not in STRUCTURAL_ROLES
    ][-6:]
    last_motifs = set(recent[-1]["motifs"]) if recent else set()
    motifs_to_avoid: list[str] = []
    if "right-rail" in last_motifs:
        motifs_to_avoid.append("right-rail")
    if len(recent) >= 2 and all(
        "bottom-strip" in set(item["motifs"]) for item in recent[-2:]
    ):
        motifs_to_avoid.append("bottom-strip")
    silhouette_counts: dict[str, int] = {}
    for item in recent[-5:]:
        silhouette = str(item["silhouette"])
        silhouette_counts[silhouette] = silhouette_counts.get(silhouette, 0) + 1
    silhouettes_to_avoid = sorted(
        silhouette for silhouette, count in silhouette_counts.items() if count >= 2
    )
    return {
        "status": "ready",
        "previous_content_page": previous_page,
        "report": report_path.relative_to(project).as_posix(),
        "report_sha256": sha256(report_path),
        "recent_pages": recent,
        "avoid_next": {
            "motifs": motifs_to_avoid,
            "silhouettes": silhouettes_to_avoid,
        },
        "instruction": (
            "Use avoid_next as strong authoring guidance and inspect the rendered "
            "deck rhythm. Reuse is allowed when the page logic benefits; do not "
            "mechanically rename, recolor, or distort a sound composition merely "
            "to appear different."
        ),
    }


def load_template_binding(project: Path, page: str) -> dict[str, object] | None:
    """Project one planner-owned native identity into the page scaffold."""
    plan_path = project / "analysis" / "template_inheritance_plan.json"
    if not plan_path.is_file():
        return None
    payload = json.loads(plan_path.read_text(encoding="utf-8"))
    pages = payload.get("pages") if isinstance(payload, dict) else None
    matches = [
        item
        for item in pages
        if isinstance(item, dict) and item.get("page") == page
    ] if isinstance(pages, list) else []
    if len(matches) != 1:
        raise ValueError(f"template inheritance plan has no unique mapping for {page}")
    item = matches[0]
    prototype = item.get("materialized_prototype")
    prototype_path = (
        project / "templates" / f"{Path(str(prototype)).stem}.svg"
        if isinstance(prototype, str)
        else None
    )
    geometry = (
        frame_geometry_from_svg(prototype_path)
        if prototype_path is not None and prototype_path.is_file()
        else {}
    )
    root_attributes = {
        "data-pptx-master": item.get("master_key"),
        "data-pptx-master-name": item.get("master_name"),
        "data-pptx-layout": item.get("layout_key"),
        "data-pptx-layout-name": item.get("layout_name"),
        "data-pptx-show-inherited-shapes": str(
            bool(item.get("show_inherited_shapes", True))
        ).lower(),
        "data-pptx-show-master-shapes": "true",
    }
    root_attributes.update(
        geometry.get("root_attributes")
        if isinstance(geometry.get("root_attributes"), dict)
        else {}
    )
    return {
        "mode": "structured",
        "source_prototype": item.get("source_prototype"),
        "materialized_prototype": prototype,
        "prototype_path": (
            prototype_path.relative_to(project).as_posix()
            if prototype_path is not None and prototype_path.is_file()
            else None
        ),
        "prototype_sha256": (
            sha256(prototype_path)
            if prototype_path is not None and prototype_path.is_file()
            else None
        ),
        "root_attributes": root_attributes,
        "frame_role": geometry.get("frame_role"),
        "title_safe_area": geometry.get("title_safe_area"),
        "content_safe_area": geometry.get("content_safe_area"),
        "header_bottom": geometry.get("header_bottom"),
        "instruction": (
            "These values are planner-owned. Preserve them exactly on the root SVG; "
            "edit the preseeded prototype rather than reconstructing its identity."
        ),
    }


def build_geometry_contract(
    page: str,
    rhythm: str | None,
    actual_composition_history: dict[str, object] | None = None,
    *,
    scaffold_kind: str = "authoritative",
    template_binding: dict[str, object] | None = None,
    canvas: ProjectCanvas | None = None,
    content_header: dict[str, object] | None = None,
    typography_contract: dict[str, object] | None = None,
) -> dict[str, object]:
    """Return an authoring scaffold without prescribing page composition."""
    if scaffold_kind not in {"authoritative", "candidate-provisional"}:
        raise ValueError(f"unsupported scaffold kind: {scaffold_kind}")
    defaults = load_geometry_defaults()
    resolved_canvas = canvas or resolve_project_canvas(Path.cwd())
    compiled_content_area = (
        template_binding.get("content_safe_area")
        if isinstance(template_binding, dict)
        and template_binding.get("mode") == "structured"
        and template_binding.get("frame_role") == "body"
        and isinstance(template_binding.get("content_safe_area"), dict)
        else None
    )
    content_box_attribute = (
        area_attribute(compiled_content_area)
        if isinstance(compiled_content_area, dict)
        else "<x,y,width,height>"
    )
    return {
        "schema": CONTRACT_SCHEMA,
        "page": page,
        "scaffold_kind": scaffold_kind,
        "page_rhythm": rhythm,
        "actual_composition_history": actual_composition_history or {
            "status": "not-provided",
            "recent_pages": [],
            "avoid_next": {"motifs": [], "silhouettes": []},
        },
        "template_binding": template_binding or {
            "mode": "flat",
            "instruction": "No native Master/Layout binding is required for this page.",
        },
        "content_header": content_header or {
            "mode": "not-applicable",
            "require_semantic_title": False,
        },
        "typography_contract": typography_contract or {
            "status": "not-provided",
        },
        "principle": "declare the geometry implied by this page's logic; do not force a universal template",
        "svg_authoring_contract": {
            "output": (
                "one self-contained editable SVG page with viewBox "
                f"{resolved_canvas.viewbox}"
            ),
            "authority_order": [
                "page_context for the page conclusion, facts, hierarchy, and communication move",
                "design_spec and spec_lock for deck-wide visual and template decisions",
                "this scaffold for mechanical SVG and geometry requirements",
            ],
            "required": [
                "Keep all final visible text, numbers, shapes, charts, tables, and image references in the SVG.",
                "Keep each semantic paragraph in one text element and use positioned tspan children for visual wrapping.",
                "Use editable SVG text and geometry; a whole-page bitmap is forbidden.",
                "Use the page role and flat/structured identity already declared by page_context and spec_lock.",
                "For structured pages, preserve every root attribute and prototype identity in template_binding exactly.",
                "For structured body pages, keep the semantic title on one visible line inside template_binding.title_safe_area, the compiler-owned title safe area. Shorten the wording while preserving the core assertion; do not wrap it, move it into the body, or add a subtitle.",
                "For every page where content_header.require_semantic_title is true, use exactly one editable semantic title and follow content_header. Ordinary flat content pages use the identical main-title-only bar; do not add a subtitle, eyebrow, or title-zone page number.",
                "Use typography_contract.locked_body_px and locked_title_px as normal authoring sizes. Never go below minimum_body_median_px or minimum_title_px; expand or simplify the layout first.",
                "Keep authored body content at or below template_binding.header_bottom and inside template_binding.content_safe_area when those compiler-owned bounds are present.",
                "On a structured body page, data-layout-content-box must match the full compiled content safe area exactly; the safe area is the usable authoring canvas, not a container to inset again.",
                "Avoid editable connector or curve paths crossing text. Treat a detected connector-text collision as one localized repair target; if the editable connector still collides after that repair, retain editability and disclose a delivery warning instead of redrawing unrelated content or blocking the whole deck.",
                "Show short sources on the page when the page brief requires them; never invent facts or citations.",
                "Choose the page-specific topology, reading path, visual center, and evidence placement yourself.",
                "When the presentation language is Chinese, do not add decorative English translations, all-caps brows, bilingual repeats, or COMPANY · 02-style page labels. Keep official names, product/model names, established industry or finance acronyms, protocols, units, and formulas that carry information; bilingual text is allowed only when the user or a traceable strict template explicitly requires it.",
                "Never render facts.json value/unit/period fields, numeric-anchor checklists, semicolon-delimited number lists, or labels such as 核验口径 as a machine-facing verification layer. A numeric anchor's reader-facing label is the intended visible subset; place its values naturally in the corresponding chart, KPI, annotation, or prose.",
                "Do not use marker-start/marker-end in generated page SVG. Draw arrow shafts and arrowheads as separate filled polygons so Office conversion cannot drop or duplicate line ends.",
                "Do not use C/S/Q/T/A commands in open stroked paths. Approximate data curves with independent straight segments; keep decorative curves only as closed filled shapes.",
                "Keep connector routes as separate filled polygon segments with independent triangle arrowheads. Do not encode a multi-turn connector or an arrow shaft as one line, polyline, or complex path.",
            ],
            "forbidden": [
                "foreignObject, scripts, animation, <style> blocks, class-based styling, external stylesheets, unresolved references, or unsupported filters",
                "marker-start/marker-end, open stroked Bézier/arc paths, or one-path multi-turn connectors in generated page linework",
                "a universal card grid, recipe, or coordinate template imposed by this scaffold",
                "reading validator/parser source or another Skill to guess mechanical requirements",
            ],
            "completion": (
                "Write only the assigned SVG candidate; the workflow runs the authoritative "
                "quality, geometry, and financial-text gates."
            ),
        },
        "content_page": {
            "root_attributes": {
                "data-layout-content-box": content_box_attribute,
                "data-layout-min-occupancy": f"{defaults['min_occupancy']:g}",
                "data-layout-tolerance": f"{defaults['tolerance']:g}",
                "data-layout-min-content-bottom-ratio": f"{defaults['min_content_bottom']:g}",
                "data-layout-max-bottom-gap-ratio": f"{defaults['max_bottom_gap']:g}",
                "data-layout-contract-version": str(defaults["contract_version"]),
                "data-layout-container-check": (
                    "required" if defaults["container_required"] else "optional"
                ),
            },
            "required_relationships": [
                "Use one shared data-layout-align-x token for a meaningful common left/right edge.",
                "Use one shared data-layout-align-y token only for separate elements that must share the same top, bottom, center, or text baseline Y coordinate. Never reuse one align-y token across vertically stacked rows, timeline steps, or economics rails whose Y positions are intentionally different.",
                "Mark every real evidence region with data-layout-occupancy-zone='true'.",
                "Extend the effective content box through the body safe area; do not shorten it to hide unused lower-page space.",
                "Keep the final evidence zone within the declared maximum bottom gap from the content-box bottom.",
                "Wrap every card, chart panel, axis panel, timeline band, and conclusion band in data-layout-container='<stable-id>' with a local data-layout-safe-box='x,y,width,height'.",
                "Mark lines, paths, markers, and step connectors that must not cross text as data-layout-obstacle='true'; keep text outside the configured clearance.",
                "A deliberate container or obstacle overlap needs an element-level exemption and a specific data-layout-container-exemption-reason.",
            ],
            "authoring_order": [
                "Choose the page logic and composition first.",
                "Set the effective content box from the actual title/body/footer geometry.",
                "Add alignment tokens only to relationships the page intends to preserve; vertical sequence is not Y alignment.",
                "Declare each module's real text-safe box before placing labels, numbers, markers, or connector paths.",
                "Expand evidence geometry before reducing font size when occupancy is low.",
            ],
        },
        "controlled_exemption": {
            "allowed": ["cover", "section", "signoff"],
            "root_attributes": {
                "data-layout-geometry-exempt": "<cover|section|signoff>",
                "data-layout-exemption-reason": "<specific compositional reason>",
            },
            "rule": "anchor rhythm alone never grants an exemption; ordinary content and TOC pages still declare geometry",
        },
        "completion_gate": "run layout-geometry-check on this SVG before advancing",
    }


def build_scaffold_evidence(
    project: Path,
    page: str,
    contract: dict[str, object],
    *,
    scaffold_kind: str = "authoritative",
) -> dict[str, object]:
    """Bind one scaffold to the exact planning inputs used before authoring."""
    project = project.resolve()
    design_spec = project / "design_spec.md"
    spec_lock = project / "spec_lock.md"
    upstream_usage = project / "analysis" / "page-context" / f"{page}.usage.json"
    missing = [
        path
        for path in (design_spec, spec_lock, upstream_usage, DEFAULTS_PATH)
        if not path.is_file()
    ]
    if missing:
        raise FileNotFoundError(
            "cannot record finance page scaffold; missing: "
            + ", ".join(str(path) for path in missing)
        )
    inputs: dict[str, object] = {
        "design_spec": {
            "path": "design_spec.md",
            "sha256": sha256(design_spec),
        },
        "spec_lock": {
            "path": "spec_lock.md",
            "sha256": sha256(spec_lock),
        },
        "finance_defaults": {
            "path": str(DEFAULTS_PATH.resolve()),
            "sha256": sha256(DEFAULTS_PATH),
        },
        "upstream_page_context_usage": {
            "path": f"analysis/page-context/{page}.usage.json",
            "sha256": sha256(upstream_usage),
        },
    }
    history = contract.get("actual_composition_history")
    if isinstance(history, dict) and history.get("status") == "ready":
        report_relative = str(history.get("report") or "")
        report = project / report_relative
        expected_hash = str(history.get("report_sha256") or "")
        if not report.is_file() or sha256(report) != expected_hash:
            raise ValueError("actual-composition history changed before scaffold receipt")
        inputs["prior_actual_composition"] = {
            "path": report_relative,
            "sha256": expected_hash,
        }
    return {
        "schema": EVIDENCE_SCHEMA,
        "page": page,
        "scaffold_kind": scaffold_kind,
        "output_mode": "bundle",
        "contract": contract,
        "contract_sha256": canonical_sha256(contract),
        "inputs": inputs,
    }


def record_scaffold_evidence(
    project: Path,
    page: str,
    contract: dict[str, object],
    *,
    scaffold_kind: str = "authoritative",
) -> Path:
    """Write the replaceable per-page audit sidecar after upstream succeeds."""
    payload = build_scaffold_evidence(
        project,
        page,
        contract,
        scaffold_kind=scaffold_kind,
    )
    suffix = "candidate-scaffold" if scaffold_kind == "candidate-provisional" else "scaffold"
    output = project.resolve() / "analysis" / "layout-geometry" / f"{page}.{suffix}.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return output


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] in {"-h", "--help", "help"}:
        print(
            "Usage: page_geometry_context.py <project> P<NN> "
            "[page-context arguments...]"
        )
        return 0 if len(argv) >= 2 else 2
    if not PROJECT_MANAGER.is_file():
        print(f"Frozen project manager is missing: {PROJECT_MANAGER}", file=sys.stderr)
        return 3

    project, page = argv[1], argv[2]
    project_path = Path(project).resolve()
    try:
        require_mutation_allowed(project_path, f"scaffold {page}")
    except RuntimeError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 1
    forwarded = list(argv[3:])
    candidate_provisional = "--candidate-provisional" in forwarded
    if candidate_provisional:
        forwarded.remove("--candidate-provisional")
    if "--bundle" not in forwarded:
        forwarded.append("--bundle")
    process = PROCESS.run(
        [
            sys.executable,
            str(PROJECT_MANAGER),
            "page-context",
            project,
            page,
            *forwarded,
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=engine_environment(ENGINE_PATHS),
        category="validator",
        label="page-geometry-context",
        receipt_dir=project_path / "analysis" / "process-timeouts",
    )
    if process.stdout:
        sys.stdout.write(process.stdout.rstrip("\n"))
        sys.stdout.write("\n")
    if process.returncode != 0:
        if process.stderr:
            sys.stderr.write(process.stderr)
        return process.returncode

    page_payload = extract_page_context(process.stdout)
    normalized_page = (
        str(page_payload.get("page"))
        if page_payload is not None and page_payload.get("page")
        else page
    )
    try:
        composition_history = (
            {
                "status": "candidate-provisional",
                "recent_pages": [],
                "avoid_next": {"motifs": [], "silhouettes": []},
                "instruction": (
                    "This scaffold is only for parallel candidate preparation. "
                    "Before the page receives a formal authoring lease, the workflow "
                    "will replace it with an authoritative scaffold bound to the "
                    "latest prior-page actual-composition report."
                ),
            }
            if candidate_provisional
            else load_actual_composition_history(Path(project), normalized_page)
        )
        scaffold_kind = (
            "candidate-provisional" if candidate_provisional else "authoritative"
        )
        page_role = extract_page_role(process.stdout)
        template_binding = load_template_binding(project_path, normalized_page)
        contract = build_geometry_contract(
            normalized_page,
            extract_page_rhythm(process.stdout),
            composition_history,
            scaffold_kind=scaffold_kind,
            template_binding=template_binding,
            canvas=resolve_project_canvas(project_path),
            content_header=load_content_header_contract(
                project_path,
                normalized_page,
                page_role,
                template_binding,
            ),
            typography_contract=load_typography_contract(project_path),
        )
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
        print(f"Failed to load actual composition history: {exc}", file=sys.stderr)
        return 4
    if "--record-usage" in forwarded:
        try:
            record_scaffold_evidence(
                Path(project),
                normalized_page,
                contract,
                scaffold_kind=scaffold_kind,
            )
        except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
            print(f"Failed to record finance page scaffold: {exc}", file=sys.stderr)
            return 4
    print("<<<finance-layout-geometry:generated-authoring-contract>>>")
    print(json.dumps(contract, ensure_ascii=False, separators=(",", ":")))
    print("<<<end:finance-layout-geometry>>>")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
