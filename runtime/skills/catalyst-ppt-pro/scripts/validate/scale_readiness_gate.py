#!/usr/bin/env python3
"""Validate content, template, and Strategist readiness before slide authoring.

Boundary: deterministic standalone Skill validation. It checks declared
planning artifacts and their evidence links; it does not research, make
editorial judgments, author slides, or mutate Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import math
from pathlib import Path
from typing import Any, TypedDict


SCHEMA = "catalyst.scale-readiness-report.v1"
STRATEGIST_SCHEMA = "catalyst.strategist-decision.v1"
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
STRUCTURED_TEMPLATE_POLICIES = {"strict", "brand-recompose"}


class StructuredTemplateContract(TypedDict):
    required: list[Path]
    fingerprints: list[Path]
    source_pptx_required: bool


def load_context_gate():
    path = Path(__file__).with_name("context_package_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_context_package_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load context package gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CONTEXT_GATE = load_context_gate()


def load_template_inheritance_gate():
    path = Path(__file__).with_name("template_inheritance_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_template_inheritance_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load template inheritance gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TEMPLATE_INHERITANCE_GATE = load_template_inheritance_gate()


def load_storyboard_gate():
    path = Path(__file__).with_name("deck_storyboard_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_storyboard_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load storyboard gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


STORYBOARD_GATE = load_storyboard_gate()


def load_content_density_gate():
    path = Path(__file__).with_name("content_density_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_content_density_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load content density gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CONTENT_DENSITY_GATE = load_content_density_gate()


def load_project_specs():
    path = Path(__file__).parents[1] / "presentation_engine" / "project_specs.py"
    spec = importlib.util.spec_from_file_location(
        "catalyst_project_specs_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load project artifact validator: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    templates = Path(__file__).parents[2] / "assets" / "presentation-engine" / "templates"
    module.TEMPLATE_DIR = templates
    module.SCHEMA_DIR = templates / "schemas"
    module.SCAFFOLD_DIR = templates / "scaffolds"
    return module


PROJECT_SPECS = load_project_specs()


def load_template_profile_contract():
    path = Path(__file__).parents[1] / "presentation_engine" / "template_profile_contract.py"
    spec = importlib.util.spec_from_file_location(
        "catalyst_template_profile_for_scale_readiness", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load template profile contract: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TEMPLATE_PROFILE = load_template_profile_contract()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    if not path.is_file():
        failures.append(f"missing {label}: {path}")
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object")
        return None
    return value


def nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def valid_fact_ids(value: object, usable: set[str]) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if nonempty(item) and str(item) in usable]


def meaningful_surface_item(value: object, *, kind: str) -> bool:
    if nonempty(value):
        return True
    if not isinstance(value, dict) or not nonempty(value.get("label")):
        return False
    fact_ids = value.get("fact_ids")
    has_fact_ids = isinstance(fact_ids, list) and any(nonempty(item) for item in fact_ids)
    if kind == "evidence":
        return nonempty(value.get("visible_content")) or has_fact_ids
    if kind == "numeric":
        return has_fact_ids
    return False


def composition_repetition_advisories(signatures: list[str]) -> list[str]:
    """Flag mechanical repetition for rendered review without blocking planning."""
    warnings: list[str] = []
    if any(
        len(set(signatures[index - 2 : index + 1])) == 1
        for index in range(2, len(signatures))
    ):
        warnings.append(
            "composition diversity advisory: the same composition_signature appears "
            "on three consecutive content pages; inspect actual rendered rhythm"
        )
    signature_counts = {
        signature: signatures.count(signature) for signature in set(signatures)
    }
    repeated = sorted(
        signature for signature, count in signature_counts.items() if count > 3
    )
    if repeated:
        warnings.append(
            "composition diversity advisory: composition_signature is reused more "
            f"than three times: {repeated}; inspect actual rendered rhythm"
        )
    return warnings


def structured_template_contract_requirements(
    *,
    project: Path,
    template_workspace: Path,
    source_workspace: Path,
    template_manifest_path: Path,
    import_workspace: Path,
    execution_manifest: Path,
    template_graph_policy: str,
) -> StructuredTemplateContract:
    """Return one source-policy-aware file contract for structured templates."""
    required = [
        template_workspace / "design_spec.md",
        project / "analysis" / "template_profile_input.json",
        project / "analysis" / "template_brand_profile.json",
        template_manifest_path,
        import_workspace / "native_structure.json",
        execution_manifest,
        project / "analysis" / "template_inheritance_plan.json",
    ]
    source_pptx_required = template_graph_policy != "compiled-frame-pack"
    if source_pptx_required:
        required.append(import_workspace / "source_template.pptx")
    else:
        required.extend(
            [
                source_workspace / "frame-pack.json",
                project / ".catalyst-template-registry-receipt.json",
            ]
        )
    return {
        "required": required,
        "fingerprints": list(required),
        "source_pptx_required": source_pptx_required,
    }


def validate_project_artifact_contract(project: Path) -> tuple[list[str], list[str]]:
    errors, warnings = PROJECT_SPECS.validate_project_artifacts(project)
    return (
        [f"project artifact contract: {item}" for item in errors],
        [f"project artifact contract: {item}" for item in warnings],
    )


def validate_finance_density_budget(
    value: object,
    usable: set[str],
    page_facts: set[str],
    *,
    spec: dict[str, Any] | None = None,
    slide: dict[str, Any] | None = None,
) -> tuple[list[str], str | None]:
    failures: list[str] = []
    return_route: str | None = None
    if not isinstance(value, dict):
        failures.append("finance-dense page needs density_budget")
        value = {}
        return_route = "plan_thin"

    hard_min = value.get("effective_body_chars_hard_min")
    target_min = value.get("effective_body_chars_target_min")
    target_max = value.get("effective_body_chars_target_max")
    quantitative_min = value.get("quantitative_facts_min")
    if not isinstance(hard_min, int) or hard_min < 300:
        failures.append(
            "density_budget.effective_body_chars_hard_min must be at least 300"
        )
        return_route = return_route or "plan_thin"
    if (
        not isinstance(target_min, int)
        or not isinstance(hard_min, int)
        or target_min < hard_min
    ):
        failures.append(
            "density_budget.effective_body_chars_target_min must be at least the hard minimum"
        )
        return_route = return_route or "plan_thin"
    if (
        not isinstance(target_max, int)
        or not isinstance(target_min, int)
        or target_max < target_min
    ):
        failures.append(
            "density_budget.effective_body_chars_target_max must be at least the target minimum"
        )
        return_route = return_route or "plan_thin"
    profile, profile_minimum, profile_failures = CONTENT_DENSITY_GATE.resolve_density_policy(
        spec,
        slide,
    )
    failures.extend(profile_failures)
    if profile_failures:
        return_route = return_route or "plan_thin"
    if not isinstance(quantitative_min, int) or quantitative_min < profile_minimum:
        failures.append(
            "density_budget.quantitative_facts_min must be at least "
            f"{profile_minimum} for density_profile={profile}"
        )
        return_route = return_route or "plan_thin"

    quantitative_ids = valid_fact_ids(value.get("quantitative_fact_ids"), usable)
    required_quantitative = (
        quantitative_min
        if isinstance(quantitative_min, int) and quantitative_min >= profile_minimum
        else profile_minimum
    )
    if len(set(quantitative_ids)) < required_quantitative:
        failures.append(
            "density_budget needs at least "
            f"{required_quantitative} usable quantitative_fact_ids"
        )
        return_route = (
            "context_thin" if len(usable) < required_quantitative else "plan_thin"
        )
    missing_from_page = sorted(set(quantitative_ids) - page_facts)
    if missing_from_page:
        failures.append(
            "density_budget.quantitative_fact_ids must be allocated to "
            f"primary/supporting evidence: {missing_from_page}"
        )
        return_route = return_route or "plan_thin"
    return failures, return_route


def template_required(spec: dict[str, Any] | None) -> bool:
    return bool(spec and spec.get("template_adherence") in STRUCTURED_TEMPLATE_POLICIES)


def requested_slide_bounds(spec: dict[str, Any] | None) -> tuple[int | None, int | None]:
    length = spec.get("length") if spec else None
    if not isinstance(length, dict):
        return None, None
    mode = length.get("mode")
    if mode == "fixed":
        value = length.get("slides", length.get("value", length.get("count")))
        return (value, value) if isinstance(value, int) and value > 0 else (None, None)
    if mode == "range":
        minimum = length.get("min_slides")
        maximum = length.get("max_slides")
        if isinstance(minimum, int) and isinstance(maximum, int) and 0 < minimum <= maximum:
            return minimum, maximum
    return None, None


def is_direct_create(spec: dict[str, Any] | None) -> bool:
    return bool(spec and spec.get("workflow_route") == "direct-create")


def validate_project(
    project: Path,
    *,
    require_storyboard_approval: bool = True,
) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    warnings: list[str] = []
    paths = {
        "presentation_spec": project / "presentation_spec.json",
        "context_package_report": project / "analysis" / "context_package_report.json",
        "facts": project / "facts.json",
        "evidence_map": project / "evidence_map.json",
        "deck_plan": project / "deck_plan.json",
        "design_spec": project / "design_spec.md",
        "spec_lock": project / "spec_lock.md",
        "strategist_decision": project / "analysis" / "strategist_decision.json",
        "deck_storyboard": project / "deck_storyboard.md",
        "storyboard_approval": project / "analysis" / "storyboard_approval.json",
        "storyboard_approval_report": project / "analysis" / "storyboard_approval_report.json",
        "planning_semantic_input": project / "analysis" / "planning_semantic_input.json",
    }
    spec = load_object(paths["presentation_spec"], failures, "presentation_spec")
    if spec is not None and spec.get("workflow_route") not in {
        "direct-create",
        "full-create",
    }:
        failures.append("presentation_spec workflow_route is invalid")
    context_report = load_object(
        paths["context_package_report"], failures, "context package report"
    )
    facts_payload = load_object(paths["facts"], failures, "facts")
    evidence = load_object(paths["evidence_map"], failures, "evidence_map")
    plan = load_object(paths["deck_plan"], failures, "deck_plan")
    # The short route uses deck_plan.json as its minimal page brief. Requiring
    # the full Strategist decision here would silently rebuild the expensive
    # long-deck planning stage that direct-create is meant to avoid.
    decision = (
        None
        if is_direct_create(spec)
        else load_object(paths["strategist_decision"], failures, "strategist decision")
    )
    for key in ("design_spec", "spec_lock"):
        if not paths[key].is_file() or not paths[key].read_text(encoding="utf-8").strip():
            failures.append(f"missing or empty {key}: {paths[key]}")
    artifact_failures, artifact_warnings = validate_project_artifact_contract(project)
    failures.extend(artifact_failures)
    warnings.extend(artifact_warnings)

    recomputed_context = CONTEXT_GATE.validate_package(project)
    if context_report is not None:
        if context_report.get("status") != "passed":
            failures.append("context package report did not pass")
        if recomputed_context.get("status") != "passed":
            failures.extend(
                f"context package: {item}"
                for item in recomputed_context.get("failures", [])
            )
        for key in ("source_fingerprints", "package_sha256", "route"):
            if context_report.get(key) != recomputed_context.get(key):
                failures.append(f"context package report is stale for {key}")

    usable: set[str] = set()
    if facts_payload is not None:
        facts = facts_payload.get("facts")
        if not isinstance(facts, list):
            failures.append("facts.json facts must be an array")
        else:
            usable = {
                str(item.get("id")) for item in facts
                if isinstance(item, dict)
                and nonempty(item.get("id"))
                and item.get("status") in {"verified", "qualified"}
            }

    mapped: set[str] = set()
    if evidence is not None:
        mappings = evidence.get("mappings")
        if not isinstance(mappings, list):
            failures.append("evidence_map mappings must be an array")
        else:
            mapped = {
                str(item.get("fact_id")) for item in mappings
                if isinstance(item, dict) and nonempty(item.get("fact_id"))
            }
    usable &= mapped

    density = spec.get("information_density") if spec else None
    minimum_supports = 1 if density in {"light", "presentation-light"} else 2
    slide_results: list[dict[str, Any]] = []
    slides = plan.get("slides") if plan else None
    if not isinstance(slides, list) or not slides:
        failures.append("deck_plan slides must be a non-empty array")
        slides = []
    if plan and plan.get("slide_count") != len(slides):
        failures.append("deck_plan slide_count does not match slides")
    minimum_slides, maximum_slides = requested_slide_bounds(spec)
    if minimum_slides is not None and len(slides) < minimum_slides:
        failures.append(
            f"deck_plan has {len(slides)} slides, below confirmed minimum {minimum_slides}"
        )
    if maximum_slides is not None and len(slides) > maximum_slides:
        failures.append(
            f"deck_plan has {len(slides)} slides, above confirmed maximum {maximum_slides}"
        )
    direct_create = is_direct_create(spec)
    if direct_create and len(slides) > 4:
        failures.append("direct-create deck_plan cannot contain more than 4 slides")
    if spec and spec.get("workflow_route") == "full-create" and len(slides) < 5:
        failures.append("full-create deck_plan must contain at least 5 slides")
    seen_numbers: set[int] = set()
    page_fact_sets: list[set[str]] = []
    fact_page_use: dict[str, int] = {}
    composition_signatures: list[str] = []
    for index, slide in enumerate(slides, start=1):
        slide_failures: list[str] = []
        return_route: str | None = None
        if not isinstance(slide, dict):
            failures.append(f"slides[{index - 1}] must be an object")
            continue
        number = slide.get("slide_number")
        if not isinstance(number, int) or number < 1 or number in seen_numbers:
            slide_failures.append("slide_number must be a unique positive integer")
        else:
            seen_numbers.add(number)
        role = str(slide.get("role", ""))
        structural = role in STRUCTURAL_ROLES
        if not nonempty(slide.get("title")) or not nonempty(slide.get("key_message")):
            slide_failures.append("title and key_message are required")
        if not nonempty(slide.get("page_necessity")):
            slide_failures.append("page_necessity is required")
        if not structural:
            content_surface = slide.get("content_surface")
            if not isinstance(content_surface, dict):
                slide_failures.append("content page needs content_surface")
                content_surface = {}
            for key in ("logic_line", "claim", "so_what", "takeaway", "layout_rationale"):
                if not nonempty(content_surface.get(key)):
                    slide_failures.append(f"content_surface.{key} is required")
            evidence_blocks = content_surface.get("evidence_blocks")
            minimum_blocks = 4 if density == "finance-dense" else 3
            if not isinstance(evidence_blocks, list) or len(
                [
                    item
                    for item in evidence_blocks
                    if meaningful_surface_item(item, kind="evidence")
                ]
            ) < minimum_blocks:
                slide_failures.append(
                    f"content_surface needs at least {minimum_blocks} visible evidence blocks"
                )
            numeric_anchors = content_surface.get("numeric_anchors")
            numeric_exception = content_surface.get("numeric_anchor_exception")
            minimum_numeric = 2 if density == "finance-dense" else 1
            if (
                not isinstance(numeric_anchors, list)
                or len(
                    [
                        item
                        for item in numeric_anchors
                        if meaningful_surface_item(item, kind="numeric")
                    ]
                )
                < minimum_numeric
            ) and not nonempty(numeric_exception):
                slide_failures.append(
                    f"content_surface needs {minimum_numeric} numeric anchors or an explicit exception"
                )
            signature = content_surface.get("composition_signature")
            if not nonempty(signature):
                slide_failures.append("content_surface.composition_signature is required")
            else:
                composition_signatures.append(str(signature).strip())
            primary = slide.get("primary_evidence")
            if not isinstance(primary, dict) or not nonempty(primary.get("carrier")):
                slide_failures.append("content page needs primary_evidence.carrier")
                primary_ids: list[str] = []
            else:
                primary_ids = valid_fact_ids(primary.get("fact_ids"), usable)
                if not primary_ids:
                    slide_failures.append("primary evidence has no usable sourced fact")
            supports = slide.get("supporting_evidence")
            if not isinstance(supports, list) or len(supports) < minimum_supports:
                slide_failures.append(
                    f"content page needs at least {minimum_supports} supporting evidence regions"
                )
                supports = []
            support_ids: set[str] = set()
            for support_index, support in enumerate(supports):
                if not isinstance(support, dict) or not nonempty(support.get("region")):
                    slide_failures.append(f"supporting_evidence[{support_index}] needs region")
                    continue
                ids = valid_fact_ids(support.get("fact_ids"), usable)
                if not ids:
                    slide_failures.append(
                        f"supporting_evidence[{support_index}] has no usable sourced fact"
                    )
                support_ids.update(ids)
            if len(set(primary_ids) | support_ids) < minimum_supports + 1:
                slide_failures.append("page does not have enough distinct evidence units")
            page_facts = set(primary_ids) | support_ids
            if density == "finance-dense":
                density_failures, density_route = validate_finance_density_budget(
                    slide.get("density_budget"),
                    usable,
                    page_facts,
                    spec=spec,
                    slide=slide,
                )
                slide_failures.extend(density_failures)
                return_route = return_route or density_route
            page_fact_sets.append(page_facts)
            for fact_id in page_facts:
                fact_page_use[fact_id] = fact_page_use.get(fact_id, 0) + 1
            if not nonempty(slide.get("visual_or_data_plan")):
                slide_failures.append("content page needs visual_or_data_plan")
            if not nonempty(slide.get("source_display")):
                slide_failures.append("content page needs source_display")
        if slide_failures:
            failures.extend(f"P{number if isinstance(number, int) else index:02d}: {item}" for item in slide_failures)
        slide_results.append({
            "slide_number": number,
            "role": role,
            "structural": structural,
            "status": "failed" if slide_failures else "passed",
            "return_route": return_route,
            "failures": slide_failures,
        })

    content_pages = len(page_fact_sets)
    density_profiles = {
        "finance-dense": (2.0, 3),
        "standard": (1.5, 3),
        "roadshow-lean": (1.0, 2),
        "light": (1.0, 2),
        "presentation-light": (1.0, 2),
    }
    unique_ratio, minimum_placements = density_profiles.get(str(density), (1.5, 3))
    unique_facts = set().union(*page_fact_sets) if page_fact_sets else set()
    minimum_unique_facts = math.ceil(content_pages * unique_ratio)
    evidence_placements = sum(len(items) for items in page_fact_sets)
    if content_pages and len(unique_facts) < minimum_unique_facts:
        failures.append(
            "research package is too thin for planned scale: "
            f"{len(unique_facts)} unique sourced facts for {content_pages} content pages; "
            f"minimum is {minimum_unique_facts} at density {density}"
        )
    if content_pages and evidence_placements < content_pages * minimum_placements:
        failures.append(
            "deck_plan evidence placements are below the density budget: "
            f"{evidence_placements} for {content_pages} content pages"
        )
    maximum_reuse = max(4, math.ceil(content_pages * 0.35))
    overused = sorted(
        fact_id for fact_id, count in fact_page_use.items() if count > maximum_reuse
    )
    if overused:
        failures.append(
            f"facts are reused across too many pages (limit {maximum_reuse}): {overused}"
        )
    warnings.extend(composition_repetition_advisories(composition_signatures))

    template_fidelity_required = template_required(spec)
    native_structure_required = template_fidelity_required
    template_workspace = project / "templates"
    canonical_source_workspace = project / "template_source"
    source_workspace = (
        canonical_source_workspace
        if (canonical_source_workspace / "template_manifest.json").is_file()
        else template_workspace
    )
    template_manifest_path = source_workspace / "template_manifest.json"
    import_workspace = source_workspace / "import"
    installed_execution_manifest = (
        template_workspace / "template_execution_manifest.json"
    )
    legacy_execution_manifest = (
        template_workspace
        / "structured"
        / "templates"
        / "template_execution_manifest.json"
    )
    execution_manifest = (
        installed_execution_manifest
        if installed_execution_manifest.is_file()
        else legacy_execution_manifest
    )
    template_manifest_payload: dict[str, Any] = {}
    if template_manifest_path.is_file():
        try:
            loaded_template_manifest = json.loads(
                template_manifest_path.read_text(encoding="utf-8")
            )
        except (OSError, json.JSONDecodeError) as exc:
            failures.append(f"invalid template manifest: {exc}")
        else:
            if isinstance(loaded_template_manifest, dict):
                template_manifest_payload = loaded_template_manifest
            else:
                failures.append("template manifest root must be an object")
    template_graph_policy = str(
        template_manifest_payload.get("template_graph_policy", "preserve-complete")
    )
    template_contract = structured_template_contract_requirements(
        project=project,
        template_workspace=template_workspace,
        source_workspace=source_workspace,
        template_manifest_path=template_manifest_path,
        import_workspace=import_workspace,
        execution_manifest=execution_manifest,
        template_graph_policy=template_graph_policy,
    )
    template_evidence: dict[str, Any] = {
        "required": template_fidelity_required,
        "native_structure_required": native_structure_required,
        "workspace": str(template_workspace),
        "source_workspace": str(source_workspace),
        "template_graph_policy": template_graph_policy,
        "source_authority": (
            "not-applicable"
            if not template_fidelity_required
            else (
                "registry-receipt"
                if not template_contract["source_pptx_required"]
                else "source-pptx"
            )
        ),
    }
    if template_fidelity_required:
        for path in template_contract["required"]:
            if not path.is_file():
                failures.append(f"structured template reuse requires: {path}")
        failures.extend(
            f"template profile: {item}"
            for item in TEMPLATE_PROFILE.profile_issues(project)
        )
        if (
            template_contract["source_pptx_required"]
            and not any(source_workspace.glob("*.pptx"))
        ):
            failures.append(
                "structured template reuse requires a source PPTX in template_source/"
            )
    elif spec and spec.get("template_adherence") not in {"style-only", "not-applicable"}:
        failures.append("template_adherence must explicitly choose structured reuse, style-only, or not-applicable")
    template_evidence["source_pptx_count"] = len(list(source_workspace.glob("*.pptx"))) if source_workspace.is_dir() else 0

    if plan is not None:
        plan_fingerprints = plan.get("source_fingerprints")
        if not isinstance(plan_fingerprints, dict):
            failures.append("deck_plan has no source_fingerprints")
        elif (
            not paths["context_package_report"].is_file()
            or plan_fingerprints.get("context_package_report")
            != sha256(paths["context_package_report"])
        ):
            failures.append("deck_plan is stale for context_package_report")

    if decision is not None:
        if decision.get("schema") != STRATEGIST_SCHEMA:
            failures.append("strategist decision schema is invalid")
        directions = decision.get("directions")
        direction_list = directions if isinstance(directions, list) else []
        direction_ids = {
            str(item.get("id")) for item in direction_list
            if isinstance(item, dict) and nonempty(item.get("id"))
        }
        if len(direction_list) != 1 or len(direction_ids) != 1:
            failures.append("Strategist must record exactly one complete design direction")
        if decision.get("selected_direction_id") not in direction_ids:
            failures.append("selected Strategist direction is missing")
        for key in ("selection_rationale", "section_rhythm", "page_logic", "visual_language"):
            if not nonempty(decision.get(key)):
                failures.append(f"Strategist decision needs {key}")
        mode = decision.get("template_mode")
        if native_structure_required and mode != "structured":
            failures.append(
                "strict/brand-recompose template project requires structured Strategist mode"
            )
        if not template_fidelity_required and mode not in {"flat", "style-only", "none"}:
            failures.append("non-structured project has invalid Strategist template_mode")
        mapping = decision.get("prototype_mapping")
        if template_fidelity_required and (not isinstance(mapping, list) or len(mapping) != len(slides)):
            failures.append("template project needs one prototype mapping per slide")
        fingerprints = decision.get("source_fingerprints")
        if not isinstance(fingerprints, dict):
            failures.append("strategist decision has no source_fingerprints")
        else:
            for key in (
                "presentation_spec",
                "context_package_report",
                "facts",
                "evidence_map",
                "deck_plan",
            ):
                path = paths[key]
                if not path.is_file() or fingerprints.get(key) != sha256(path):
                    failures.append(f"strategist decision is stale for {key}")

    if direct_create:
        storyboard_report = {
            "status": "not-required",
            "reason": "direct-create",
        }
    else:
        storyboard_report = STORYBOARD_GATE.validate_project(
            project,
            require_approval=require_storyboard_approval,
        )
        stored_storyboard_report = (
            load_object(
                paths["storyboard_approval_report"],
                failures,
                "storyboard approval report",
            )
            if require_storyboard_approval
            else None
        )
        if storyboard_report.get("status") != "passed":
            failures.extend(
                f"storyboard {'approval' if require_storyboard_approval else 'draft'}: {item}"
                for item in storyboard_report.get("failures", [])
            )
        if stored_storyboard_report is not None:
            if stored_storyboard_report.get("status") != "passed":
                failures.append("stored storyboard approval report did not pass")
            if stored_storyboard_report.get("mode") != "approval":
                failures.append("stored storyboard report is not an approval report")
            if (
                stored_storyboard_report.get("source_fingerprints")
                != storyboard_report.get("source_fingerprints")
            ):
                failures.append("storyboard approval report is stale")

    native_template_report = None
    if template_fidelity_required:
        native_template_report = TEMPLATE_INHERITANCE_GATE.validate_project(
            project,
            phase="plan",
        )
        if native_template_report.get("status") != "passed":
            failures.extend(
                f"native template inheritance: {item}"
                for item in native_template_report.get("failures", [])
            )

    fingerprints = {
        key: sha256(path) if path.is_file() else None
        for key, path in paths.items()
    }
    if template_fidelity_required and template_workspace.is_dir():
        # Fingerprint the authoritative template contract and selected prototypes,
        # not derived previews or every extracted binary asset.  Large PPTX imports
        # can contain hundreds of redundant preview/assets files; hashing all of
        # them made this pre-authoring gate minutes slower without strengthening
        # the execution contract.
        template_files = set(template_contract["fingerprints"])
        if template_contract["source_pptx_required"]:
            template_files.update(source_workspace.glob("*.pptx"))
        import_manifest = import_workspace / "manifest.json"
        if import_manifest.is_file():
            template_files.add(import_manifest)
        if template_manifest_payload:
            for prototype in template_manifest_payload.get("prototypes", []):
                if not isinstance(prototype, dict):
                    continue
                source_slide = prototype.get("source_slide")
                if not isinstance(source_slide, int) or source_slide < 1:
                    continue
                for folder in ("svg", "svg-flat"):
                    candidate = import_workspace / folder / f"slide_{source_slide:02d}.svg"
                    if candidate.is_file():
                        template_files.add(candidate)
        fingerprints["template_workspace"] = {
            str(path.relative_to(project)): sha256(path)
            for path in sorted(template_files) if path.is_file()
        }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "workflow_route": spec.get("workflow_route") if spec else None,
        "storyboard_mode": (
            "not-required"
            if direct_create
            else ("approval" if require_storyboard_approval else "draft")
        ),
        "content_pages": sum(not item["structural"] for item in slide_results),
        "evidence_budget": {
            "density": density,
            "unique_sourced_facts": len(unique_facts),
            "minimum_unique_sourced_facts": minimum_unique_facts,
            "evidence_placements": evidence_placements,
            "minimum_evidence_placements": content_pages * minimum_placements,
            "maximum_fact_page_reuse": maximum_reuse,
        },
        "composition_signatures": composition_signatures,
        "slides": slide_results,
        "template": template_evidence,
        "native_template_inheritance": native_template_report,
        "storyboard_approval": storyboard_report,
        "project_artifact_contract": {
            "status": "failed" if artifact_failures else "passed",
            "failures": artifact_failures,
            "warnings": artifact_warnings,
        },
        "source_fingerprints": fingerprints,
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate scale readiness before authoring.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument(
        "--storyboard-draft-only",
        action="store_true",
        help="Run all Planning readiness checks before user Storyboard approval.",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(
        project,
        require_storyboard_approval=not args.storyboard_draft_only,
    )
    default_output = (
        project / "analysis" / "scale_readiness_draft_report.json"
        if args.storyboard_draft_only
        else project / "analysis" / "scale_readiness_report.json"
    )
    output = (args.output or default_output).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst scale readiness gate: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
