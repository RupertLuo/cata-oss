#!/usr/bin/env python3
"""Boundary: deterministic PPT Pro Planning contract compilation.

This module is the single field authority for Planning completion schemas,
semantic diagnostics, and canonical planning contracts. It does not choose
presentation conclusions, evidence, visual direction, composition, or rhythm.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any


PLANNING_CONTRACT_SCHEMA = "catalyst.ppt-planning-contract.v1"
PLANNING_SEMANTIC_INPUT_SCHEMA = "catalyst.ppt-planning-semantic-input.v1"
PLANNING_SEMANTIC_INPUT_PATH = Path("analysis/planning_semantic_input.json")
PAGE_RHYTHMS = ("anchor", "breathing", "dense")
MODES = ("briefing", "custom", "instructional", "narrative", "pyramid", "showcase")
COLOR_KEYS = ("background", "primary", "accent", "text")
COLOR_DEFAULTS = {
    "background": "#FFFFFF",
    "primary": "#17324D",
    "accent": "#2E6F95",
    "text": "#17212B",
}
STRUCTURAL_ROLES = frozenset(
    {
        "cover",
        "agenda",
        "section-divider",
        "section",
        "closing",
        "appendix-divider",
    }
)
CANONICAL_PAGE_ROLES = (
    "cover",
    "agenda",
    "section-divider",
    "section",
    "content",
    "closing",
    "appendix-divider",
)
ROLE_ALIASES = {
    "title": "cover",
    "title-page": "cover",
    "toc": "agenda",
    "divider": "section-divider",
    "section-divider": "section-divider",
    "ending": "closing",
}
SLIDE_COMPILER_OWNED_FIELDS = {
    "slide_number",
    "supporting_fact_ids",
    "density_target",
    "speaker_note_points",
    "layout_prototype",
    "template_layout_binding",
    "source_slide",
}


def _read_object(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    return value if isinstance(value, dict) else None


def _nonempty_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _canonical_token(value: object) -> str:
    return "-".join(
        part
        for part in re.split(r"[\s_-]+", str(value or "").strip().casefold())
        if part
    )


def canonical_page_role(value: object) -> str:
    """Normalize only explicit role aliases into the closed page-role enum."""
    token = _canonical_token(value)
    return ROLE_ALIASES.get(token, token)


def _expected_slide_count(project: Path) -> int | None:
    spec = _read_object(project / "presentation_spec.json") or {}
    length = spec.get("length")
    slides = length.get("slides") if isinstance(length, dict) else None
    if isinstance(slides, int) and slides > 0:
        return slides
    create = _read_object(project / "analysis/create_contract.json") or {}
    slides = create.get("slides")
    return slides if isinstance(slides, int) and slides > 0 else None


def _workflow_route(project: Path) -> str | None:
    spec = _read_object(project / "presentation_spec.json") or {}
    route = spec.get("workflow_route")
    if route in {"direct-create", "full-create"}:
        return str(route)
    create = _read_object(project / "analysis/create_contract.json") or {}
    route = create.get("workflow_route")
    return str(route) if route in {"direct-create", "full-create"} else None


def _structured_template(project: Path) -> bool:
    return _template_adherence(project) in {"strict", "brand-recompose"}


def _template_adherence(project: Path) -> str | None:
    spec = _read_object(project / "presentation_spec.json") or {}
    value = spec.get("template_adherence")
    return str(value) if value in {"strict", "brand-recompose"} else None


def _template_manifest(project: Path) -> dict[str, Any] | None:
    for path in (
        project / "template_source/template_manifest.json",
        project / "templates/template_manifest.json",
    ):
        value = _read_object(path)
        if value is not None:
            return value
    return None


def _prototype_catalog(project: Path) -> dict[str, dict[str, Any]]:
    manifest = _template_manifest(project) or {}
    prototypes = manifest.get("prototypes")
    if not isinstance(prototypes, list):
        return {}
    policy = _template_adherence(project)
    catalog = {
        str(item["id"]): dict(item)
        for item in prototypes
        if isinstance(item, dict)
        and _nonempty_text(item.get("id"))
        and (
            (
                isinstance(item.get("source_slide"), int)
                and int(item["source_slide"]) > 0
            )
            or (
                _nonempty_text(item.get("layout"))
                and _nonempty_text(item.get("master"))
            )
        )
    }
    if policy == "strict":
        return {
            key: item
            for key, item in catalog.items()
            if isinstance(item.get("source_slide"), int)
            and int(item["source_slide"]) > 0
        }
    if policy == "brand-recompose":
        return {
            key: item
            for key, item in catalog.items()
            if not isinstance(item.get("source_slide"), int)
            and _nonempty_text(item.get("layout"))
            and _nonempty_text(item.get("master"))
        }
    return catalog


def planning_completion_schema(project: Path) -> dict[str, object]:
    """Return the exact minimal model-owned Planning payload schema."""
    structured = _structured_template(project)
    needs_strategist = _workflow_route(project) == "full-create" or structured
    slide_properties: dict[str, object] = {
        "role": {
            "type": "string",
            "enum": list(CANONICAL_PAGE_ROLES),
            "description": (
                "closed structural classifier; use content for every ordinary content page "
                "and put descriptive meaning in title, key_message, and page_necessity"
            ),
        },
        "title": {"type": "string", "description": "conclusion-led title"},
        "key_message": {"type": "string", "description": "single page conclusion"},
        "page_necessity": {"type": "string", "description": "why this page must exist"},
        "evidence": {
            "type": "object",
            "description": "required for non-structural pages",
            "properties": {
                "primary": {
                    "type": "object",
                    "required": ["carrier", "fact_ids"],
                    "properties": {
                        "carrier": {"type": "string"},
                        "fact_ids": {"type": "array", "items": {"type": "string"}},
                    },
                },
                "supporting": {
                    "type": "array",
                    "description": (
                        "supporting evidence regions; each region must retain at least one "
                        "fact_id not already assigned to primary or an earlier supporting "
                        "region on the same page"
                    ),
                    "items": {
                        "type": "object",
                        "required": ["fact_ids"],
                        "properties": {
                            "fact_ids": {
                                "type": "array",
                                "items": {"type": "string"},
                                "description": (
                                    "verified/qualified evidence-mapped Fact IDs that remain "
                                    "distinct after page-level evidence deduplication"
                                ),
                            }
                        },
                    },
                },
            },
        },
        "visual_or_data_plan": {
            "type": "string",
            "description": "model-authored visual center and composition intent",
        },
        "content_surface": {
            "type": "object",
            "description": "required for non-structural pages; owns visible logic and hierarchy",
        },
        "page_rhythm": {"type": "string", "enum": list(PAGE_RHYTHMS)},
        "transition_to_next": {"type": "string"},
    }
    if structured:
        catalog = _prototype_catalog(project)
        if not catalog:
            raise ValueError(
                "template capability catalog is missing or empty for prototypes eligible for "
                f"template_adherence={_template_adherence(project)!r}; run deterministic "
                "template preparation or select a compatible adherence policy"
            )
        slide_properties["prototype_choice"] = {
            "type": "string",
            "enum": sorted(catalog),
            "description": "model-selected template prototype; compiler binds page/source/layout",
        }
    properties: dict[str, object] = {
        "deck_title": {"type": "string"},
        "deck_purpose": {"type": "string"},
        "audience": {"type": "string"},
        "communication_intent": {"type": "string"},
        "audience_outcome": {"type": "string"},
        "core_message": {"type": "string"},
        "mode": {"type": "string", "enum": list(MODES)},
        "visual_style": {"type": "string"},
        "colors": {
            "type": "object",
            "description": (
                "optional color judgment with precedence: explicit user or selected-template "
                "colors, verified official brand colors, necessary semantic colors, then the "
                "sober deep-navy finance default. Without higher-priority evidence, omit keys "
                "to use deterministic defaults; do not add green, yellow, orange, or red as "
                "free decoration. Brand and semantic exceptions remain allowed."
            ),
            "additionalProperties": False,
            "properties": {
                key: {"type": "string", "pattern": "^#[0-9A-Fa-f]{6}$"}
                for key in COLOR_KEYS
            },
        },
        "slides": {
            "type": "array",
            "minItems": _expected_slide_count(project),
            "maxItems": _expected_slide_count(project),
            "items": {
                "type": "object",
                "required": [
                    "role",
                    "title",
                    "key_message",
                    "page_necessity",
                    "visual_or_data_plan",
                    "page_rhythm",
                    "transition_to_next",
                ],
                "properties": slide_properties,
                "additionalProperties": False,
            },
        },
    }
    required = [
        "deck_title",
        "deck_purpose",
        "audience",
        "communication_intent",
        "audience_outcome",
        "core_message",
        "visual_style",
        "slides",
    ]
    if needs_strategist:
        properties["strategist"] = {
            "type": "object",
            "required": [
                "selection_rationale",
                "section_rhythm",
                "page_logic",
                "visual_language",
            ],
            "properties": {
                field: {"type": "string"}
                for field in (
                    "selection_rationale",
                    "section_rhythm",
                    "page_logic",
                    "visual_language",
                )
            },
            "additionalProperties": False,
        }
        required.append("strategist")
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Catalyst PPT Pro Planning semantic completion",
        "type": "object",
        "required": required,
        "properties": properties,
        "additionalProperties": False,
    }


def _fact_index(project: Path) -> tuple[dict[str, dict[str, Any]], set[str]]:
    facts_payload = _read_object(project / "facts.json") or {}
    evidence_payload = _read_object(project / "evidence_map.json") or {}
    facts = facts_payload.get("facts")
    mappings = evidence_payload.get("mappings")
    fact_by_id = {
        str(item["id"]): item
        for item in facts if isinstance(item, dict) and _nonempty_text(item.get("id"))
    } if isinstance(facts, list) else {}
    mapped = {
        str(item["fact_id"])
        for item in mappings
        if isinstance(item, dict) and _nonempty_text(item.get("fact_id"))
    } if isinstance(mappings, list) else set()
    return fact_by_id, mapped


def _fact_id_paths(value: object, path: str) -> list[tuple[str, object]]:
    found: list[tuple[str, object]] = []
    if isinstance(value, dict):
        for key, child in value.items():
            child_path = f"{path}.{key}" if path else key
            if key == "fact_ids":
                if isinstance(child, list):
                    found.extend((f"{child_path}[{index}]", item) for index, item in enumerate(child))
                else:
                    found.append((child_path, child))
            else:
                found.extend(_fact_id_paths(child, child_path))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            found.extend(_fact_id_paths(child, f"{path}[{index}]"))
    return found


def _supporting_evidence_dedup_issues(
    *,
    prefix: str,
    primary: dict[str, object],
    supporting: list[dict[str, object]],
    density: object,
) -> list[str]:
    """Explain support regions that disappear under canonical page-level Fact dedup."""
    issues: list[str] = []
    primary_ids = primary.get("fact_ids")
    assigned_origins: dict[str, str] = {}
    if isinstance(primary_ids, list):
        for raw_fact_id in primary_ids:
            if _nonempty_text(raw_fact_id):
                assigned_origins.setdefault(
                    str(raw_fact_id).strip(),
                    f"{prefix}.evidence.primary.fact_ids",
                )
    retained_supports = 0
    collapsed_supports: list[int] = []
    for support_index, support in enumerate(supporting):
        fact_ids = support.get("fact_ids")
        support_path = f"{prefix}.evidence.supporting[{support_index}].fact_ids"
        if not isinstance(fact_ids, list) or not fact_ids:
            issues.append(f"{support_path}: requires at least one fact_id")
            continue
        submitted_ids = list(
            dict.fromkeys(
                str(item).strip()
                for item in fact_ids
                if _nonempty_text(item)
            )
        )
        if not submitted_ids:
            issues.append(f"{support_path}: requires at least one non-empty fact_id")
            continue
        retained_ids = [
            fact_id for fact_id in submitted_ids if fact_id not in assigned_origins
        ]
        if not retained_ids:
            duplicate_details = "; ".join(
                f"{fact_id} already assigned to {assigned_origins[fact_id]}"
                for fact_id in submitted_ids
            )
            issues.append(
                f"{support_path}: region collapses after page-level evidence "
                f"deduplication ({duplicate_details}); choose at least one "
                "verified/qualified evidence-mapped fact_id not used by primary "
                "or an earlier supporting region"
            )
            collapsed_supports.append(support_index)
            continue
        retained_supports += 1
        for fact_id in retained_ids:
            assigned_origins[fact_id] = support_path
    minimum_supports = 1 if density in {"light", "presentation-light"} else 2
    if collapsed_supports and retained_supports < minimum_supports:
        issues.append(
            f"{prefix}.evidence.supporting: {len(supporting)} regions submitted "
            f"but only {retained_supports} remain after page-level evidence "
            f"deduplication; information_density={density!r} requires at least "
            f"{minimum_supports} distinct supporting evidence regions; collapsed "
            f"region indexes: {collapsed_supports}"
        )
    return issues


def planning_semantic_input_issues(
    project: Path,
    payload: dict[str, object] | None = None,
) -> list[str]:
    """Return every statically knowable Planning semantic issue in one pass."""
    project = project.resolve()
    if payload is None:
        payload = _read_object(project / PLANNING_SEMANTIC_INPUT_PATH)
    if not isinstance(payload, dict):
        return ["$: Planning completion must be a JSON object"]
    issues: list[str] = []
    if _structured_template(project) and not _prototype_catalog(project):
        return [
            "template.prototypes: structured template capability catalog is missing or "
            "empty for prototypes eligible for "
            f"template_adherence={_template_adherence(project)!r}; run deterministic "
            "template preparation or select a compatible adherence policy"
        ]
    allowed_top = set(planning_completion_schema(project)["properties"])
    for key in sorted(set(payload) - allowed_top):
        if key in {"schema", "slides_expected", "field_contract", "prototype_mapping"}:
            issues.append(
                f"{key}: compiler-owned; remove it from completion payload"
            )
        else:
            issues.append(f"{key}: unexpected field; remove it from completion payload")

    for field in (
        "deck_title",
        "deck_purpose",
        "audience",
        "communication_intent",
        "audience_outcome",
        "core_message",
        "visual_style",
    ):
        if not _nonempty_text(payload.get(field)):
            issues.append(f"{field}: required model-authored non-empty text")
    mode = payload.get("mode", "briefing")
    if mode not in MODES:
        issues.append(
            f"mode: invalid value {mode!r}; allowed values: {', '.join(MODES)}"
        )
    colors = payload.get("colors", {})
    if not isinstance(colors, dict):
        issues.append(
            "colors: must be an object with optional keys background, primary, accent, text; "
            "omit it to use deterministic defaults"
        )
    else:
        for key in sorted(set(colors) - set(COLOR_KEYS)):
            issues.append(
                f"colors.{key}: non-canonical key; allowed keys: {', '.join(COLOR_KEYS)}"
            )
        for key, value in colors.items():
            if key in COLOR_KEYS and (
                not isinstance(value, str)
                or re.fullmatch(r"#[0-9A-Fa-f]{6}", value) is None
            ):
                issues.append(
                    f"colors.{key}: invalid value {value!r}; use #RRGGBB or omit for default"
                )

    slides = payload.get("slides")
    expected = _expected_slide_count(project)
    if not isinstance(slides, list):
        issues.append("slides: required array of page semantic decisions")
        slides = []
    elif expected is not None and len(slides) != expected:
        issues.append(
            f"slides: expected {expected} items from presentation_spec.length.slides, "
            f"received {len(slides)}"
        )
    structured = _structured_template(project)
    prototype_catalog = _prototype_catalog(project)
    fact_by_id, mapped_fact_ids = _fact_index(project)
    spec = _read_object(project / "presentation_spec.json") or {}
    density = spec.get("information_density")
    seen_fact_issues: set[tuple[str, str]] = set()
    for index, raw in enumerate(slides):
        prefix = f"slides[{index}]"
        if not isinstance(raw, dict):
            issues.append(f"{prefix}: must be an object")
            continue
        for field in sorted(SLIDE_COMPILER_OWNED_FIELDS.intersection(raw)):
            issues.append(
                f"{prefix}.{field}: compiler-owned; remove it from completion payload"
            )
        role_value = raw.get("role")
        role_valid = False
        if not _nonempty_text(role_value):
            issues.append(
                f"{prefix}.role: required canonical page role; allowed values: "
                + ", ".join(CANONICAL_PAGE_ROLES)
            )
            role = ""
        else:
            role = canonical_page_role(role_value)
            role_valid = role in CANONICAL_PAGE_ROLES
            if not role_valid:
                issues.append(
                    f"{prefix}.role: invalid structural classifier {role_value!r}; "
                    "do not put a descriptive page label in role; allowed values: "
                    + ", ".join(CANONICAL_PAGE_ROLES)
                )
        for field in (
            "title",
            "key_message",
            "page_necessity",
            "visual_or_data_plan",
            "transition_to_next",
        ):
            if not _nonempty_text(raw.get(field)):
                issues.append(f"{prefix}.{field}: required model-authored non-empty text")
        rhythm = raw.get("page_rhythm")
        if rhythm is None:
            issues.append(
                f"{prefix}.page_rhythm: required model-authored value; allowed values: "
                + ", ".join(PAGE_RHYTHMS)
            )
        elif rhythm not in PAGE_RHYTHMS:
            issues.append(
                f"{prefix}.page_rhythm: invalid value {rhythm!r}; allowed values: "
                + ", ".join(PAGE_RHYTHMS)
            )
        if structured:
            choice = raw.get("prototype_choice")
            if not _nonempty_text(choice):
                issues.append(
                    f"{prefix}.prototype_choice: required model prototype judgment; "
                    "compiler will bind page/source/layout fields"
                )
            elif str(choice) not in prototype_catalog:
                issues.append(
                    f"{prefix}.prototype_choice: unknown value {choice!r}; allowed values: "
                    + ", ".join(sorted(prototype_catalog))
                )
        elif "prototype_choice" in raw:
            issues.append(
                f"{prefix}.prototype_choice: only allowed for strict or brand-recompose templates"
            )
        if role_valid and role not in STRUCTURAL_ROLES:
            evidence = raw.get("evidence")
            if not isinstance(evidence, dict):
                issues.append(f"{prefix}.evidence: required object for a content page")
            else:
                primary = evidence.get("primary")
                supporting = evidence.get("supporting")
                if not isinstance(primary, dict):
                    issues.append(f"{prefix}.evidence.primary: required object")
                else:
                    if not _nonempty_text(primary.get("carrier")):
                        issues.append(
                            f"{prefix}.evidence.primary.carrier: required model-authored non-empty text"
                        )
                    ids = primary.get("fact_ids")
                    if not isinstance(ids, list) or not ids:
                        issues.append(
                            f"{prefix}.evidence.primary.fact_ids: requires at least one fact_id"
                        )
                if not isinstance(supporting, list):
                    issues.append(f"{prefix}.evidence.supporting: required array")
                elif any(not isinstance(item, dict) for item in supporting):
                    issues.append(f"{prefix}.evidence.supporting: every item must be an object")
                elif isinstance(primary, dict):
                    issues.extend(
                        _supporting_evidence_dedup_issues(
                            prefix=prefix,
                            primary=primary,
                            supporting=supporting,
                            density=density,
                        )
                    )
            content = raw.get("content_surface")
            if not isinstance(content, dict):
                issues.append(f"{prefix}.content_surface: required object for a content page")
            else:
                for field in (
                    "logic_line",
                    "claim",
                    "so_what",
                    "takeaway",
                    "layout_rationale",
                    "composition_signature",
                ):
                    if not _nonempty_text(content.get(field)):
                        issues.append(
                            f"{prefix}.content_surface.{field}: required model-authored non-empty text"
                        )
                blocks = content.get("evidence_blocks")
                if not isinstance(blocks, list) or not blocks:
                    issues.append(
                        f"{prefix}.content_surface.evidence_blocks: required non-empty array"
                    )
                anchors = content.get("numeric_anchors")
                if not isinstance(anchors, list) and not _nonempty_text(
                    content.get("numeric_anchor_exception")
                ):
                    issues.append(
                        f"{prefix}.content_surface.numeric_anchors: use an array or provide "
                        "numeric_anchor_exception"
                    )
        for fact_path, raw_fact_id in _fact_id_paths(raw, prefix):
            fact_id = str(raw_fact_id).strip() if _nonempty_text(raw_fact_id) else ""
            if not fact_id:
                issues.append(f"{fact_path}: must be a non-empty fact_id")
                continue
            fact = fact_by_id.get(fact_id)
            issue_key = (fact_path, fact_id)
            if issue_key in seen_fact_issues:
                continue
            seen_fact_issues.add(issue_key)
            if fact is None:
                issues.append(
                    f"{fact_path}: fact_id {fact_id!r} does not exist in facts.json; "
                    "select an existing usable fact"
                )
                continue
            status = fact.get("status")
            if status not in {"verified", "qualified"} or fact_id not in mapped_fact_ids:
                reasons = []
                if status not in {"verified", "qualified"}:
                    reasons.append(f"status={status!r}")
                if fact_id not in mapped_fact_ids:
                    reasons.append("no evidence_map mapping")
                if fact.get("fact_type") == "derived":
                    reasons.append("derived fact is not independently usable until Context validates it")
                issues.append(
                    f"{fact_path}: fact_id {fact_id!r} is unusable ({'; '.join(reasons)}); "
                    "select a verified/qualified evidence-mapped fact"
                )

    if _workflow_route(project) == "full-create" or structured:
        strategist = payload.get("strategist")
        if not isinstance(strategist, dict):
            issues.append("strategist: required object for full-create")
        else:
            unexpected = sorted(
                set(strategist)
                - {"selection_rationale", "section_rhythm", "page_logic", "visual_language"}
            )
            for key in unexpected:
                issues.append(
                    f"strategist.{key}: compiler-owned or unexpected; remove it from completion payload"
                )
            for field in (
                "selection_rationale",
                "section_rhythm",
                "page_logic",
                "visual_language",
            ):
                if not _nonempty_text(strategist.get(field)):
                    issues.append(
                        f"strategist.{field}: required model-authored non-empty text"
                    )
    return list(dict.fromkeys(issues))


def planning_semantic_inputs_ready(project: Path) -> bool:
    """Derive readiness only from the complete semantic issue list."""
    return not planning_semantic_input_issues(project)


def canonical_planning_contract(
    project: Path,
    payload: dict[str, object] | None = None,
) -> dict[str, object]:
    """Bind machine fields without changing model-owned Planning judgments."""
    project = project.resolve()
    if payload is None:
        payload = _read_object(project / PLANNING_SEMANTIC_INPUT_PATH)
    issues = planning_semantic_input_issues(project, payload)
    if issues:
        raise ValueError("invalid Planning semantic input: " + " | ".join(issues))
    assert isinstance(payload, dict)
    spec = _read_object(project / "presentation_spec.json") or {}
    derivations = spec.get("strategist_derivations")
    derivations = derivations if isinstance(derivations, dict) else {}
    colors_value = payload.get("colors")
    colors_value = colors_value if isinstance(colors_value, dict) else {}
    colors = {
        "bg": colors_value.get("background", COLOR_DEFAULTS["background"]),
        "primary": colors_value.get("primary", COLOR_DEFAULTS["primary"]),
        "accent": colors_value.get("accent", COLOR_DEFAULTS["accent"]),
        "text": colors_value.get("text", COLOR_DEFAULTS["text"]),
    }
    slides_value = payload["slides"]
    assert isinstance(slides_value, list)
    structured = _structured_template(project)
    prototype_catalog = _prototype_catalog(project)
    slides: list[dict[str, object]] = []
    prototype_mapping: list[dict[str, object]] = []
    for index, raw_value in enumerate(slides_value, start=1):
        assert isinstance(raw_value, dict)
        raw = raw_value
        role = canonical_page_role(raw["role"])
        slide: dict[str, object] = {
            "role": role,
            "title": str(raw["title"]).strip(),
            "key_message": str(raw["key_message"]).strip(),
            "page_necessity": str(raw["page_necessity"]).strip(),
            "visual_or_data_plan": str(raw["visual_or_data_plan"]).strip(),
            "page_rhythm": raw["page_rhythm"],
            "transition_to_next": str(raw["transition_to_next"]).strip(),
            # A structured prototype binds native Theme/Master/Layout identity;
            # it is not the authored content topology. Keep the content surface
            # free so brand-recompose cannot become a hidden layout recipe.
            "layout_prototype": "free-design",
        }
        if role not in STRUCTURAL_ROLES:
            evidence = raw["evidence"]
            assert isinstance(evidence, dict)
            primary = evidence["primary"]
            supporting = evidence["supporting"]
            assert isinstance(primary, dict) and isinstance(supporting, list)
            slide["primary_evidence"] = {
                "carrier": str(primary["carrier"]).strip(),
                "fact_ids": list(dict.fromkeys(str(item).strip() for item in primary["fact_ids"])),
            }
            slide["supporting_evidence"] = [
                {"fact_ids": list(dict.fromkeys(str(item).strip() for item in item["fact_ids"]))}
                for item in supporting
                if isinstance(item, dict) and isinstance(item.get("fact_ids"), list)
            ]
            slide["content_surface"] = raw["content_surface"]
        if structured:
            choice = str(raw["prototype_choice"])
            slide["template_layout_binding"] = choice
            prototype_record = prototype_catalog[choice]
            mapping: dict[str, object] = {
                "page": f"P{index:02d}",
                "prototype_id": choice,
            }
            for field in ("source_slide", "master", "layout"):
                value = prototype_record.get(field)
                if value is not None:
                    mapping[field] = value
            prototype_mapping.append(mapping)
        slides.append(slide)
    strategist_input = payload.get("strategist")
    strategist_input = strategist_input if isinstance(strategist_input, dict) else {}
    return {
        "schema": PLANNING_CONTRACT_SCHEMA,
        "deck_title": str(payload["deck_title"]).strip(),
        "deck_purpose": str(payload["deck_purpose"]).strip(),
        "audience": str(payload["audience"]).strip(),
        "communication_intent": str(payload["communication_intent"]).strip(),
        "audience_outcome": str(payload["audience_outcome"]).strip(),
        "core_message": str(payload["core_message"]).strip(),
        "delivery_context": str(
            derivations.get("delivery_context") or "editable PowerPoint"
        ),
        "artifact_afterlife": str(
            derivations.get("artifact_afterlife") or "editable working deck"
        ),
        "mode": payload.get("mode", "briefing"),
        "visual_style": str(payload["visual_style"]).strip(),
        "colors": colors,
        "slides_expected": len(slides),
        "slides": slides,
        "strategist": {
            "selection_rationale": strategist_input.get("selection_rationale", ""),
            "section_rhythm": strategist_input.get("section_rhythm", ""),
            "page_logic": strategist_input.get("page_logic", ""),
            "visual_language": strategist_input.get("visual_language", ""),
            "template_mode": "structured" if structured else "none",
            "prototype_mapping": prototype_mapping,
        },
    }
