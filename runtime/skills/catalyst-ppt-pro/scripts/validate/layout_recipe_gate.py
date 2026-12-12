#!/usr/bin/env python3
"""Validate finance layout recipes and concrete recipe instances.

Boundary: deterministic standalone Skill validation. It checks declared recipe
shape, instance references, state continuity, ownership sums, impact semantics,
and required closure fields. It does not select a layout, make legal/audit or
investment judgments, generate slide content, call models, or write product state.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from datetime import date
import json
from math import isclose
from pathlib import Path
import re
from typing import Any


ALLOWED_FAMILIES = {
    "thesis-spine-and-evidence-staircase",
    "hero-trend-chart-and-annotation-rail",
    "valuation-axis-and-football-field",
    "return-corridor-and-value-bridge",
    "execution-time-river-and-decision-gates",
    "full-width-analytic-matrix",
    "financial-trend-and-driver-bridge",
    "business-model-loop-and-value-chain",
    "competitive-landscape-and-two-axis-positioning",
    "transaction-structure-and-sources-uses",
    "risk-heatmap-and-decision-conditions",
    "before-after-and-transition-path",
}

RECIPE_REQUIRED = {
    "schema_version",
    "boundary",
    "recipe_id",
    "top_level_family",
    "status",
    "decision_job",
    "trigger",
    "selector",
    "required_inputs",
    "evidence_contract",
    "slot_contract",
    "composition",
    "density_budget",
    "financial_integrity_gates",
    "fallbacks",
    "diversity_signature",
    "qa_checks",
}

DIVERSITY_FIELDS = {
    "silhouette",
    "reading_path",
    "hero_evidence",
    "visual_center",
    "connection_form",
}

LEGAL_INPUTS = {"sequence_id", "states", "operations", "open_decisions", "source_ids"}
LEGAL_SLOTS = {"title", "step_header", "hero", "operation_delta", "decision", "sources"}
LEGAL_GATES = {
    "stable-entity-ids",
    "state-continuity",
    "ownership-sum",
    "consideration-source",
    "approvals-and-tax",
    "source-traceability",
}

LEDGER_INPUTS = {"issues", "impact_currency", "impact_period", "status_legend", "source_ids"}
LEDGER_SLOTS = {"title", "hero", "exposure_summary", "status_legend", "decision", "sources"}
LEDGER_GATES = {
    "unknown-not-zero",
    "impact-tieout",
    "owner-due-date",
    "evidence-source",
    "resolution-closes-gap",
    "decision-gate-link",
}

MARKET_INPUTS = {"population_base", "stages", "scenarios", "unit_economics", "decision_implications", "source_ids"}
MARKET_GATES = {"common-denominator", "monotonic-funnel", "penetration-tieout", "scenario-case-tieout", "revenue-tieout", "source-traceability"}
PORTFOLIO_INPUTS = {"products", "dimensions", "mix_metrics", "decision_implications", "source_ids"}
PORTFOLIO_GATES = {"matrix-completeness", "unit-consistency", "mix-sum", "margin-price-period", "product-role-evidence", "source-traceability"}
CAPABILITY_INPUTS = {"layers", "proof_metrics", "flywheel_inputs", "operating_outputs", "risks_to_verify", "source_ids"}
CAPABILITY_GATES = {"ordered-layer-ids", "causal-layer-link", "layer-proof", "output-derivation", "moat-not-claim-only", "source-traceability"}
EARNINGS_INPUTS = {"periods", "bridge_items", "adjustment_classification", "cash_conversion", "decision_implications", "source_ids"}
EARNINGS_GATES = {"bridge-tieout", "sign-and-classification", "period-currency-consistency", "non-gaap-definition", "cash-conversion-tieout", "source-traceability"}
MARKET_RANKING_INPUTS = {"market_definition", "periods", "segments", "rankings", "decision_implications", "source_ids"}
MARKET_RANKING_GATES = {"period-continuity", "segment-total-tieout", "cagr-tieout", "ranking-consistency", "definition-consistency", "source-traceability"}
DRIVER_OUTLOOK_INPUTS = {"drivers", "outlooks", "links", "risks_to_thesis", "decision_implications", "source_ids"}
DRIVER_OUTLOOK_GATES = {"driver-evidence", "outlook-horizon", "link-referential-integrity", "outlook-support-coverage", "risk-separation", "source-traceability"}
SEGMENT_GROWTH_INPUTS = {"periods", "total_revenue", "segments", "mix_metrics", "growth_drivers", "source_ids"}
SEGMENT_GROWTH_GATES = {"common-period-currency-unit", "segment-total-tieout", "cagr-tieout", "mix-tieout", "driver-segment-link", "source-traceability"}
MARGIN_MIX_INPUTS = {"periods", "segment_gross_profit", "segment_margins", "margin_drivers", "decision_implications", "source_ids"}
MARGIN_MIX_GATES = {"gross-profit-sum", "total-margin-tieout", "segment-margin-tieout", "period-currency-consistency", "driver-classification", "source-traceability"}
OPERATING_LEVERAGE_INPUTS = {"periods", "expense_categories", "normalization_items", "operating_leverage_summary", "source_ids"}
OPERATING_LEVERAGE_GATES = {"ratio-tieout", "common-period-currency-unit", "category-definition-consistency", "normalization-disclosure", "leverage-not-cost-cutting-only", "source-traceability"}
LIQUIDITY_INPUTS = {"periods", "ratio_definitions", "working_capital_drivers", "thresholds", "decision_implications", "source_ids"}
LIQUIDITY_GATES = {"ratio-definition-and-tieout", "period-currency-unit-consistency", "cash-classification", "working-capital-link", "threshold-source", "source-traceability"}
OWNERSHIP_TREE_INPUTS = {"entities", "ownership_edges", "control_summary", "jurisdictions", "open_questions", "source_ids"}
OWNERSHIP_TREE_GATES = {"stable-entity-ids", "edge-referential-integrity", "ownership-sum", "acyclic-ownership", "control-and-perimeter", "source-traceability"}
VALUATION_INPUTS = {"valuation_context", "valuation_methods", "price_anchors", "normalization", "decision_implications", "source_ids"}
VALUATION_GATES = {"common-axis", "range-order", "axis-coverage", "premium-discount-tieout", "ev-equity-normalization", "basis-consistency", "source-traceability"}
TIMELINE_INPUTS = {"execution_context", "phases", "milestones", "owners", "deliverables", "decision_gates", "critical_path", "decision_implications", "source_ids"}
TIMELINE_GATES = {"ordered-time-axis", "dependency-integrity", "owner-deliverable-coverage", "decision-gate-link", "gate-criteria-testable", "critical-path-target", "status-as-of-date", "source-traceability"}
SOURCES_USES_INPUTS = {"transaction_context", "sources", "uses", "ownership_before", "ownership_after", "bridge_adjustments", "decision_implications", "source_ids"}
SOURCES_USES_GATES = {"sources-uses-tie", "ownership-sum-before", "ownership-sum-after", "dilution-tieout", "bridge-reconciliation", "instrument-terms", "source-traceability"}
RISK_HEATMAP_INPUTS = {"risk_context", "risks", "heatmap_scale", "decision_conditions", "mitigations", "decision_implications", "source_ids"}
RISK_HEATMAP_GATES = {"score-range", "severity-tieout", "risk-evidence", "owner-mitigation-coverage", "exposure-period-unit", "decision-condition-testable", "source-traceability"}
THREE_FLOWS_INPUTS = {"model_context", "nodes", "contract_flows", "cash_flows", "goods_flows", "economics", "control_points", "decision_implications", "source_ids"}
THREE_FLOWS_GATES = {"stable-node-ids", "flow-referential-integrity", "direction-and-timing", "economics-link", "revenue-recognition-control", "cash-reconciliation", "source-traceability"}
COMPETITION_INPUTS = {"competition_context", "axes", "peers", "quadrant_interpretations", "peer_evidence", "decision_implications", "source_ids"}
COMPETITION_GATES = {"common-axis-definition", "coordinate-range", "bubble-size-positive", "single-subject", "peer-table-tieout", "period-perimeter-comparability", "source-traceability"}
TRANSITION_INPUTS = {"transition_context", "dimensions", "initiatives", "milestones", "dependencies", "decision_gates", "decision_implications", "source_ids"}
TRANSITION_GATES = {"common-dimension-unit", "gap-tieout", "initiative-coverage", "contribution-reconciliation", "milestone-sequence", "dependency-integrity", "decision-gate-testable", "source-traceability"}

ISSUE_STATUSES = {"open", "in-progress", "closed", "blocked", "qualified"}
IMPACT_STATUSES = {"quantified", "not_quantified", "not_applicable"}
STATEMENT_IMPACTS = {"yes", "no", "unknown"}
OPERATION_TYPES = {"create", "transfer", "acquire", "merge", "dissolve", "rename", "terminate-contract", "establish-contract"}
SELECTOR_OPERATORS = {"eq", "neq", "gte", "lte", "in", "nonempty", "truthy", "falsy"}


def load_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError("top-level JSON value must be an object")
    return value


def is_slug(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value))


def nonempty_list(value: Any) -> bool:
    return isinstance(value, list) and len(value) > 0


def duplicate_values(values: list[Any]) -> list[Any]:
    seen: set[Any] = set()
    duplicates: set[Any] = set()
    for value in values:
        if value in seen:
            duplicates.add(value)
        seen.add(value)
    return sorted(duplicates)


def valid_iso_date(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def validate_recipe(recipe: dict[str, Any], path: Path) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    missing = sorted(RECIPE_REQUIRED - set(recipe))
    if missing:
        failures.append(f"missing required fields: {missing}")

    if recipe.get("schema_version") != 1:
        failures.append("schema_version must equal 1")
    if not isinstance(recipe.get("boundary"), str) or not recipe.get("boundary", "").strip():
        failures.append("boundary must be a non-empty string")

    recipe_id = recipe.get("recipe_id")
    if not is_slug(recipe_id):
        failures.append("recipe_id must be a lowercase hyphen-case slug")
    if recipe.get("top_level_family") not in ALLOWED_FAMILIES:
        failures.append("top_level_family is not one of the 12 allowed families")
    if not isinstance(recipe.get("decision_job"), str) or len(recipe.get("decision_job", "").strip()) < 40:
        failures.append("decision_job must be a specific non-empty statement")

    trigger = recipe.get("trigger")
    if not isinstance(trigger, dict):
        failures.append("trigger must be an object")
    else:
        for field in ("all", "prefer_when", "reject_when"):
            if not nonempty_list(trigger.get(field)):
                failures.append(f"trigger.{field} must be a non-empty list")

    selector = recipe.get("selector")
    if not isinstance(selector, dict):
        failures.append("selector must be an object")
    else:
        if not isinstance(selector.get("selection_priority"), int):
            failures.append("selector.selection_priority must be an integer")
        for group in ("all", "reject"):
            conditions = selector.get(group)
            if not isinstance(conditions, list) or (group == "all" and not conditions):
                failures.append(f"selector.{group} must be {'a non-empty' if group == 'all' else 'an'} list")
                continue
            for condition in conditions:
                if not isinstance(condition, dict):
                    failures.append(f"selector.{group} conditions must be objects")
                    continue
                if not isinstance(condition.get("path"), str) or not condition.get("path", "").startswith("recipe_signals."):
                    failures.append(f"selector.{group} condition path must start with recipe_signals.")
                if condition.get("operator") not in SELECTOR_OPERATORS:
                    failures.append(f"selector.{group} condition has an invalid operator")
                if condition.get("operator") not in {"nonempty", "truthy", "falsy"} and "value" not in condition:
                    failures.append(f"selector.{group} condition needs a value")

    required_inputs = recipe.get("required_inputs")
    input_fields: set[str] = set()
    if not nonempty_list(required_inputs):
        failures.append("required_inputs must be a non-empty list")
    else:
        raw_fields = [item.get("field") for item in required_inputs if isinstance(item, dict)]
        duplicates = duplicate_values(raw_fields)
        if duplicates:
            failures.append(f"duplicate required input fields: {duplicates}")
        input_fields = {field for field in raw_fields if isinstance(field, str)}
        for item in required_inputs:
            if not isinstance(item, dict):
                failures.append("every required_inputs item must be an object")
                continue
            if not isinstance(item.get("field"), str) or not item.get("field"):
                failures.append("every required input needs a field")
            if not isinstance(item.get("type"), str) or not item.get("type"):
                failures.append(f"input {item.get('field')} needs a type")
            if item.get("required") is not True:
                warnings.append(f"input {item.get('field')} is not marked required")
            if not isinstance(item.get("purpose"), str) or not item.get("purpose", "").strip():
                failures.append(f"input {item.get('field')} needs a purpose")

    evidence = recipe.get("evidence_contract")
    if not isinstance(evidence, dict) or not isinstance(evidence.get("hero_evidence"), str):
        failures.append("evidence_contract.hero_evidence is required")
    elif len(evidence.get("supporting_zones", [])) < 2:
        failures.append("evidence_contract needs at least two supporting_zones")

    slots = recipe.get("slot_contract")
    slot_ids: set[str] = set()
    if not nonempty_list(slots):
        failures.append("slot_contract must be a non-empty list")
    else:
        raw_slot_ids = [item.get("slot_id") for item in slots if isinstance(item, dict)]
        duplicates = duplicate_values(raw_slot_ids)
        if duplicates:
            failures.append(f"duplicate slot ids: {duplicates}")
        slot_ids = {slot for slot in raw_slot_ids if isinstance(slot, str)}
        for required_slot in ("title", "hero", "decision", "sources"):
            if required_slot not in slot_ids:
                failures.append(f"slot_contract missing '{required_slot}'")
        for item in slots:
            if not isinstance(item, dict):
                failures.append("every slot_contract item must be an object")
                continue
            if item.get("required") is not True:
                warnings.append(f"slot {item.get('slot_id')} is not marked required")
            if not isinstance(item.get("role"), str) or not item.get("role", "").strip():
                failures.append(f"slot {item.get('slot_id')} needs a role")
            if not isinstance(item.get("capacity"), dict):
                failures.append(f"slot {item.get('slot_id')} needs capacity metadata")

    composition = recipe.get("composition")
    if not isinstance(composition, dict):
        failures.append("composition must be an object")
    else:
        for field in ("reading_path", "silhouette", "visual_center", "connection_form"):
            if not isinstance(composition.get(field), str) or not composition.get(field, "").strip():
                failures.append(f"composition.{field} is required")
        shares = composition.get("primary_area_share"), composition.get("secondary_area_share")
        if not all(isinstance(value, (int, float)) for value in shares):
            failures.append("composition area shares must be numeric")
        elif abs(sum(shares) - 1.0) > 0.001:
            failures.append("composition area shares must sum to 1.0")

    density = recipe.get("density_budget")
    if not isinstance(density, dict) or density.get("mode") != "finance-dense":
        failures.append("density_budget.mode must equal finance-dense")
    else:
        chars = density.get("visible_chars", {})
        values = [chars.get(key) for key in ("min", "target_min", "target_max", "max")]
        if not all(isinstance(value, int) for value in values) or values != sorted(values):
            failures.append("visible_chars must be ordered integer min/target_min/target_max/max values")
        occupancy = density.get("content_occupancy", {})
        low, high = occupancy.get("min"), occupancy.get("max")
        if not isinstance(low, (int, float)) or not isinstance(high, (int, float)) or not (0.7 <= low <= high <= 0.92):
            failures.append("content_occupancy must be within 0.70-0.92")
        if not isinstance(density.get("min_supporting_zones"), int) or density.get("min_supporting_zones", 0) < 2:
            failures.append("density_budget needs at least two supporting zones")

    gates = recipe.get("financial_integrity_gates")
    gate_ids: set[str] = set()
    if not isinstance(gates, list) or len(gates) < 4:
        failures.append("financial_integrity_gates must contain at least four gates")
    else:
        raw_gate_ids = [item.get("gate_id") for item in gates if isinstance(item, dict)]
        duplicates = duplicate_values(raw_gate_ids)
        if duplicates:
            failures.append(f"duplicate gate ids: {duplicates}")
        gate_ids = {gate for gate in raw_gate_ids if isinstance(gate, str)}
        for item in gates:
            if not isinstance(item, dict) or not isinstance(item.get("rule"), str) or not item.get("rule", "").strip():
                failures.append("every financial gate needs gate_id and rule")

    fallbacks = recipe.get("fallbacks")
    if not nonempty_list(fallbacks):
        failures.append("fallbacks must be a non-empty list")
    else:
        for fallback in fallbacks:
            if not isinstance(fallback, dict) or not fallback.get("condition") or not fallback.get("recipe_id"):
                failures.append("every fallback needs condition and recipe_id")

    signature = recipe.get("diversity_signature")
    if not isinstance(signature, dict):
        failures.append("diversity_signature must be an object")
    else:
        missing_signature = sorted(DIVERSITY_FIELDS - set(signature))
        if missing_signature:
            failures.append(f"diversity_signature missing fields: {missing_signature}")
        for field in DIVERSITY_FIELDS:
            if field in signature and (not isinstance(signature[field], str) or not signature[field].strip()):
                failures.append(f"diversity_signature.{field} must be non-empty")

    if not isinstance(recipe.get("qa_checks"), list) or len(recipe.get("qa_checks", [])) < 4:
        failures.append("qa_checks must contain at least four checks")

    if recipe_id == "legal-entity-mutation-sequence":
        if not LEGAL_INPUTS.issubset(input_fields):
            failures.append(f"legal recipe missing inputs: {sorted(LEGAL_INPUTS - input_fields)}")
        if not LEGAL_SLOTS.issubset(slot_ids):
            failures.append(f"legal recipe missing slots: {sorted(LEGAL_SLOTS - slot_ids)}")
        if not LEGAL_GATES.issubset(gate_ids):
            failures.append(f"legal recipe missing gates: {sorted(LEGAL_GATES - gate_ids)}")
    elif recipe_id == "issue-impact-resolution-ledger":
        if not LEDGER_INPUTS.issubset(input_fields):
            failures.append(f"ledger recipe missing inputs: {sorted(LEDGER_INPUTS - input_fields)}")
        if not LEDGER_SLOTS.issubset(slot_ids):
            failures.append(f"ledger recipe missing slots: {sorted(LEDGER_SLOTS - slot_ids)}")
        if not LEDGER_GATES.issubset(gate_ids):
            failures.append(f"ledger recipe missing gates: {sorted(LEDGER_GATES - gate_ids)}")
    elif recipe_id == "market-penetration-funnel-and-white-space":
        if not MARKET_INPUTS.issubset(input_fields):
            failures.append(f"market penetration recipe missing inputs: {sorted(MARKET_INPUTS - input_fields)}")
        if not MARKET_GATES.issubset(gate_ids):
            failures.append(f"market penetration recipe missing gates: {sorted(MARKET_GATES - gate_ids)}")
    elif recipe_id == "product-portfolio-fit-matrix":
        if not PORTFOLIO_INPUTS.issubset(input_fields):
            failures.append(f"product portfolio recipe missing inputs: {sorted(PORTFOLIO_INPUTS - input_fields)}")
        if not PORTFOLIO_GATES.issubset(gate_ids):
            failures.append(f"product portfolio recipe missing gates: {sorted(PORTFOLIO_GATES - gate_ids)}")
    elif recipe_id == "capability-stack-and-proof-band":
        if not CAPABILITY_INPUTS.issubset(input_fields):
            failures.append(f"capability stack recipe missing inputs: {sorted(CAPABILITY_INPUTS - input_fields)}")
        if not CAPABILITY_GATES.issubset(gate_ids):
            failures.append(f"capability stack recipe missing gates: {sorted(CAPABILITY_GATES - gate_ids)}")
    elif recipe_id == "adjusted-earnings-reconciliation":
        if not EARNINGS_INPUTS.issubset(input_fields):
            failures.append(f"adjusted earnings recipe missing inputs: {sorted(EARNINGS_INPUTS - input_fields)}")
        if not EARNINGS_GATES.issubset(gate_ids):
            failures.append(f"adjusted earnings recipe missing gates: {sorted(EARNINGS_GATES - gate_ids)}")
    elif recipe_id == "market-growth-and-ranking-dashboard":
        if not MARKET_RANKING_INPUTS.issubset(input_fields):
            failures.append(f"market ranking recipe missing inputs: {sorted(MARKET_RANKING_INPUTS - input_fields)}")
        if not MARKET_RANKING_GATES.issubset(gate_ids):
            failures.append(f"market ranking recipe missing gates: {sorted(MARKET_RANKING_GATES - gate_ids)}")
    elif recipe_id == "growth-driver-to-outlook-map":
        if not DRIVER_OUTLOOK_INPUTS.issubset(input_fields):
            failures.append(f"driver outlook recipe missing inputs: {sorted(DRIVER_OUTLOOK_INPUTS - input_fields)}")
        if not DRIVER_OUTLOOK_GATES.issubset(gate_ids):
            failures.append(f"driver outlook recipe missing gates: {sorted(DRIVER_OUTLOOK_GATES - gate_ids)}")
    elif recipe_id == "segment-growth-small-multiples":
        if not SEGMENT_GROWTH_INPUTS.issubset(input_fields):
            failures.append(f"segment growth recipe missing inputs: {sorted(SEGMENT_GROWTH_INPUTS - input_fields)}")
        if not SEGMENT_GROWTH_GATES.issubset(gate_ids):
            failures.append(f"segment growth recipe missing gates: {sorted(SEGMENT_GROWTH_GATES - gate_ids)}")
    elif recipe_id == "margin-mix-profitability-dashboard":
        if not MARGIN_MIX_INPUTS.issubset(input_fields):
            failures.append(f"margin mix recipe missing inputs: {sorted(MARGIN_MIX_INPUTS - input_fields)}")
        if not MARGIN_MIX_GATES.issubset(gate_ids):
            failures.append(f"margin mix recipe missing gates: {sorted(MARGIN_MIX_GATES - gate_ids)}")
    elif recipe_id == "operating-leverage-small-multiples":
        if not OPERATING_LEVERAGE_INPUTS.issubset(input_fields):
            failures.append(f"operating leverage recipe missing inputs: {sorted(OPERATING_LEVERAGE_INPUTS - input_fields)}")
        if not OPERATING_LEVERAGE_GATES.issubset(gate_ids):
            failures.append(f"operating leverage recipe missing gates: {sorted(OPERATING_LEVERAGE_GATES - gate_ids)}")
    elif recipe_id == "liquidity-and-cash-conversion-dashboard":
        if not LIQUIDITY_INPUTS.issubset(input_fields):
            failures.append(f"liquidity recipe missing inputs: {sorted(LIQUIDITY_INPUTS - input_fields)}")
        if not LIQUIDITY_GATES.issubset(gate_ids):
            failures.append(f"liquidity recipe missing gates: {sorted(LIQUIDITY_GATES - gate_ids)}")
    elif recipe_id == "ownership-control-subsidiary-tree":
        if not OWNERSHIP_TREE_INPUTS.issubset(input_fields):
            failures.append(f"ownership tree recipe missing inputs: {sorted(OWNERSHIP_TREE_INPUTS - input_fields)}")
        if not OWNERSHIP_TREE_GATES.issubset(gate_ids):
            failures.append(f"ownership tree recipe missing gates: {sorted(OWNERSHIP_TREE_GATES - gate_ids)}")
    elif recipe_id == "valuation-football-field-and-price-bridge":
        if not VALUATION_INPUTS.issubset(input_fields):
            failures.append(f"valuation recipe missing inputs: {sorted(VALUATION_INPUTS - input_fields)}")
        if not VALUATION_GATES.issubset(gate_ids):
            failures.append(f"valuation recipe missing gates: {sorted(VALUATION_GATES - gate_ids)}")
    elif recipe_id == "transaction-timeline-and-decision-gates":
        if not TIMELINE_INPUTS.issubset(input_fields):
            failures.append(f"timeline recipe missing inputs: {sorted(TIMELINE_INPUTS - input_fields)}")
        if not TIMELINE_GATES.issubset(gate_ids):
            failures.append(f"timeline recipe missing gates: {sorted(TIMELINE_GATES - gate_ids)}")
    elif recipe_id == "transaction-sources-uses-and-dilution":
        if not SOURCES_USES_INPUTS.issubset(input_fields):
            failures.append(f"sources and uses recipe missing inputs: {sorted(SOURCES_USES_INPUTS - input_fields)}")
        if not SOURCES_USES_GATES.issubset(gate_ids):
            failures.append(f"sources and uses recipe missing gates: {sorted(SOURCES_USES_GATES - gate_ids)}")
    elif recipe_id == "risk-heatmap-and-decision-conditions":
        if not RISK_HEATMAP_INPUTS.issubset(input_fields):
            failures.append(f"risk heatmap recipe missing inputs: {sorted(RISK_HEATMAP_INPUTS - input_fields)}")
        if not RISK_HEATMAP_GATES.issubset(gate_ids):
            failures.append(f"risk heatmap recipe missing gates: {sorted(RISK_HEATMAP_GATES - gate_ids)}")
    elif recipe_id == "parallel-contract-cash-goods-flows":
        if not THREE_FLOWS_INPUTS.issubset(input_fields):
            failures.append(f"parallel flows recipe missing inputs: {sorted(THREE_FLOWS_INPUTS - input_fields)}")
        if not THREE_FLOWS_GATES.issubset(gate_ids):
            failures.append(f"parallel flows recipe missing gates: {sorted(THREE_FLOWS_GATES - gate_ids)}")
    elif recipe_id == "competitive-positioning-and-peer-evidence":
        if not COMPETITION_INPUTS.issubset(input_fields):
            failures.append(f"competition recipe missing inputs: {sorted(COMPETITION_INPUTS - input_fields)}")
        if not COMPETITION_GATES.issubset(gate_ids):
            failures.append(f"competition recipe missing gates: {sorted(COMPETITION_GATES - gate_ids)}")
    elif recipe_id == "current-target-transition-path":
        if not TRANSITION_INPUTS.issubset(input_fields):
            failures.append(f"transition recipe missing inputs: {sorted(TRANSITION_INPUTS - input_fields)}")
        if not TRANSITION_GATES.issubset(gate_ids):
            failures.append(f"transition recipe missing gates: {sorted(TRANSITION_GATES - gate_ids)}")

    return {
        "file": str(path),
        "recipe_id": recipe_id,
        "status": "passed" if not failures else "failed",
        "warnings": warnings,
        "failures": failures,
    }


def validate_impact(impact: Any, field: str, issue_id: str, failures: list[str]) -> None:
    if not isinstance(impact, dict):
        failures.append(f"issue {issue_id} {field} must be an object")
        return
    status = impact.get("status")
    if status not in IMPACT_STATUSES:
        failures.append(f"issue {issue_id} {field}.status is invalid")
        return
    if status == "quantified":
        required = ("value", "unit", "currency", "period", "fact_id")
        for key in required:
            if key not in impact or impact[key] in (None, ""):
                failures.append(f"issue {issue_id} quantified {field} missing {key}")
        if not isinstance(impact.get("value"), (int, float)):
            failures.append(f"issue {issue_id} quantified {field}.value must be numeric")
    elif status == "not_quantified":
        if "value" in impact and impact.get("value") is not None:
            failures.append(f"issue {issue_id} {field} is not_quantified but contains a value")
        if not isinstance(impact.get("reason"), str) or not impact.get("reason", "").strip():
            failures.append(f"issue {issue_id} not_quantified {field} needs a reason")
    elif status == "not_applicable":
        if "value" in impact and impact.get("value") is not None:
            failures.append(f"issue {issue_id} {field} is not_applicable but contains a value")
        if not isinstance(impact.get("reason"), str) or not impact.get("reason", "").strip():
            failures.append(f"issue {issue_id} not_applicable {field} needs a reason")


def validate_legal_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    if not isinstance(data.get("sequence_id"), str) or not data.get("sequence_id", "").strip():
        failures.append("data.sequence_id is required")
    states = data.get("states")
    if not isinstance(states, list) or len(states) < 2:
        failures.append("legal instance needs at least two states")
        return

    state_ids = [state.get("state_id") for state in states if isinstance(state, dict)]
    if len(state_ids) != len(states) or any(not isinstance(state_id, str) or not state_id for state_id in state_ids):
        failures.append("every state needs a non-empty state_id")
        return
    duplicates = duplicate_values(state_ids)
    if duplicates:
        failures.append(f"duplicate state ids: {duplicates}")
    state_index = {state_id: idx for idx, state_id in enumerate(state_ids)}
    entities_by_state: dict[str, set[str]] = {}
    top_sources = set(instance.get("source_ids", []))

    for state in states:
        state_id = state["state_id"]
        entities = state.get("entities")
        if not nonempty_list(entities):
            failures.append(f"state {state_id} needs entities")
            entities = []
        entity_ids = [entity.get("entity_id") for entity in entities if isinstance(entity, dict)]
        if len(entity_ids) != len(entities) or any(not isinstance(entity_id, str) or not entity_id for entity_id in entity_ids):
            failures.append(f"state {state_id} has invalid entity IDs")
        duplicates = duplicate_values(entity_ids)
        if duplicates:
            failures.append(f"state {state_id} has duplicate entity IDs: {duplicates}")
        entity_set = {entity_id for entity_id in entity_ids if isinstance(entity_id, str)}
        entities_by_state[state_id] = entity_set
        if not nonempty_list(state.get("source_ids")):
            failures.append(f"state {state_id} needs source_ids")
        elif not set(state.get("source_ids", [])).issubset(top_sources):
            failures.append(f"state {state_id} cites unknown source_ids")

        edges = state.get("ownership_edges")
        if not isinstance(edges, list):
            failures.append(f"state {state_id} ownership_edges must be a list")
            edges = []
        incoming: dict[str, float] = defaultdict(float)
        for edge in edges:
            if not isinstance(edge, dict):
                failures.append(f"state {state_id} has a non-object ownership edge")
                continue
            owner, target, percent = edge.get("owner_id"), edge.get("target_id"), edge.get("percent")
            if owner not in entity_set or target not in entity_set:
                failures.append(f"state {state_id} ownership edge references an unknown entity")
            if not isinstance(percent, (int, float)) or not (0 < percent <= 100):
                failures.append(f"state {state_id} ownership percentage must be in (0,100]")
            elif isinstance(target, str):
                incoming[target] += float(percent)
        if state.get("ownership_complete") is True:
            for target, total in incoming.items():
                if abs(total - 100.0) > 0.05:
                    failures.append(f"state {state_id} ownership for {target} sums to {total:.2f}%, not 100%")
        elif state.get("ownership_complete") is not False:
            failures.append(f"state {state_id} ownership_complete must be boolean")

    operations = data.get("operations")
    if not nonempty_list(operations):
        failures.append("legal instance needs operations")
        return
    transition_pairs: set[tuple[str, str]] = set()
    for operation in operations:
        if not isinstance(operation, dict):
            failures.append("every operation must be an object")
            continue
        op_id = operation.get("operation_id", "<unknown>")
        from_state, to_state = operation.get("from_state"), operation.get("to_state")
        if from_state not in state_index or to_state not in state_index:
            failures.append(f"operation {op_id} references an unknown state")
            continue
        if state_index[to_state] != state_index[from_state] + 1:
            failures.append(f"operation {op_id} must link adjacent ordered states")
        transition_pairs.add((from_state, to_state))
        if operation.get("operation_type") not in OPERATION_TYPES:
            failures.append(f"operation {op_id} has invalid operation_type")
        entity_ids = operation.get("entity_ids")
        if not nonempty_list(entity_ids):
            failures.append(f"operation {op_id} needs entity_ids")
        else:
            allowed_entities = entities_by_state[from_state] | entities_by_state[to_state]
            unknown = sorted(set(entity_ids) - allowed_entities)
            if unknown:
                failures.append(f"operation {op_id} references unknown entities: {unknown}")
        consideration = operation.get("consideration")
        if not isinstance(consideration, dict) or consideration.get("kind") not in {"cash", "shares", "nominal", "none"}:
            failures.append(f"operation {op_id} needs a valid consideration")
        elif consideration.get("kind") == "cash":
            for key in ("amount", "currency", "payer_id", "payee_id"):
                if consideration.get(key) in (None, ""):
                    failures.append(f"cash operation {op_id} missing consideration.{key}")
            if not isinstance(consideration.get("amount"), (int, float)) or consideration.get("amount", 0) <= 0:
                failures.append(f"cash operation {op_id} consideration.amount must be positive")
            if not nonempty_list(consideration.get("source_of_funds")):
                failures.append(f"cash operation {op_id} needs source_of_funds")
        if not nonempty_list(operation.get("approvals_or_filings")):
            failures.append(f"operation {op_id} needs approvals_or_filings")
        if not isinstance(operation.get("tax_or_fx_effect"), str) or not operation.get("tax_or_fx_effect", "").strip():
            failures.append(f"operation {op_id} needs tax_or_fx_effect")
        if not isinstance(operation.get("completion_condition"), str) or not operation.get("completion_condition", "").strip():
            failures.append(f"operation {op_id} needs completion_condition")
        if not nonempty_list(operation.get("source_ids")):
            failures.append(f"operation {op_id} needs source_ids")
        elif not set(operation.get("source_ids", [])).issubset(top_sources):
            failures.append(f"operation {op_id} cites unknown source_ids")

    expected_pairs = {(state_ids[i], state_ids[i + 1]) for i in range(len(state_ids) - 1)}
    missing_pairs = sorted(expected_pairs - transition_pairs)
    if missing_pairs:
        failures.append(f"missing operations for adjacent state transitions: {missing_pairs}")
    if not isinstance(data.get("open_decisions"), list):
        failures.append("data.open_decisions must be a list")


def validate_ledger_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    issues = data.get("issues")
    if not isinstance(issues, list) or len(issues) < 3:
        failures.append("ledger instance needs at least three issues")
        return
    if len(issues) > 8:
        failures.append("ledger instance exceeds eight issues; split by workstream")
    top_sources = set(instance.get("source_ids", []))
    legends = data.get("status_legend")
    if not nonempty_list(legends):
        failures.append("data.status_legend must be a non-empty list")
        legend_statuses: set[str] = set()
    else:
        legend_statuses = {item.get("status") for item in legends if isinstance(item, dict)}
    issue_ids = [issue.get("issue_id") for issue in issues if isinstance(issue, dict)]
    if len(issue_ids) != len(issues) or any(not isinstance(issue_id, str) or not issue_id for issue_id in issue_ids):
        failures.append("every issue needs a non-empty issue_id")
    duplicates = duplicate_values(issue_ids)
    if duplicates:
        failures.append(f"duplicate issue ids: {duplicates}")

    for issue in issues:
        if not isinstance(issue, dict):
            failures.append("every issue must be an object")
            continue
        issue_id = issue.get("issue_id", "<unknown>")
        for field in ("category", "problem", "evidence_summary", "resolution", "owner", "due_date", "decision_gate"):
            if not isinstance(issue.get(field), str) or not issue.get(field, "").strip():
                failures.append(f"issue {issue_id} needs {field}")
        if not valid_iso_date(issue.get("due_date")):
            failures.append(f"issue {issue_id} due_date must be YYYY-MM-DD")
        if issue.get("financial_statement_impact") not in STATEMENT_IMPACTS:
            failures.append(f"issue {issue_id} has invalid financial_statement_impact")
        status = issue.get("status")
        if status not in ISSUE_STATUSES:
            failures.append(f"issue {issue_id} has invalid status")
        elif status not in legend_statuses:
            failures.append(f"issue {issue_id} status is absent from status_legend")
        validate_impact(issue.get("revenue_impact"), "revenue_impact", issue_id, failures)
        validate_impact(issue.get("profit_impact"), "profit_impact", issue_id, failures)
        if not nonempty_list(issue.get("source_ids")):
            failures.append(f"issue {issue_id} needs source_ids")
        elif not set(issue.get("source_ids", [])).issubset(top_sources):
            failures.append(f"issue {issue_id} cites unknown source_ids")
        if len(issue.get("resolution", "").strip()) < 12:
            warnings.append(f"issue {issue_id} resolution may be too vague")

    if "impact_currency" not in data:
        failures.append("data.impact_currency is required, including explicit null")
    if "impact_period" not in data:
        failures.append("data.impact_period is required, including explicit null")


def validate_source_subset(item: dict[str, Any], top_sources: set[str], label: str, failures: list[str]) -> None:
    source_ids = item.get("source_ids")
    if not nonempty_list(source_ids):
        failures.append(f"{label} needs source_ids")
    elif not set(source_ids).issubset(top_sources):
        failures.append(f"{label} cites unknown source_ids")


def validate_market_penetration_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    population = data.get("population_base")
    if not isinstance(population, dict):
        failures.append("data.population_base must be an object")
        return
    base_value = population.get("value")
    if not isinstance(base_value, (int, float)) or isinstance(base_value, bool) or base_value <= 0:
        failures.append("population_base.value must be positive numeric")
        return
    for field in ("unit", "period", "geography"):
        if not isinstance(population.get(field), str) or not population.get(field, "").strip():
            failures.append(f"population_base.{field} is required")
    validate_source_subset(population, top_sources, "population_base", failures)

    stages = data.get("stages")
    if not isinstance(stages, list) or not 3 <= len(stages) <= 5:
        failures.append("market penetration instance needs three to five stages")
        stages = []
    stage_ids = [item.get("stage_id") for item in stages if isinstance(item, dict)]
    if len(stage_ids) != len(stages) or any(not isinstance(value, str) or not value for value in stage_ids):
        failures.append("every market stage needs a non-empty stage_id")
    if duplicate_values(stage_ids):
        failures.append(f"duplicate market stage ids: {duplicate_values(stage_ids)}")
    previous_value: float | None = None
    for expected_order, stage in enumerate(stages, 1):
        if not isinstance(stage, dict):
            failures.append("every market stage must be an object")
            continue
        stage_id = stage.get("stage_id", "<unknown>")
        if stage.get("order") != expected_order:
            failures.append(f"stage {stage_id} order must equal {expected_order}")
        value, penetration = stage.get("value"), stage.get("penetration")
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            failures.append(f"stage {stage_id} value must be non-negative numeric")
            continue
        if previous_value is not None and value > previous_value + 1e-9:
            failures.append(f"stage {stage_id} increases from the prior funnel stage")
        previous_value = float(value)
        if not isinstance(penetration, (int, float)) or isinstance(penetration, bool):
            failures.append(f"stage {stage_id} penetration must be numeric")
        elif not isclose(float(penetration), float(value) / float(base_value), abs_tol=0.0005):
            failures.append(f"stage {stage_id} penetration does not tie to the common denominator")
        if not isinstance(stage.get("loss_reason"), str) or not stage.get("loss_reason", "").strip():
            failures.append(f"stage {stage_id} needs loss_reason")
        validate_source_subset(stage, top_sources, f"stage {stage_id}", failures)

    economics = data.get("unit_economics")
    if not isinstance(economics, dict):
        failures.append("data.unit_economics must be an object")
        return
    revenue_per_case = economics.get("revenue_per_case")
    if not isinstance(revenue_per_case, (int, float)) or isinstance(revenue_per_case, bool) or revenue_per_case <= 0:
        failures.append("unit_economics.revenue_per_case must be positive numeric")
        return
    for field in ("currency", "unit"):
        if not isinstance(economics.get(field), str) or not economics.get(field, "").strip():
            failures.append(f"unit_economics.{field} is required")
    validate_source_subset(economics, top_sources, "unit_economics", failures)

    scenarios = data.get("scenarios")
    if not nonempty_list(scenarios):
        failures.append("data.scenarios must be a non-empty list")
        scenarios = []
    for scenario in scenarios:
        if not isinstance(scenario, dict):
            failures.append("every scenario must be an object")
            continue
        scenario_id = scenario.get("scenario_id", "<unknown>")
        penetration = scenario.get("penetration")
        cases = scenario.get("implied_cases")
        revenue = scenario.get("revenue_billion")
        if not isinstance(penetration, (int, float)) or not isinstance(cases, (int, float)):
            failures.append(f"scenario {scenario_id} needs numeric penetration and implied_cases")
        elif not isclose(float(cases), float(base_value) * float(penetration), abs_tol=0.01):
            failures.append(f"scenario {scenario_id} implied_cases does not tie out")
        if not isinstance(revenue, (int, float)):
            failures.append(f"scenario {scenario_id} revenue_billion must be numeric")
        elif isinstance(cases, (int, float)) and not isclose(float(revenue), float(cases) * float(revenue_per_case) / 1000.0, abs_tol=0.02):
            failures.append(f"scenario {scenario_id} revenue_billion does not tie out")
        validate_source_subset(scenario, top_sources, f"scenario {scenario_id}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_product_portfolio_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    dimensions = data.get("dimensions")
    if not isinstance(dimensions, list) or len(dimensions) < 5:
        failures.append("product portfolio instance needs at least five dimensions")
        dimensions = []
    dimension_ids = [item.get("dimension_id") for item in dimensions if isinstance(item, dict)]
    if len(dimension_ids) != len(dimensions) or any(not isinstance(value, str) or not value for value in dimension_ids):
        failures.append("every dimension needs a non-empty dimension_id")
    if duplicate_values(dimension_ids):
        failures.append(f"duplicate dimension ids: {duplicate_values(dimension_ids)}")

    products = data.get("products")
    if not isinstance(products, list) or not 3 <= len(products) <= 5:
        failures.append("product portfolio instance needs three to five products")
        products = []
    product_ids = [item.get("product_id") for item in products if isinstance(item, dict)]
    if len(product_ids) != len(products) or any(not isinstance(value, str) or not value for value in product_ids):
        failures.append("every product needs a non-empty product_id")
    if duplicate_values(product_ids):
        failures.append(f"duplicate product ids: {duplicate_values(product_ids)}")
    expected_dimensions = set(dimension_ids)
    for product in products:
        if not isinstance(product, dict):
            failures.append("every product must be an object")
            continue
        product_id = product.get("product_id", "<unknown>")
        values = product.get("values")
        if not isinstance(values, dict):
            failures.append(f"product {product_id} values must be an object")
        else:
            missing = sorted(expected_dimensions - set(values))
            if missing:
                failures.append(f"product {product_id} missing dimensions: {missing}")
            empty = sorted(key for key in expected_dimensions if values.get(key) in (None, ""))
            if empty:
                failures.append(f"product {product_id} has empty dimensions: {empty}")
        validate_source_subset(product, top_sources, f"product {product_id}", failures)

    mix_metrics = data.get("mix_metrics")
    if not nonempty_list(mix_metrics):
        failures.append("data.mix_metrics must be a non-empty list")
        mix_metrics = []
    expected_products = set(product_ids)
    for metric in mix_metrics:
        if not isinstance(metric, dict):
            failures.append("every mix metric must be an object")
            continue
        metric_id = metric.get("metric_id", "<unknown>")
        values = metric.get("values")
        if not nonempty_list(values):
            failures.append(f"mix metric {metric_id} needs values")
            continue
        value_products = {item.get("product_id") for item in values if isinstance(item, dict)}
        if value_products != expected_products:
            failures.append(f"mix metric {metric_id} must cover every product exactly once")
        numeric_values = [item.get("value") for item in values if isinstance(item, dict)]
        if len(numeric_values) != len(values) or any(not isinstance(value, (int, float)) or isinstance(value, bool) for value in numeric_values):
            failures.append(f"mix metric {metric_id} values must be numeric")
        elif metric.get("complete") is True and not isclose(sum(float(value) for value in numeric_values), 100.0, abs_tol=0.05):
            failures.append(f"mix metric {metric_id} does not sum to 100%")
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_capability_stack_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    proof_metrics = data.get("proof_metrics")
    if not isinstance(proof_metrics, list) or len(proof_metrics) < 3:
        failures.append("capability stack instance needs at least three proof metrics")
        proof_metrics = []
    proof_ids = [item.get("metric_id") for item in proof_metrics if isinstance(item, dict)]
    if len(proof_ids) != len(proof_metrics) or any(not isinstance(value, str) or not value for value in proof_ids):
        failures.append("every proof metric needs a non-empty metric_id")
    if duplicate_values(proof_ids):
        failures.append(f"duplicate proof metric ids: {duplicate_values(proof_ids)}")
    for metric in proof_metrics:
        if not isinstance(metric, dict):
            failures.append("every proof metric must be an object")
            continue
        metric_id = metric.get("metric_id", "<unknown>")
        for field in ("value", "unit", "period"):
            if metric.get(field) in (None, ""):
                failures.append(f"proof metric {metric_id} needs {field}")
        validate_source_subset(metric, top_sources, f"proof metric {metric_id}", failures)

    layers = data.get("layers")
    if not isinstance(layers, list) or not 3 <= len(layers) <= 5:
        failures.append("capability stack instance needs three to five layers")
        layers = []
    layer_ids = [item.get("layer_id") for item in layers if isinstance(item, dict)]
    if len(layer_ids) != len(layers) or any(not isinstance(value, str) or not value for value in layer_ids):
        failures.append("every capability layer needs a non-empty layer_id")
    if duplicate_values(layer_ids):
        failures.append(f"duplicate capability layer ids: {duplicate_values(layer_ids)}")
    prior_layers: set[str] = set()
    proof_set = set(proof_ids)
    for expected_order, layer in enumerate(layers, 1):
        if not isinstance(layer, dict):
            failures.append("every capability layer must be an object")
            continue
        layer_id = layer.get("layer_id", "<unknown>")
        if layer.get("order") != expected_order:
            failures.append(f"layer {layer_id} order must equal {expected_order}")
        upstream = layer.get("upstream_layer_ids")
        if not isinstance(upstream, list):
            failures.append(f"layer {layer_id} upstream_layer_ids must be a list")
        elif expected_order > 1 and not upstream:
            failures.append(f"layer {layer_id} needs at least one upstream layer")
        elif not set(upstream).issubset(prior_layers):
            failures.append(f"layer {layer_id} references a non-prior upstream layer")
        cited_proof = layer.get("proof_metric_ids")
        if not nonempty_list(cited_proof):
            failures.append(f"layer {layer_id} needs proof_metric_ids")
        elif not set(cited_proof).issubset(proof_set):
            failures.append(f"layer {layer_id} references an unknown proof metric")
        validate_source_subset(layer, top_sources, f"layer {layer_id}", failures)
        if isinstance(layer_id, str):
            prior_layers.add(layer_id)

    outputs = data.get("operating_outputs")
    if not nonempty_list(outputs):
        failures.append("data.operating_outputs must be a non-empty list")
        outputs = []
    for output in outputs:
        if not isinstance(output, dict):
            failures.append("every operating output must be an object")
            continue
        output_id = output.get("output_id", "<unknown>")
        for field in ("baseline_value", "value"):
            if not isinstance(output.get(field), (int, float)) or isinstance(output.get(field), bool):
                failures.append(f"operating output {output_id} {field} must be numeric")
        for field in ("unit", "period"):
            if not isinstance(output.get(field), str) or not output.get(field, "").strip():
                failures.append(f"operating output {output_id} needs {field}")
        validate_source_subset(output, top_sources, f"operating output {output_id}", failures)
    if not nonempty_list(data.get("flywheel_inputs")):
        failures.append("data.flywheel_inputs must be a non-empty list")
    if not nonempty_list(data.get("risks_to_verify")):
        failures.append("data.risks_to_verify must be a non-empty list")


def validate_adjusted_earnings_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    periods = data.get("periods")
    if not nonempty_list(periods):
        failures.append("data.periods must be a non-empty list")
        periods = []
    period_labels = [item.get("period") for item in periods if isinstance(item, dict)]
    if len(period_labels) != len(periods) or any(not isinstance(value, str) or not value for value in period_labels):
        failures.append("every period row needs a non-empty period")
    if duplicate_values(period_labels):
        failures.append(f"duplicate financial periods: {duplicate_values(period_labels)}")
    currencies = {item.get("currency") for item in periods if isinstance(item, dict)}
    units = {item.get("unit") for item in periods if isinstance(item, dict)}
    if len(currencies) != 1 or None in currencies:
        failures.append("all period rows must use one non-empty currency")
    if len(units) != 1 or None in units:
        failures.append("all period rows must use one non-empty unit")
    for period in periods:
        if not isinstance(period, dict):
            failures.append("every period row must be an object")
            continue
        label = period.get("period", "<unknown>")
        for field in ("revenue", "net_profit", "ebitda", "adjusted_ebitda", "operating_cash_flow"):
            if not isinstance(period.get(field), (int, float)) or isinstance(period.get(field), bool):
                failures.append(f"period {label} {field} must be numeric")
        validate_source_subset(period, top_sources, f"period {label}", failures)

    bridge = data.get("bridge_items")
    if not isinstance(bridge, list) or len(bridge) < 4:
        failures.append("adjusted earnings instance needs at least four bridge items")
        bridge = []
    item_ids = [item.get("item_id") for item in bridge if isinstance(item, dict)]
    if len(item_ids) != len(bridge) or any(not isinstance(value, str) or not value for value in item_ids):
        failures.append("every bridge item needs a non-empty item_id")
    if duplicate_values(item_ids):
        failures.append(f"duplicate bridge item ids: {duplicate_values(item_ids)}")
    running: float | None = None
    adjustment_ids: set[str] = set()
    for expected_order, item in enumerate(bridge, 1):
        if not isinstance(item, dict):
            failures.append("every bridge item must be an object")
            continue
        item_id = item.get("item_id", "<unknown>")
        if item.get("order") != expected_order:
            failures.append(f"bridge item {item_id} order must equal {expected_order}")
        kind, value, sign = item.get("kind"), item.get("value"), item.get("sign")
        if kind not in {"start", "adjustment", "subtotal", "total"}:
            failures.append(f"bridge item {item_id} has invalid kind")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            failures.append(f"bridge item {item_id} value must be numeric")
            continue
        if sign not in {-1, 1}:
            failures.append(f"bridge item {item_id} sign must be -1 or 1")
            continue
        if kind == "start":
            if running is not None:
                failures.append("earnings bridge may contain only one start item")
            running = float(value)
        elif kind == "adjustment":
            if running is None:
                failures.append(f"bridge adjustment {item_id} appears before start")
            else:
                running += float(sign) * float(value)
            if isinstance(item_id, str):
                adjustment_ids.add(item_id)
        elif kind in {"subtotal", "total"}:
            if running is None or not isclose(running, float(value), abs_tol=0.05):
                failures.append(f"bridge {kind} {item_id} does not tie to the running total")
        validate_source_subset(item, top_sources, f"bridge item {item_id}", failures)

    classifications = data.get("adjustment_classification")
    if not nonempty_list(classifications):
        failures.append("data.adjustment_classification must be a non-empty list")
        classifications = []
    classified_ids: set[str] = set()
    for item in classifications:
        if not isinstance(item, dict):
            failures.append("every adjustment classification must be an object")
            continue
        item_id = item.get("item_id", "<unknown>")
        if item_id not in adjustment_ids:
            failures.append(f"classification references non-adjustment item {item_id}")
        if isinstance(item_id, str):
            classified_ids.add(item_id)
        for field in ("recurrence", "cash_nature"):
            if not isinstance(item.get(field), str) or not item.get(field, "").strip():
                failures.append(f"classification {item_id} needs {field}")
        validate_source_subset(item, top_sources, f"classification {item_id}", failures)
    post_ebitda_ids = {item.get("item_id") for item in bridge if isinstance(item, dict) and item.get("kind") == "adjustment" and item.get("order", 0) > 5}
    if post_ebitda_ids - classified_ids:
        failures.append(f"unclassified adjusted earnings items: {sorted(post_ebitda_ids - classified_ids)}")

    conversion = data.get("cash_conversion")
    if not isinstance(conversion, dict):
        failures.append("data.cash_conversion must be an object")
    else:
        numerator, denominator, value = conversion.get("numerator_value"), conversion.get("denominator_value"), conversion.get("value")
        if not all(isinstance(item, (int, float)) and not isinstance(item, bool) for item in (numerator, denominator, value)):
            failures.append("cash_conversion numerator, denominator, and value must be numeric")
        elif denominator == 0 or not isclose(float(value), float(numerator) / float(denominator), abs_tol=0.0005):
            failures.append("cash_conversion value does not tie out")
        validate_source_subset(conversion, top_sources, "cash_conversion", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_series_values(
    rows: Any,
    period_ids: list[str],
    label: str,
    top_sources: set[str],
    failures: list[str],
) -> dict[str, float]:
    if not isinstance(rows, list) or len(rows) != len(period_ids):
        failures.append(f"{label} must contain one row for every period")
        return {}
    result: dict[str, float] = {}
    for row in rows:
        if not isinstance(row, dict):
            failures.append(f"{label} contains a non-object row")
            continue
        period, value = row.get("period"), row.get("value")
        if period not in period_ids:
            failures.append(f"{label} references unknown period {period}")
        if period in result:
            failures.append(f"{label} repeats period {period}")
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            failures.append(f"{label} period {period} value must be numeric")
        elif isinstance(period, str):
            result[period] = float(value)
        validate_source_subset(row, top_sources, f"{label} period {period}", failures)
    if set(result) != set(period_ids):
        failures.append(f"{label} does not cover the declared period axis")
    return result


def validate_declared_cagr(
    cagr: Any,
    values: dict[str, float],
    period_ids: list[str],
    label: str,
    failures: list[str],
) -> None:
    if not isinstance(cagr, dict):
        failures.append(f"{label} CAGR must be an object")
        return
    start, end, value = cagr.get("start_period"), cagr.get("end_period"), cagr.get("value")
    if start not in values or end not in values or start not in period_ids or end not in period_ids:
        failures.append(f"{label} CAGR references unknown boundary periods")
        return
    intervals = period_ids.index(end) - period_ids.index(start)
    if intervals <= 0 or values[start] <= 0 or values[end] < 0:
        failures.append(f"{label} CAGR boundaries are invalid")
        return
    expected = (values[end] / values[start]) ** (1.0 / intervals) - 1.0
    if not isinstance(value, (int, float)) or not isclose(float(value), expected, abs_tol=0.0005):
        failures.append(f"{label} CAGR does not recalculate from boundary values")


def validate_market_growth_ranking_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    definition = data.get("market_definition")
    if not isinstance(definition, dict):
        failures.append("data.market_definition must be an object")
        return
    for field in ("category", "geography", "currency", "unit", "ranking_period"):
        if not isinstance(definition.get(field), str) or not definition.get(field, "").strip():
            failures.append(f"market_definition.{field} is required")
    validate_source_subset(definition, top_sources, "market_definition", failures)

    periods = data.get("periods")
    if not isinstance(periods, list) or len(periods) < 5:
        failures.append("market growth instance needs at least five periods")
        periods = []
    period_ids = [row.get("period") for row in periods if isinstance(row, dict)]
    if len(period_ids) != len(periods) or any(not isinstance(value, str) or not value for value in period_ids):
        failures.append("every market period needs a non-empty period")
    if duplicate_values(period_ids):
        failures.append(f"duplicate market periods: {duplicate_values(period_ids)}")
    totals: dict[str, float] = {}
    statuses: list[str] = []
    for row in periods:
        if not isinstance(row, dict):
            failures.append("every market period must be an object")
            continue
        period, value, status = row.get("period"), row.get("total"), row.get("status")
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
            failures.append(f"market period {period} total must be positive numeric")
        elif isinstance(period, str):
            totals[period] = float(value)
        if status not in {"actual", "forecast"}:
            failures.append(f"market period {period} status must be actual or forecast")
        else:
            statuses.append(status)
        validate_source_subset(row, top_sources, f"market period {period}", failures)
    if "actual" not in statuses or "forecast" not in statuses or statuses != sorted(statuses, key=lambda value: 0 if value == "actual" else 1):
        failures.append("market periods must contain an actual block followed by a forecast block")

    segments = data.get("segments")
    if not isinstance(segments, list) or len(segments) < 2:
        failures.append("market growth instance needs at least two segments")
        segments = []
    segment_maps: list[dict[str, float]] = []
    segment_ids = [item.get("segment_id") for item in segments if isinstance(item, dict)]
    if len(segment_ids) != len(segments) or duplicate_values(segment_ids):
        failures.append("market segment IDs must be unique and complete")
    for segment in segments:
        if not isinstance(segment, dict):
            failures.append("every market segment must be an object")
            continue
        segment_id = segment.get("segment_id", "<unknown>")
        values = validate_series_values(segment.get("values"), period_ids, f"segment {segment_id}", top_sources, failures)
        segment_maps.append(values)
        for cagr_name in ("historical_cagr", "forecast_cagr"):
            validate_declared_cagr(segment.get(cagr_name), values, period_ids, f"segment {segment_id} {cagr_name}", failures)
        validate_source_subset(segment, top_sources, f"segment {segment_id}", failures)
    for period in period_ids:
        if period in totals and all(period in values for values in segment_maps):
            if not isclose(sum(values[period] for values in segment_maps), totals[period], abs_tol=0.05):
                failures.append(f"market segments do not sum to total in {period}")

    rankings = data.get("rankings")
    if not isinstance(rankings, list) or len(rankings) < 3:
        failures.append("market growth instance needs at least three ranked peers")
        rankings = []
    ranks = [row.get("rank") for row in rankings if isinstance(row, dict)]
    if ranks != list(range(1, len(rankings) + 1)):
        failures.append("ranking rows must be sequential from 1")
    shares: list[float] = []
    subject_count = 0
    for row in rankings:
        if not isinstance(row, dict):
            failures.append("every ranking row must be an object")
            continue
        share = row.get("market_share")
        if not isinstance(share, (int, float)) or isinstance(share, bool) or not 0 <= share <= 100:
            failures.append(f"ranking row {row.get('rank')} market_share must be within 0-100")
        else:
            shares.append(float(share))
        subject_count += 1 if row.get("is_subject") is True else 0
        validate_source_subset(row, top_sources, f"ranking row {row.get('rank')}", failures)
    if shares != sorted(shares, reverse=True):
        failures.append("ranking market shares must be non-increasing")
    if subject_count != 1:
        failures.append("ranking must identify exactly one subject row")
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_growth_driver_outlook_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    drivers = data.get("drivers")
    outlooks = data.get("outlooks")
    if not isinstance(drivers, list) or len(drivers) < 2:
        failures.append("driver outlook instance needs at least two drivers")
        drivers = []
    if not isinstance(outlooks, list) or len(outlooks) < 2:
        failures.append("driver outlook instance needs at least two outlooks")
        outlooks = []
    driver_ids = [row.get("driver_id") for row in drivers if isinstance(row, dict)]
    outlook_ids = [row.get("outlook_id") for row in outlooks if isinstance(row, dict)]
    if len(driver_ids) != len(drivers) or duplicate_values(driver_ids):
        failures.append("driver IDs must be unique and complete")
    if len(outlook_ids) != len(outlooks) or duplicate_values(outlook_ids):
        failures.append("outlook IDs must be unique and complete")
    for row in drivers:
        if not isinstance(row, dict):
            failures.append("every driver must be an object")
            continue
        for field in ("category", "mechanism", "period", "validation_metric"):
            if row.get(field) in (None, ""):
                failures.append(f"driver {row.get('driver_id')} needs {field}")
        validate_source_subset(row, top_sources, f"driver {row.get('driver_id')}", failures)
    for row in outlooks:
        if not isinstance(row, dict):
            failures.append("every outlook must be an object")
            continue
        for field in ("market_scope", "horizon", "statement", "validation_metric"):
            if row.get(field) in (None, ""):
                failures.append(f"outlook {row.get('outlook_id')} needs {field}")
        validate_source_subset(row, top_sources, f"outlook {row.get('outlook_id')}", failures)
    supported: set[str] = set()
    used_drivers: set[str] = set()
    links = data.get("links")
    if not nonempty_list(links):
        failures.append("data.links must be a non-empty list")
        links = []
    for row in links:
        if not isinstance(row, dict):
            failures.append("every driver-outlook link must be an object")
            continue
        driver_id, outlook_id = row.get("driver_id"), row.get("outlook_id")
        if driver_id not in driver_ids or outlook_id not in outlook_ids:
            failures.append("driver-outlook link references an unknown ID")
        else:
            used_drivers.add(driver_id)
            supported.add(outlook_id)
        if row.get("direction") not in {"positive", "negative", "mixed"} or not isinstance(row.get("mechanism"), str) or not row.get("mechanism", "").strip():
            failures.append("every driver-outlook link needs direction and mechanism")
        validate_source_subset(row, top_sources, f"driver-outlook link {driver_id}->{outlook_id}", failures)
    if set(outlook_ids) - supported:
        failures.append(f"unsupported outlooks: {sorted(set(outlook_ids) - supported)}")
    if set(driver_ids) - used_drivers:
        failures.append(f"orphan drivers: {sorted(set(driver_ids) - used_drivers)}")
    if not nonempty_list(data.get("risks_to_thesis")) or not nonempty_list(data.get("decision_implications")):
        failures.append("risks_to_thesis and decision_implications must be non-empty lists")


def validate_segment_growth_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    periods = data.get("periods")
    if not isinstance(periods, list) or len(periods) < 3:
        failures.append("segment growth instance needs at least three periods")
        periods = []
    period_ids = [row.get("period") for row in periods if isinstance(row, dict)]
    if len(period_ids) != len(periods) or duplicate_values(period_ids):
        failures.append("period IDs must be unique and complete")
    currencies = {row.get("currency") for row in periods if isinstance(row, dict)}
    units = {row.get("unit") for row in periods if isinstance(row, dict)}
    if len(currencies) != 1 or None in currencies or len(units) != 1 or None in units:
        failures.append("segment growth periods must use one currency and unit")
    for row in periods:
        if isinstance(row, dict):
            validate_source_subset(row, top_sources, f"period {row.get('period')}", failures)
    total = data.get("total_revenue")
    if not isinstance(total, dict):
        failures.append("data.total_revenue must be an object")
        return
    total_values = validate_series_values(total.get("values"), period_ids, "total revenue", top_sources, failures)
    validate_declared_cagr(total.get("cagr"), total_values, period_ids, "total revenue", failures)
    segments = data.get("segments")
    if not isinstance(segments, list) or len(segments) < 3:
        failures.append("segment growth instance needs at least three segments")
        segments = []
    segment_ids = [row.get("segment_id") for row in segments if isinstance(row, dict)]
    if len(segment_ids) != len(segments) or duplicate_values(segment_ids):
        failures.append("segment IDs must be unique and complete")
    segment_maps: dict[str, dict[str, float]] = {}
    for row in segments:
        if not isinstance(row, dict):
            failures.append("every segment must be an object")
            continue
        segment_id = row.get("segment_id", "<unknown>")
        values = validate_series_values(row.get("values"), period_ids, f"segment {segment_id}", top_sources, failures)
        segment_maps[str(segment_id)] = values
        validate_declared_cagr(row.get("cagr"), values, period_ids, f"segment {segment_id}", failures)
        validate_source_subset(row, top_sources, f"segment {segment_id}", failures)
    for period in period_ids:
        if period in total_values and all(period in values for values in segment_maps.values()):
            if not isclose(sum(values[period] for values in segment_maps.values()), total_values[period], abs_tol=0.05):
                failures.append(f"segment revenue does not sum to total in {period}")
    mix_metrics = data.get("mix_metrics")
    if not nonempty_list(mix_metrics):
        failures.append("data.mix_metrics must be a non-empty list")
        mix_metrics = []
    for row in mix_metrics:
        if not isinstance(row, dict) or row.get("period") not in period_ids:
            failures.append("mix metric references an unknown period")
            continue
        values = row.get("values")
        if not isinstance(values, list) or {item.get("segment_id") for item in values if isinstance(item, dict)} != set(segment_ids):
            failures.append(f"mix metric {row.get('period')} must cover every segment")
            continue
        shares = [item.get("value") for item in values if isinstance(item, dict)]
        if any(not isinstance(value, (int, float)) or isinstance(value, bool) for value in shares) or not isclose(sum(float(value) for value in shares), 100.0, abs_tol=0.05):
            failures.append(f"mix metric {row.get('period')} must sum to 100 percent")
    drivers = data.get("growth_drivers")
    if not nonempty_list(drivers):
        failures.append("data.growth_drivers must be a non-empty list")
        drivers = []
    for row in drivers:
        if not isinstance(row, dict) or not nonempty_list(row.get("segment_ids")) or not set(row.get("segment_ids", [])).issubset(set(segment_ids)):
            failures.append("growth driver must reference declared segments")
            continue
        validate_source_subset(row, top_sources, f"growth driver {row.get('driver_id')}", failures)


def validate_margin_mix_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    periods = data.get("periods")
    if not isinstance(periods, list) or len(periods) < 3:
        failures.append("margin mix instance needs at least three periods")
        periods = []
    period_ids = [row.get("period") for row in periods if isinstance(row, dict)]
    if len(period_ids) != len(periods) or duplicate_values(period_ids):
        failures.append("margin periods must be unique and complete")
    totals: dict[str, tuple[float, float]] = {}
    for row in periods:
        if not isinstance(row, dict):
            failures.append("every margin period must be an object")
            continue
        period = row.get("period")
        revenue, gross_profit, margin = row.get("revenue"), row.get("gross_profit"), row.get("gross_margin")
        if not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in (revenue, gross_profit, margin)) or revenue == 0:
            failures.append(f"margin period {period} needs numeric revenue, gross_profit, and gross_margin")
        else:
            totals[str(period)] = (float(revenue), float(gross_profit))
            if not isclose(float(margin), float(gross_profit) / float(revenue), abs_tol=0.0005):
                failures.append(f"total gross margin does not tie out in {period}")
        validate_source_subset(row, top_sources, f"margin period {period}", failures)
    gp_rows = data.get("segment_gross_profit")
    margin_rows = data.get("segment_margins")
    if not isinstance(gp_rows, list) or len(gp_rows) < 2 or not isinstance(margin_rows, list) or len(margin_rows) < 2:
        failures.append("margin mix instance needs at least two segment gross-profit and margin series")
        gp_rows, margin_rows = [], []
    segment_ids = [row.get("segment_id") for row in gp_rows if isinstance(row, dict)]
    if len(segment_ids) != len(gp_rows) or duplicate_values(segment_ids):
        failures.append("segment gross-profit IDs must be unique and complete")
    gp_maps: dict[str, dict[str, float]] = {}
    for row in gp_rows:
        if not isinstance(row, dict):
            continue
        segment_id = row.get("segment_id", "<unknown>")
        gp_maps[str(segment_id)] = validate_series_values(row.get("values"), period_ids, f"segment gross profit {segment_id}", top_sources, failures)
        validate_source_subset(row, top_sources, f"segment gross profit {segment_id}", failures)
    for period in period_ids:
        if period in totals and all(period in values for values in gp_maps.values()):
            if not isclose(sum(values[period] for values in gp_maps.values()), totals[period][1], abs_tol=0.05):
                failures.append(f"segment gross profit does not sum to total in {period}")
    margin_ids = [row.get("segment_id") for row in margin_rows if isinstance(row, dict)]
    if set(margin_ids) != set(segment_ids):
        failures.append("segment margin rows must match segment gross-profit rows")
    for row in margin_rows:
        if not isinstance(row, dict):
            continue
        segment_id = row.get("segment_id", "<unknown>")
        values = row.get("values")
        if not isinstance(values, list) or len(values) != len(period_ids):
            failures.append(f"segment margin {segment_id} must cover every period")
            continue
        for item in values:
            if not isinstance(item, dict) or item.get("period") not in period_ids:
                failures.append(f"segment margin {segment_id} references an unknown period")
                continue
            revenue, gross_profit, margin = item.get("revenue"), item.get("gross_profit"), item.get("margin")
            if not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in (revenue, gross_profit, margin)) or revenue == 0:
                failures.append(f"segment margin {segment_id} has invalid values")
            elif not isclose(float(margin), float(gross_profit) / float(revenue), abs_tol=0.0005):
                failures.append(f"segment margin {segment_id} does not tie out in {item.get('period')}")
            if segment_id in gp_maps and item.get("period") in gp_maps[segment_id] and isinstance(gross_profit, (int, float)) and not isclose(float(gross_profit), gp_maps[segment_id][item.get("period")], abs_tol=0.05):
                failures.append(f"segment margin {segment_id} gross profit differs from composition data")
            validate_source_subset(item, top_sources, f"segment margin {segment_id} period {item.get('period')}", failures)
    if not nonempty_list(data.get("margin_drivers")) or not nonempty_list(data.get("decision_implications")):
        failures.append("margin_drivers and decision_implications must be non-empty lists")


def validate_operating_leverage_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    periods = data.get("periods")
    if not isinstance(periods, list) or len(periods) < 3:
        failures.append("operating leverage instance needs at least three periods")
        periods = []
    period_ids = [row.get("period") for row in periods if isinstance(row, dict)]
    revenue: dict[str, float] = {}
    currencies = {row.get("currency") for row in periods if isinstance(row, dict)}
    units = {row.get("unit") for row in periods if isinstance(row, dict)}
    if len(period_ids) != len(periods) or duplicate_values(period_ids):
        failures.append("operating leverage periods must be unique and complete")
    if len(currencies) != 1 or None in currencies or len(units) != 1 or None in units:
        failures.append("operating leverage periods must use one currency and unit")
    for row in periods:
        if not isinstance(row, dict) or not isinstance(row.get("revenue"), (int, float)) or isinstance(row.get("revenue"), bool) or row.get("revenue", 0) <= 0:
            failures.append("every operating leverage period needs positive revenue")
            continue
        revenue[str(row.get("period"))] = float(row["revenue"])
        validate_source_subset(row, top_sources, f"period {row.get('period')}", failures)
    categories = data.get("expense_categories")
    if not isinstance(categories, list) or len(categories) < 3:
        failures.append("operating leverage instance needs at least three expense categories")
        categories = []
    category_ids = [row.get("category_id") for row in categories if isinstance(row, dict)]
    if len(category_ids) != len(categories) or duplicate_values(category_ids):
        failures.append("expense category IDs must be unique and complete")
    for row in categories:
        if not isinstance(row, dict):
            continue
        category_id = row.get("category_id", "<unknown>")
        values = row.get("values")
        if not isinstance(values, list) or len(values) != len(period_ids):
            failures.append(f"expense category {category_id} must cover every period")
            continue
        for item in values:
            if not isinstance(item, dict) or item.get("period") not in revenue:
                failures.append(f"expense category {category_id} references an unknown period")
                continue
            expense, ratio = item.get("expense"), item.get("ratio")
            if not isinstance(expense, (int, float)) or not isinstance(ratio, (int, float)) or isinstance(expense, bool) or isinstance(ratio, bool):
                failures.append(f"expense category {category_id} values must be numeric")
            elif not isclose(float(ratio), float(expense) / revenue[item["period"]], abs_tol=0.0005):
                failures.append(f"expense category {category_id} ratio does not tie out in {item['period']}")
            validate_source_subset(item, top_sources, f"expense {category_id} period {item.get('period')}", failures)
        validate_source_subset(row, top_sources, f"expense category {category_id}", failures)
    if not isinstance(data.get("normalization_items"), list):
        failures.append("data.normalization_items must be a list")
    if not nonempty_list(data.get("operating_leverage_summary")):
        failures.append("data.operating_leverage_summary must be a non-empty list")


def validate_liquidity_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    periods = data.get("periods")
    if not isinstance(periods, list) or len(periods) < 3:
        failures.append("liquidity instance needs at least three periods")
        periods = []
    period_ids = [row.get("period") for row in periods if isinstance(row, dict)]
    if len(period_ids) != len(periods) or duplicate_values(period_ids):
        failures.append("liquidity periods must be unique and complete")
    period_map = {row.get("period"): row for row in periods if isinstance(row, dict)}
    currencies = {row.get("currency") for row in periods if isinstance(row, dict)}
    units = {row.get("unit") for row in periods if isinstance(row, dict)}
    if len(currencies) != 1 or None in currencies or len(units) != 1 or None in units:
        failures.append("liquidity periods must use one currency and unit")
    for row in periods:
        if not isinstance(row, dict):
            continue
        for field in ("total_assets", "total_liabilities", "current_assets", "current_liabilities", "liquid_assets", "operating_cash_flow"):
            if not isinstance(row.get(field), (int, float)) or isinstance(row.get(field), bool):
                failures.append(f"liquidity period {row.get('period')} needs numeric {field}")
        validate_source_subset(row, top_sources, f"liquidity period {row.get('period')}", failures)
    definitions = data.get("ratio_definitions")
    if not isinstance(definitions, list) or len(definitions) < 2:
        failures.append("liquidity instance needs at least two ratio definitions")
        definitions = []
    ratio_ids = [row.get("ratio_id") for row in definitions if isinstance(row, dict)]
    if duplicate_values(ratio_ids):
        failures.append("ratio definition IDs must be unique")
    for definition in definitions:
        if not isinstance(definition, dict):
            continue
        ratio_id, numerator_field, denominator_field = definition.get("ratio_id"), definition.get("numerator_field"), definition.get("denominator_field")
        displayed = definition.get("values")
        if not isinstance(displayed, list) or len(displayed) != len(period_ids):
            failures.append(f"ratio {ratio_id} must cover every period")
            continue
        for item in displayed:
            period = item.get("period") if isinstance(item, dict) else None
            value = item.get("value") if isinstance(item, dict) else None
            row = period_map.get(period)
            if row is None or not isinstance(row.get(numerator_field), (int, float)) or not isinstance(row.get(denominator_field), (int, float)) or row.get(denominator_field) == 0:
                failures.append(f"ratio {ratio_id} has invalid fields or period")
                continue
            expected = float(row[numerator_field]) / float(row[denominator_field])
            if not isinstance(value, (int, float)) or not isclose(float(value), expected, abs_tol=0.0005):
                failures.append(f"ratio {ratio_id} does not tie out in {period}")
        validate_source_subset(definition, top_sources, f"ratio definition {ratio_id}", failures)
    drivers = data.get("working_capital_drivers")
    if not nonempty_list(drivers):
        failures.append("data.working_capital_drivers must be a non-empty list")
        drivers = []
    for row in drivers:
        if not isinstance(row, dict) or row.get("period") not in period_ids:
            failures.append("working-capital driver references an unknown period")
            continue
        validate_source_subset(row, top_sources, f"working-capital driver {row.get('driver_id')}", failures)
    thresholds = data.get("thresholds")
    if not nonempty_list(thresholds):
        failures.append("data.thresholds must be a non-empty list")
        thresholds = []
    for row in thresholds:
        if not isinstance(row, dict) or not isinstance(row.get("value"), (int, float)):
            failures.append("every threshold needs a numeric value")
            continue
        validate_source_subset(row, top_sources, f"threshold {row.get('threshold_id')}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_ownership_tree_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    entities = data.get("entities")
    if not isinstance(entities, list) or len(entities) < 4:
        failures.append("ownership tree needs at least four entities")
        entities = []
    entity_ids = [row.get("entity_id") for row in entities if isinstance(row, dict)]
    if len(entity_ids) != len(entities) or any(not isinstance(value, str) or not value for value in entity_ids) or duplicate_values(entity_ids):
        failures.append("ownership entity IDs must be unique and complete")
    jurisdiction_ids = {row.get("jurisdiction_id") for row in data.get("jurisdictions", []) if isinstance(row, dict)}
    for row in entities:
        if not isinstance(row, dict):
            continue
        for field in ("label", "entity_type", "legal_status"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"entity {row.get('entity_id')} needs {field}")
        if row.get("jurisdiction_id") not in jurisdiction_ids:
            failures.append(f"entity {row.get('entity_id')} references unknown jurisdiction")
        validate_source_subset(row, top_sources, f"entity {row.get('entity_id')}", failures)
    edges = data.get("ownership_edges")
    if not nonempty_list(edges):
        failures.append("data.ownership_edges must be a non-empty list")
        edges = []
    incoming: dict[str, float] = defaultdict(float)
    adjacency: dict[str, list[str]] = defaultdict(list)
    complete_targets: set[str] = set()
    for row in edges:
        if not isinstance(row, dict):
            failures.append("every ownership edge must be an object")
            continue
        owner, target, percent = row.get("owner_id"), row.get("target_id"), row.get("percent")
        if owner not in entity_ids or target not in entity_ids:
            failures.append("ownership edge references an unknown entity")
        if owner == target:
            failures.append("ownership edge may not self-reference")
        if not isinstance(percent, (int, float)) or isinstance(percent, bool) or not 0 < percent <= 100:
            failures.append("ownership percentage must be within (0,100]")
        elif isinstance(target, str):
            incoming[target] += float(percent)
        if row.get("target_ownership_complete") is True and isinstance(target, str):
            complete_targets.add(target)
        if isinstance(owner, str) and isinstance(target, str):
            adjacency[owner].append(target)
        validate_source_subset(row, top_sources, f"ownership edge {owner}->{target}", failures)
    for target in complete_targets:
        if not isclose(incoming[target], 100.0, abs_tol=0.05):
            failures.append(f"complete ownership for {target} sums to {incoming[target]:.2f}%, not 100%")
    visiting: set[str] = set()
    visited: set[str] = set()
    def visit(node: str) -> bool:
        if node in visiting:
            return True
        if node in visited:
            return False
        visiting.add(node)
        if any(visit(child) for child in adjacency.get(node, [])):
            return True
        visiting.remove(node)
        visited.add(node)
        return False
    if any(visit(node) for node in entity_ids if node not in visited):
        failures.append("ownership graph contains a cycle")
    control = data.get("control_summary")
    if not isinstance(control, dict) or control.get("ultimate_controller_id") not in entity_ids or not nonempty_list(control.get("perimeter_entity_ids")) or not set(control.get("perimeter_entity_ids", [])).issubset(set(entity_ids)):
        failures.append("control_summary must identify a valid controller and transaction perimeter")
    elif isinstance(control, dict):
        validate_source_subset(control, top_sources, "control_summary", failures)
    if not isinstance(data.get("open_questions"), list):
        failures.append("data.open_questions must be a list")


def validate_valuation_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("valuation_context")
    if not isinstance(context, dict):
        failures.append("data.valuation_context must be an object")
        return
    for field in ("subject", "currency", "unit", "valuation_date"):
        if not isinstance(context.get(field), str) or not context.get(field, "").strip():
            failures.append(f"valuation_context.{field} is required")
    if context.get("valuation_date") and not valid_iso_date(context.get("valuation_date")):
        failures.append("valuation_context.valuation_date must be YYYY-MM-DD")
    axis_min, axis_max = context.get("axis_min"), context.get("axis_max")
    current_price = context.get("current_price")
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in (axis_min, axis_max, current_price)):
        failures.append("valuation_context axis_min, axis_max, and current_price must be numeric")
        return
    if not 0 <= float(axis_min) < float(axis_max) or float(current_price) <= 0:
        failures.append("valuation_context needs positive current price and ordered axis bounds")
    validate_source_subset(context, top_sources, "valuation_context", failures)

    methods = data.get("valuation_methods")
    if not isinstance(methods, list) or not 3 <= len(methods) <= 6:
        failures.append("valuation instance needs three to six methods")
        methods = []
    method_ids = [row.get("method_id") for row in methods if isinstance(row, dict)]
    if len(method_ids) != len(methods) or any(not isinstance(value, str) or not value for value in method_ids) or duplicate_values(method_ids):
        failures.append("valuation method IDs must be unique and complete")
    for row in methods:
        if not isinstance(row, dict):
            failures.append("every valuation method must be an object")
            continue
        method_id = row.get("method_id", "<unknown>")
        for field in ("label", "basis", "period"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"valuation method {method_id} needs {field}")
        low, central, high = row.get("low"), row.get("central"), row.get("high")
        if not all(isinstance(value, (int, float)) and not isinstance(value, bool) for value in (low, central, high)):
            failures.append(f"valuation method {method_id} low, central, and high must be numeric")
        elif not float(axis_min) <= float(low) <= float(central) <= float(high) <= float(axis_max):
            failures.append(f"valuation method {method_id} range order or axis coverage is invalid")
        if row.get("currency") != context.get("currency") or row.get("unit") != context.get("unit"):
            failures.append(f"valuation method {method_id} does not use the common currency and unit")
        validate_source_subset(row, top_sources, f"valuation method {method_id}", failures)

    anchors = data.get("price_anchors")
    if not isinstance(anchors, list) or not 1 <= len(anchors) <= 3:
        failures.append("valuation instance needs one to three price anchors")
        anchors = []
    anchor_ids = [row.get("anchor_id") for row in anchors if isinstance(row, dict)]
    if len(anchor_ids) != len(anchors) or duplicate_values(anchor_ids):
        failures.append("price anchor IDs must be unique and complete")
    for row in anchors:
        if not isinstance(row, dict):
            failures.append("every price anchor must be an object")
            continue
        anchor_id = row.get("anchor_id", "<unknown>")
        value = row.get("value")
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not float(axis_min) <= float(value) <= float(axis_max):
            failures.append(f"price anchor {anchor_id} value must be numeric and within the common axis")
        if row.get("currency") != context.get("currency") or row.get("unit") != context.get("unit"):
            failures.append(f"price anchor {anchor_id} does not use the common currency and unit")
        premium = row.get("premium_to_current")
        if premium is not None:
            expected = float(value) / float(current_price) - 1 if isinstance(value, (int, float)) else None
            if not isinstance(premium, (int, float)) or isinstance(premium, bool) or expected is None or not isclose(float(premium), expected, abs_tol=0.0005):
                failures.append(f"price anchor {anchor_id} premium_to_current does not tie out")
        validate_source_subset(row, top_sources, f"price anchor {anchor_id}", failures)

    normalization = data.get("normalization")
    if not nonempty_list(normalization):
        failures.append("data.normalization must be a non-empty list")
        normalization = []
    for row in normalization:
        if not isinstance(row, dict):
            failures.append("every normalization item must be an object")
            continue
        item_id = row.get("item_id", "<unknown>")
        for field in ("original_basis", "normalized_basis", "treatment"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"normalization item {item_id} needs {field}")
        validate_source_subset(row, top_sources, f"normalization item {item_id}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_timeline_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("execution_context")
    if not isinstance(context, dict):
        failures.append("data.execution_context must be an object")
        return
    for field in ("transaction", "as_of_date", "start_date", "target_end_date", "time_basis"):
        if not isinstance(context.get(field), str) or not context.get(field, "").strip():
            failures.append(f"execution_context.{field} is required")
    for field in ("as_of_date", "start_date", "target_end_date"):
        if context.get(field) and not valid_iso_date(context.get(field)):
            failures.append(f"execution_context.{field} must be YYYY-MM-DD")
    if failures:
        return
    as_of = date.fromisoformat(context["as_of_date"])
    start = date.fromisoformat(context["start_date"])
    target_end = date.fromisoformat(context["target_end_date"])
    if not start <= as_of <= target_end:
        failures.append("execution_context requires start_date <= as_of_date <= target_end_date")
    validate_source_subset(context, top_sources, "execution_context", failures)

    owners = data.get("owners")
    if not isinstance(owners, list) or not 2 <= len(owners) <= 6:
        failures.append("timeline instance needs two to six owners")
        owners = []
    owner_ids = [row.get("owner_id") for row in owners if isinstance(row, dict)]
    if len(owner_ids) != len(owners) or any(not isinstance(value, str) or not value for value in owner_ids) or duplicate_values(owner_ids):
        failures.append("timeline owner IDs must be unique and complete")
    for row in owners:
        if not isinstance(row, dict):
            failures.append("every owner must be an object")
            continue
        if not isinstance(row.get("label"), str) or not row.get("label", "").strip():
            failures.append(f"owner {row.get('owner_id')} needs label")
        validate_source_subset(row, top_sources, f"owner {row.get('owner_id')}", failures)

    deliverables = data.get("deliverables")
    if not isinstance(deliverables, list) or not 4 <= len(deliverables) <= 10:
        failures.append("timeline instance needs four to ten deliverables")
        deliverables = []
    deliverable_ids = [row.get("deliverable_id") for row in deliverables if isinstance(row, dict)]
    if len(deliverable_ids) != len(deliverables) or any(not isinstance(value, str) or not value for value in deliverable_ids) or duplicate_values(deliverable_ids):
        failures.append("timeline deliverable IDs must be unique and complete")
    for row in deliverables:
        if not isinstance(row, dict):
            failures.append("every deliverable must be an object")
            continue
        deliverable_id = row.get("deliverable_id", "<unknown>")
        if row.get("owner_id") not in owner_ids:
            failures.append(f"deliverable {deliverable_id} references an unknown owner")
        for field in ("label", "acceptance_criterion"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"deliverable {deliverable_id} needs {field}")
        validate_source_subset(row, top_sources, f"deliverable {deliverable_id}", failures)

    phases = data.get("phases")
    if not isinstance(phases, list) or not 3 <= len(phases) <= 5:
        failures.append("timeline instance needs three to five phases")
        phases = []
    phase_ids = [row.get("phase_id") for row in phases if isinstance(row, dict)]
    if len(phase_ids) != len(phases) or any(not isinstance(value, str) or not value for value in phase_ids) or duplicate_values(phase_ids):
        failures.append("timeline phase IDs must be unique and complete")
    previous_phase_end: date | None = None
    for expected_order, row in enumerate(phases, 1):
        if not isinstance(row, dict):
            failures.append("every phase must be an object")
            continue
        phase_id = row.get("phase_id", "<unknown>")
        if row.get("order") != expected_order:
            failures.append(f"phase {phase_id} order must equal {expected_order}")
        if not valid_iso_date(row.get("start_date")) or not valid_iso_date(row.get("end_date")):
            failures.append(f"phase {phase_id} dates must be YYYY-MM-DD")
            continue
        phase_start, phase_end = date.fromisoformat(row["start_date"]), date.fromisoformat(row["end_date"])
        if not start <= phase_start <= phase_end <= target_end:
            failures.append(f"phase {phase_id} falls outside the execution window")
        if previous_phase_end is not None and phase_start <= previous_phase_end:
            failures.append(f"phase {phase_id} overlaps or reverses the prior phase")
        previous_phase_end = phase_end
        if not isinstance(row.get("label"), str) or not row.get("label", "").strip():
            failures.append(f"phase {phase_id} needs label")
        validate_source_subset(row, top_sources, f"phase {phase_id}", failures)

    milestones = data.get("milestones")
    if not isinstance(milestones, list) or not 4 <= len(milestones) <= 8:
        failures.append("timeline instance needs four to eight milestones")
        milestones = []
    milestone_ids = [row.get("milestone_id") for row in milestones if isinstance(row, dict)]
    if len(milestone_ids) != len(milestones) or any(not isinstance(value, str) or not value for value in milestone_ids) or duplicate_values(milestone_ids):
        failures.append("timeline milestone IDs must be unique and complete")
    milestone_order = {milestone_id: index for index, milestone_id in enumerate(milestone_ids)}
    allowed_statuses = {"completed", "current", "pending", "delayed", "blocked"}
    for expected_order, row in enumerate(milestones, 1):
        if not isinstance(row, dict):
            failures.append("every milestone must be an object")
            continue
        milestone_id = row.get("milestone_id", "<unknown>")
        if row.get("order") != expected_order:
            failures.append(f"milestone {milestone_id} order must equal {expected_order}")
        if row.get("phase_id") not in phase_ids:
            failures.append(f"milestone {milestone_id} references an unknown phase")
        if row.get("owner_id") not in owner_ids:
            failures.append(f"milestone {milestone_id} references an unknown owner")
        row_deliverables = row.get("deliverable_ids")
        if not nonempty_list(row_deliverables) or not set(row_deliverables).issubset(set(deliverable_ids)):
            failures.append(f"milestone {milestone_id} needs valid deliverable_ids")
        dependencies = row.get("dependency_ids")
        if not isinstance(dependencies, list):
            failures.append(f"milestone {milestone_id} dependency_ids must be a list")
        else:
            for dependency in dependencies:
                if dependency not in milestone_order or milestone_order[dependency] >= milestone_order.get(milestone_id, -1):
                    failures.append(f"milestone {milestone_id} dependency must reference an earlier milestone")
        if not valid_iso_date(row.get("start_date")) or not valid_iso_date(row.get("end_date")):
            failures.append(f"milestone {milestone_id} dates must be YYYY-MM-DD")
        else:
            row_start, row_end = date.fromisoformat(row["start_date"]), date.fromisoformat(row["end_date"])
            if not start <= row_start <= row_end <= target_end:
                failures.append(f"milestone {milestone_id} falls outside the execution window")
            status = row.get("status")
            if status == "completed" and row_end > as_of:
                failures.append(f"milestone {milestone_id} is completed after the as-of date")
            elif status == "current" and not row_start <= as_of <= row_end:
                failures.append(f"milestone {milestone_id} current status conflicts with the as-of date")
            elif status == "pending" and row_start <= as_of:
                failures.append(f"milestone {milestone_id} pending status conflicts with the as-of date")
        if row.get("status") not in allowed_statuses:
            failures.append(f"milestone {milestone_id} has invalid status")
        if not isinstance(row.get("label"), str) or not row.get("label", "").strip():
            failures.append(f"milestone {milestone_id} needs label")
        validate_source_subset(row, top_sources, f"milestone {milestone_id}", failures)

    gates = data.get("decision_gates")
    if not isinstance(gates, list) or not 2 <= len(gates) <= 4:
        failures.append("timeline instance needs two to four decision gates")
        gates = []
    gate_ids = [row.get("gate_id") for row in gates if isinstance(row, dict)]
    if len(gate_ids) != len(gates) or any(not isinstance(value, str) or not value for value in gate_ids) or duplicate_values(gate_ids):
        failures.append("timeline gate IDs must be unique and complete")
    allowed_operators = {">=", ">", "<=", "<", "=", "evidence-present", "all-conditions-met"}
    for row in gates:
        if not isinstance(row, dict):
            failures.append("every decision gate must be an object")
            continue
        gate_id = row.get("gate_id", "<unknown>")
        if row.get("after_milestone_id") not in milestone_ids:
            failures.append(f"decision gate {gate_id} references an unknown milestone")
        if row.get("gate_type") not in {"go", "pause", "conditional"}:
            failures.append(f"decision gate {gate_id} has invalid gate_type")
        if row.get("owner_id") not in owner_ids:
            failures.append(f"decision gate {gate_id} references an unknown owner")
        for field in ("label", "consequence"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"decision gate {gate_id} needs {field}")
        criteria = row.get("criteria")
        if not nonempty_list(criteria):
            failures.append(f"decision gate {gate_id} needs criteria")
        else:
            for criterion in criteria:
                if not isinstance(criterion, dict) or not isinstance(criterion.get("metric"), str) or not criterion.get("metric", "").strip():
                    failures.append(f"decision gate {gate_id} has invalid criterion metric")
                    continue
                if criterion.get("operator") not in allowed_operators:
                    failures.append(f"decision gate {gate_id} criterion has invalid operator")
                if criterion.get("threshold") in (None, ""):
                    failures.append(f"decision gate {gate_id} criterion needs threshold")
                if not isinstance(criterion.get("unit"), str) or not criterion.get("unit", "").strip():
                    failures.append(f"decision gate {gate_id} criterion needs unit")
        validate_source_subset(row, top_sources, f"decision gate {gate_id}", failures)
        milestone = next((item for item in milestones if isinstance(item, dict) and item.get("milestone_id") == row.get("after_milestone_id")), None)
        if milestone is not None and milestone.get("gate_id") != gate_id:
            failures.append(f"decision gate {gate_id} is not linked back from its milestone")
    for row in milestones:
        if isinstance(row, dict) and row.get("gate_id") not in (None, "") and row.get("gate_id") not in gate_ids:
            failures.append(f"milestone {row.get('milestone_id')} references an unknown decision gate")

    critical_path = data.get("critical_path")
    if not isinstance(critical_path, list) or len(critical_path) < 3 or not set(critical_path).issubset(set(milestone_ids)) or duplicate_values(critical_path):
        failures.append("critical_path must contain at least three unique valid milestone IDs")
    else:
        for previous, current in zip(critical_path, critical_path[1:]):
            current_row = next((row for row in milestones if isinstance(row, dict) and row.get("milestone_id") == current), {})
            if previous not in current_row.get("dependency_ids", []):
                failures.append(f"critical path is discontinuous between {previous} and {current}")
        if critical_path[-1] != milestone_ids[-1]:
            failures.append("critical_path must end at the final target milestone")
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_sources_uses_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("transaction_context")
    if not isinstance(context, dict):
        failures.append("data.transaction_context must be an object")
        return
    for field in ("transaction", "as_of_date", "currency", "unit"):
        if not isinstance(context.get(field), str) or not context.get(field, "").strip():
            failures.append(f"transaction_context.{field} is required")
    if context.get("as_of_date") and not valid_iso_date(context.get("as_of_date")):
        failures.append("transaction_context.as_of_date must be YYYY-MM-DD")
    total_funding = context.get("total_funding")
    tolerance = context.get("balance_tolerance", 0.01)
    if not isinstance(total_funding, (int, float)) or isinstance(total_funding, bool) or total_funding <= 0:
        failures.append("transaction_context.total_funding must be positive numeric")
        return
    if not isinstance(tolerance, (int, float)) or isinstance(tolerance, bool) or tolerance < 0:
        failures.append("transaction_context.balance_tolerance must be non-negative numeric")
        tolerance = 0.01
    validate_source_subset(context, top_sources, "transaction_context", failures)

    sources = data.get("sources")
    uses = data.get("uses")
    if not isinstance(sources, list) or len(sources) < 2:
        failures.append("sources and uses instance needs at least two sources")
        sources = []
    if not isinstance(uses, list) or len(uses) < 3:
        failures.append("sources and uses instance needs at least three uses")
        uses = []
    source_ids = [row.get("source_id") for row in sources if isinstance(row, dict)]
    use_ids = [row.get("use_id") for row in uses if isinstance(row, dict)]
    if len(source_ids) != len(sources) or any(not isinstance(value, str) or not value for value in source_ids) or duplicate_values(source_ids):
        failures.append("funding source IDs must be unique and complete")
    if len(use_ids) != len(uses) or any(not isinstance(value, str) or not value for value in use_ids) or duplicate_values(use_ids):
        failures.append("use IDs must be unique and complete")
    for row in sources:
        if not isinstance(row, dict):
            failures.append("every funding source must be an object")
            continue
        source_id = row.get("source_id", "<unknown>")
        for field in ("label", "provider", "instrument", "cost", "condition"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"funding source {source_id} needs {field}")
        if not isinstance(row.get("amount"), (int, float)) or isinstance(row.get("amount"), bool) or row.get("amount", 0) <= 0:
            failures.append(f"funding source {source_id} amount must be positive numeric")
        validate_source_subset(row, top_sources, f"funding source {source_id}", failures)
    for row in uses:
        if not isinstance(row, dict):
            failures.append("every use must be an object")
            continue
        use_id = row.get("use_id", "<unknown>")
        for field in ("label", "beneficiary"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"use {use_id} needs {field}")
        if not isinstance(row.get("amount"), (int, float)) or isinstance(row.get("amount"), bool) or row.get("amount", 0) <= 0:
            failures.append(f"use {use_id} amount must be positive numeric")
        validate_source_subset(row, top_sources, f"use {use_id}", failures)
    source_total = sum(float(row.get("amount", 0)) for row in sources if isinstance(row, dict) and isinstance(row.get("amount"), (int, float)))
    use_total = sum(float(row.get("amount", 0)) for row in uses if isinstance(row, dict) and isinstance(row.get("amount"), (int, float)))
    if not isclose(source_total, use_total, abs_tol=float(tolerance)):
        failures.append(f"sources total {source_total:.2f} does not tie to uses total {use_total:.2f}")
    if not isclose(source_total, float(total_funding), abs_tol=float(tolerance)):
        failures.append("sources total does not tie to transaction_context.total_funding")

    ownership_sets: dict[str, list[dict[str, Any]]] = {}
    for field in ("ownership_before", "ownership_after"):
        rows = data.get(field)
        if not nonempty_list(rows):
            failures.append(f"data.{field} must be a non-empty list")
            rows = []
        ownership_sets[field] = rows
        holder_ids = [row.get("holder_id") for row in rows if isinstance(row, dict)]
        if len(holder_ids) != len(rows) or any(not isinstance(value, str) or not value for value in holder_ids) or duplicate_values(holder_ids):
            failures.append(f"{field} holder IDs must be unique and complete")
        total = 0.0
        for row in rows:
            if not isinstance(row, dict):
                failures.append(f"every {field} row must be an object")
                continue
            percent = row.get("percent")
            if not isinstance(percent, (int, float)) or isinstance(percent, bool) or percent < 0 or percent > 100:
                failures.append(f"{field} holder {row.get('holder_id')} percent must be in [0,100]")
            else:
                total += float(percent)
            validate_source_subset(row, top_sources, f"{field} holder {row.get('holder_id')}", failures)
        if not isclose(total, 100.0, abs_tol=0.05):
            failures.append(f"{field} ownership sums to {total:.2f}%, not 100%")

    before = {row.get("holder_id"): row.get("percent") for row in ownership_sets["ownership_before"] if isinstance(row, dict)}
    after = {row.get("holder_id"): row.get("percent") for row in ownership_sets["ownership_after"] if isinstance(row, dict)}
    adjustments = data.get("bridge_adjustments")
    if not nonempty_list(adjustments):
        failures.append("data.bridge_adjustments must be a non-empty list")
        adjustments = []
    covered: set[str] = set()
    for row in adjustments:
        if not isinstance(row, dict):
            failures.append("every bridge adjustment must be an object")
            continue
        holder_id = row.get("holder_id", "<unknown>")
        if holder_id in before and holder_id in after:
            expected = float(before[holder_id]) - float(after[holder_id])
            if not isinstance(row.get("dilution_points"), (int, float)) or not isclose(float(row.get("dilution_points", 0)), expected, abs_tol=0.05):
                failures.append(f"bridge adjustment {holder_id} dilution_points does not tie out")
            covered.add(holder_id)
        for field in ("before_percent", "after_percent", "dilution_points"):
            if not isinstance(row.get(field), (int, float)) or isinstance(row.get(field), bool):
                failures.append(f"bridge adjustment {holder_id} needs numeric {field}")
        if not isinstance(row.get("mechanism"), str) or not row.get("mechanism", "").strip():
            failures.append(f"bridge adjustment {holder_id} needs mechanism")
        validate_source_subset(row, top_sources, f"bridge adjustment {holder_id}", failures)
    missing_continuing = sorted((set(before) & set(after)) - covered)
    if missing_continuing:
        failures.append(f"bridge adjustments do not cover continuing holders: {missing_continuing}")
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_risk_heatmap_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("risk_context")
    if not isinstance(context, dict):
        failures.append("data.risk_context must be an object")
        return
    for field in ("assessment_date", "perimeter", "currency", "unit", "exposure_period", "scoring_rule"):
        if context.get(field) in (None, ""):
            failures.append(f"risk_context.{field} is required")
    if context.get("assessment_date") and not valid_iso_date(context.get("assessment_date")):
        failures.append("risk_context.assessment_date must be YYYY-MM-DD")
    validate_source_subset(context, top_sources, "risk_context", failures)
    scale = data.get("heatmap_scale")
    if not isinstance(scale, dict) or not isinstance(scale.get("minimum"), int) or not isinstance(scale.get("maximum"), int) or scale.get("minimum") >= scale.get("maximum"):
        failures.append("heatmap_scale needs integer minimum < maximum")
        return
    minimum, maximum = scale["minimum"], scale["maximum"]
    risks = data.get("risks")
    if not isinstance(risks, list) or not 6 <= len(risks) <= 12:
        failures.append("risk heatmap instance needs six to twelve risks")
        risks = []
    risk_ids = [row.get("risk_id") for row in risks if isinstance(row, dict)]
    if len(risk_ids) != len(risks) or any(not isinstance(value, str) or not value for value in risk_ids) or duplicate_values(risk_ids):
        failures.append("risk IDs must be unique and complete")
    mitigations = data.get("mitigations")
    if not isinstance(mitigations, list) or len(mitigations) < len(risks):
        failures.append("every risk needs a mitigation")
        mitigations = []
    mitigation_ids = [row.get("mitigation_id") for row in mitigations if isinstance(row, dict)]
    if len(mitigation_ids) != len(mitigations) or any(not isinstance(value, str) or not value for value in mitigation_ids) or duplicate_values(mitigation_ids):
        failures.append("mitigation IDs must be unique and complete")
    mitigation_map = {row.get("mitigation_id"): row for row in mitigations if isinstance(row, dict)}
    for row in risks:
        if not isinstance(row, dict):
            failures.append("every risk must be an object")
            continue
        risk_id = row.get("risk_id", "<unknown>")
        for field in ("label", "controllability", "owner", "evidence"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"risk {risk_id} needs {field}")
        for prefix, severity_field in (("", "inherent_severity"), ("residual_", "residual_severity")):
            probability, impact, severity = row.get(f"{prefix}probability"), row.get(f"{prefix}impact"), row.get(severity_field)
            if not isinstance(probability, int) or isinstance(probability, bool) or not minimum <= probability <= maximum:
                failures.append(f"risk {risk_id} {prefix}probability is outside the scale")
            if not isinstance(impact, int) or isinstance(impact, bool) or not minimum <= impact <= maximum:
                failures.append(f"risk {risk_id} {prefix}impact is outside the scale")
            if not isinstance(severity, (int, float)) or isinstance(severity, bool) or not isinstance(probability, int) or not isinstance(impact, int) or not isclose(float(severity), float(probability * impact), abs_tol=0.01):
                failures.append(f"risk {risk_id} {prefix}severity does not tie out")
        if not isinstance(row.get("exposure"), (int, float)) or isinstance(row.get("exposure"), bool) or row.get("exposure", -1) < 0:
            failures.append(f"risk {risk_id} exposure must be non-negative numeric")
        mitigation = mitigation_map.get(row.get("mitigation_id"))
        if not mitigation:
            failures.append(f"risk {risk_id} references an unknown mitigation")
        elif mitigation.get("expected_residual_severity") != row.get("residual_severity"):
            failures.append(f"risk {risk_id} residual severity conflicts with its mitigation")
        validate_source_subset(row, top_sources, f"risk {risk_id}", failures)
    for row in mitigations:
        if not isinstance(row, dict):
            failures.append("every mitigation must be an object")
            continue
        mitigation_id = row.get("mitigation_id", "<unknown>")
        for field in ("action", "owner"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"mitigation {mitigation_id} needs {field}")
        if not valid_iso_date(row.get("deadline")):
            failures.append(f"mitigation {mitigation_id} deadline must be YYYY-MM-DD")
        validate_source_subset(row, top_sources, f"mitigation {mitigation_id}", failures)
    conditions = data.get("decision_conditions")
    if not isinstance(conditions, list) or len(conditions) < 2:
        failures.append("risk heatmap instance needs at least two decision conditions")
        conditions = []
    for row in conditions:
        if not isinstance(row, dict):
            failures.append("every decision condition must be an object")
            continue
        condition_id = row.get("condition_id", "<unknown>")
        if row.get("gate_type") not in {"approve", "pause", "conditional", "escalate"}:
            failures.append(f"decision condition {condition_id} has invalid gate_type")
        for field in ("metric", "operator", "unit", "owner", "consequence"):
            if row.get(field) in (None, ""):
                failures.append(f"decision condition {condition_id} needs {field}")
        if row.get("threshold") in (None, ""):
            failures.append(f"decision condition {condition_id} needs threshold")
        validate_source_subset(row, top_sources, f"decision condition {condition_id}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_three_flows_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("model_context")
    if not isinstance(context, dict):
        failures.append("data.model_context must be an object")
        return
    for field in ("period", "geography", "currency", "unit", "recognition_basis", "perimeter"):
        if context.get(field) in (None, ""):
            failures.append(f"model_context.{field} is required")
    validate_source_subset(context, top_sources, "model_context", failures)
    nodes = data.get("nodes")
    if not isinstance(nodes, list) or not 4 <= len(nodes) <= 7:
        failures.append("parallel flows instance needs four to seven nodes")
        nodes = []
    node_ids = [row.get("node_id") for row in nodes if isinstance(row, dict)]
    if len(node_ids) != len(nodes) or any(not isinstance(value, str) or not value for value in node_ids) or duplicate_values(node_ids):
        failures.append("flow node IDs must be unique and complete")
    for row in nodes:
        if not isinstance(row, dict):
            failures.append("every flow node must be an object")
            continue
        for field in ("label", "role", "jurisdiction"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"node {row.get('node_id')} needs {field}")
        validate_source_subset(row, top_sources, f"node {row.get('node_id')}", failures)
    all_flow_ids: set[str] = set()
    for field in ("contract_flows", "cash_flows", "goods_flows"):
        rows = data.get(field)
        if not nonempty_list(rows):
            failures.append(f"data.{field} must be a non-empty list")
            rows = []
        for row in rows:
            if not isinstance(row, dict):
                failures.append(f"every {field} row must be an object")
                continue
            flow_id = row.get("flow_id", "<unknown>")
            if not isinstance(flow_id, str) or not flow_id or flow_id in all_flow_ids:
                failures.append(f"flow ID {flow_id} must be unique across all lanes")
            all_flow_ids.add(flow_id)
            if row.get("from") not in node_ids or row.get("to") not in node_ids or row.get("from") == row.get("to"):
                failures.append(f"flow {flow_id} references invalid or identical nodes")
            if not isinstance(row.get("timing_days"), (int, float)) or isinstance(row.get("timing_days"), bool) or row.get("timing_days", -1) < 0:
                failures.append(f"flow {flow_id} timing_days must be non-negative numeric")
            validate_source_subset(row, top_sources, f"flow {flow_id}", failures)
    economics = data.get("economics")
    if not nonempty_list(economics):
        failures.append("data.economics must be a non-empty list")
        economics = []
    valid_attach = set(node_ids) | all_flow_ids
    for row in economics:
        if not isinstance(row, dict):
            failures.append("every economics row must be an object")
            continue
        metric_id = row.get("metric_id", "<unknown>")
        if row.get("attach_to") not in valid_attach:
            failures.append(f"economics metric {metric_id} attaches to an unknown node or flow")
        for field in ("label", "unit", "period"):
            if row.get(field) in (None, ""):
                failures.append(f"economics metric {metric_id} needs {field}")
        if not isinstance(row.get("value"), (int, float)) or isinstance(row.get("value"), bool):
            failures.append(f"economics metric {metric_id} value must be numeric")
        validate_source_subset(row, top_sources, f"economics metric {metric_id}", failures)
    controls = data.get("control_points")
    if not nonempty_list(controls):
        failures.append("data.control_points must be a non-empty list")
        controls = []
    for row in controls:
        if not isinstance(row, dict):
            failures.append("every control point must be an object")
            continue
        control_id = row.get("control_id", "<unknown>")
        if row.get("attach_to") not in valid_attach:
            failures.append(f"control point {control_id} attaches to an unknown node or flow")
        for field in ("label", "test"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"control point {control_id} needs {field}")
        validate_source_subset(row, top_sources, f"control point {control_id}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_competition_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("competition_context")
    if not isinstance(context, dict):
        failures.append("data.competition_context must be an object")
        return
    for field in ("subject_id", "as_of_date", "peer_perimeter", "geography", "comparison_period"):
        if context.get(field) in (None, ""):
            failures.append(f"competition_context.{field} is required")
    if context.get("as_of_date") and not valid_iso_date(context.get("as_of_date")):
        failures.append("competition_context.as_of_date must be YYYY-MM-DD")
    validate_source_subset(context, top_sources, "competition_context", failures)
    axes = data.get("axes")
    if not isinstance(axes, dict) or not isinstance(axes.get("x"), dict) or not isinstance(axes.get("y"), dict) or not isinstance(axes.get("bubble"), dict):
        failures.append("data.axes must define x, y and bubble objects")
        return
    for axis_id in ("x", "y"):
        axis = axes[axis_id]
        for field in ("metric", "unit", "attractive_direction"):
            if axis.get(field) in (None, ""):
                failures.append(f"axis {axis_id} needs {field}")
        if not isinstance(axis.get("min"), (int, float)) or not isinstance(axis.get("max"), (int, float)) or axis.get("min") >= axis.get("max"):
            failures.append(f"axis {axis_id} needs numeric min < max")
    peers = data.get("peers")
    if not isinstance(peers, list) or not 5 <= len(peers) <= 10:
        failures.append("competition instance needs five to ten peers")
        peers = []
    peer_ids = [row.get("peer_id") for row in peers if isinstance(row, dict)]
    if len(peer_ids) != len(peers) or any(not isinstance(value, str) or not value for value in peer_ids) or duplicate_values(peer_ids):
        failures.append("peer IDs must be unique and complete")
    subjects = [row for row in peers if isinstance(row, dict) and row.get("is_subject") is True]
    if len(subjects) != 1 or (subjects and subjects[0].get("peer_id") != context.get("subject_id")):
        failures.append("exactly one peer must be the declared subject")
    for row in peers:
        if not isinstance(row, dict):
            failures.append("every peer must be an object")
            continue
        peer_id = row.get("peer_id", "<unknown>")
        if not isinstance(row.get("label"), str) or not row.get("label", "").strip():
            failures.append(f"peer {peer_id} needs label")
        for axis_id in ("x", "y"):
            value = row.get(axis_id)
            axis = axes[axis_id]
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not float(axis["min"]) <= float(value) <= float(axis["max"]):
                failures.append(f"peer {peer_id} {axis_id} coordinate is outside the declared range")
        if not isinstance(row.get("size"), (int, float)) or isinstance(row.get("size"), bool) or row.get("size", 0) <= 0:
            failures.append(f"peer {peer_id} bubble size must be positive numeric")
        validate_source_subset(row, top_sources, f"peer {peer_id}", failures)
    evidence = data.get("peer_evidence")
    if not isinstance(evidence, list) or len(evidence) != len(peers):
        failures.append("peer_evidence must contain exactly one row per peer")
        evidence = []
    evidence_map = {row.get("peer_id"): row for row in evidence if isinstance(row, dict)}
    if set(evidence_map) != set(peer_ids):
        failures.append("peer_evidence peer IDs do not match plotted peers")
    for row in peers:
        if not isinstance(row, dict):
            continue
        peer_id = row.get("peer_id")
        evidence_row = evidence_map.get(peer_id)
        if not evidence_row:
            continue
        for field in ("x", "y", "size"):
            if evidence_row.get(field) != row.get(field):
                failures.append(f"peer evidence {peer_id} {field} does not tie to the plot")
        if evidence_row.get("period") != context.get("comparison_period"):
            failures.append(f"peer evidence {peer_id} period is not comparable")
        if not isinstance(evidence_row.get("comparability"), str) or not evidence_row.get("comparability", "").strip():
            failures.append(f"peer evidence {peer_id} needs comparability")
        validate_source_subset(evidence_row, top_sources, f"peer evidence {peer_id}", failures)
    if not nonempty_list(data.get("quadrant_interpretations")):
        failures.append("data.quadrant_interpretations must be a non-empty list")
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_transition_instance(instance: dict[str, Any], failures: list[str], warnings: list[str]) -> None:
    data = instance.get("data")
    if not isinstance(data, dict):
        failures.append("data must be an object")
        return
    top_sources = set(instance.get("source_ids", []))
    context = data.get("transition_context")
    if not isinstance(context, dict):
        failures.append("data.transition_context must be an object")
        return
    for field in ("perimeter", "as_of_date", "target_date", "currency", "unit", "success_definition"):
        if context.get(field) in (None, ""):
            failures.append(f"transition_context.{field} is required")
    if not valid_iso_date(context.get("as_of_date")) or not valid_iso_date(context.get("target_date")):
        failures.append("transition_context dates must be YYYY-MM-DD")
    elif date.fromisoformat(context["target_date"]) <= date.fromisoformat(context["as_of_date"]):
        failures.append("transition_context.target_date must be after as_of_date")
    validate_source_subset(context, top_sources, "transition_context", failures)
    dimensions = data.get("dimensions")
    if not isinstance(dimensions, list) or not 4 <= len(dimensions) <= 8:
        failures.append("transition instance needs four to eight dimensions")
        dimensions = []
    dimension_ids = [row.get("dimension_id") for row in dimensions if isinstance(row, dict)]
    if len(dimension_ids) != len(dimensions) or any(not isinstance(value, str) or not value for value in dimension_ids) or duplicate_values(dimension_ids):
        failures.append("transition dimension IDs must be unique and complete")
    dimension_map: dict[str, dict[str, Any]] = {}
    for row in dimensions:
        if not isinstance(row, dict):
            failures.append("every transition dimension must be an object")
            continue
        dimension_id = row.get("dimension_id", "<unknown>")
        dimension_map[dimension_id] = row
        for field in ("label", "unit", "direction", "owner", "rationale"):
            if row.get(field) in (None, ""):
                failures.append(f"dimension {dimension_id} needs {field}")
        current, target, gap = row.get("current"), row.get("target"), row.get("gap")
        if any(not isinstance(value, (int, float)) or isinstance(value, bool) for value in (current, target, gap)):
            failures.append(f"dimension {dimension_id} needs numeric current, target and gap")
        elif not isclose(float(gap), float(target) - float(current), abs_tol=0.01):
            failures.append(f"dimension {dimension_id} gap does not tie out")
        elif row.get("direction") == "increase" and gap <= 0 or row.get("direction") == "decrease" and gap >= 0:
            failures.append(f"dimension {dimension_id} direction conflicts with gap")
        validate_source_subset(row, top_sources, f"dimension {dimension_id}", failures)
    initiatives = data.get("initiatives")
    if not nonempty_list(initiatives):
        failures.append("data.initiatives must be a non-empty list")
        initiatives = []
    initiative_ids = [row.get("initiative_id") for row in initiatives if isinstance(row, dict)]
    if len(initiative_ids) != len(initiatives) or any(not isinstance(value, str) or not value for value in initiative_ids) or duplicate_values(initiative_ids):
        failures.append("initiative IDs must be unique and complete")
    contributions: dict[str, float] = defaultdict(float)
    covered_dimensions: set[str] = set()
    for row in initiatives:
        if not isinstance(row, dict):
            failures.append("every initiative must be an object")
            continue
        initiative_id = row.get("initiative_id", "<unknown>")
        dims = row.get("dimension_ids")
        if not nonempty_list(dims) or not set(dims).issubset(set(dimension_ids)):
            failures.append(f"initiative {initiative_id} needs valid dimension_ids")
            dims = []
        covered_dimensions.update(dims)
        contribution_map = row.get("contributions")
        if not isinstance(contribution_map, dict) or set(contribution_map) != set(dims):
            failures.append(f"initiative {initiative_id} contributions must match dimension_ids")
        else:
            for dimension_id, value in contribution_map.items():
                if not isinstance(value, (int, float)) or isinstance(value, bool):
                    failures.append(f"initiative {initiative_id} contribution for {dimension_id} must be numeric")
                else:
                    contributions[dimension_id] += float(value)
        if not isinstance(row.get("cost"), (int, float)) or isinstance(row.get("cost"), bool) or row.get("cost", -1) < 0:
            failures.append(f"initiative {initiative_id} cost must be non-negative numeric")
        for field in ("label", "owner"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"initiative {initiative_id} needs {field}")
        validate_source_subset(row, top_sources, f"initiative {initiative_id}", failures)
    missing_dimensions = sorted(set(dimension_ids) - covered_dimensions)
    if missing_dimensions:
        failures.append(f"initiatives do not cover dimensions: {missing_dimensions}")
    for dimension_id, row in dimension_map.items():
        if dimension_id in covered_dimensions and not isclose(contributions.get(dimension_id, 0.0), float(row.get("gap", 0)), abs_tol=0.01):
            failures.append(f"initiative contributions for {dimension_id} do not reconcile to its gap")
    milestones = data.get("milestones")
    if not isinstance(milestones, list) or len(milestones) < 3:
        failures.append("transition instance needs at least three milestones")
        milestones = []
    milestone_ids = [row.get("milestone_id") for row in milestones if isinstance(row, dict)]
    if len(milestone_ids) != len(milestones) or any(not isinstance(value, str) or not value for value in milestone_ids) or duplicate_values(milestone_ids):
        failures.append("milestone IDs must be unique and complete")
    milestone_order: dict[str, int] = {}
    previous_date: date | None = None
    for expected_order, row in enumerate(milestones, 1):
        if not isinstance(row, dict):
            failures.append("every milestone must be an object")
            continue
        milestone_id = row.get("milestone_id", "<unknown>")
        milestone_order[milestone_id] = expected_order
        if row.get("order") != expected_order:
            failures.append(f"milestone {milestone_id} order must equal {expected_order}")
        if not valid_iso_date(row.get("date")):
            failures.append(f"milestone {milestone_id} date must be YYYY-MM-DD")
        else:
            current_date = date.fromisoformat(row["date"])
            if previous_date is not None and current_date <= previous_date:
                failures.append(f"milestone {milestone_id} must be later than the prior milestone")
            previous_date = current_date
        if not nonempty_list(row.get("initiative_ids")) or not set(row.get("initiative_ids", [])).issubset(set(initiative_ids)):
            failures.append(f"milestone {milestone_id} needs valid initiative_ids")
        for field in ("label", "owner", "deliverable", "acceptance_test"):
            if not isinstance(row.get(field), str) or not row.get(field, "").strip():
                failures.append(f"milestone {milestone_id} needs {field}")
        validate_source_subset(row, top_sources, f"milestone {milestone_id}", failures)
    dependencies = data.get("dependencies")
    if not nonempty_list(dependencies):
        failures.append("data.dependencies must be a non-empty list")
        dependencies = []
    for row in dependencies:
        if not isinstance(row, dict):
            failures.append("every dependency must be an object")
            continue
        dependency_id = row.get("dependency_id", "<unknown>")
        source, target = row.get("from"), row.get("to")
        if source not in milestone_order or target not in milestone_order or milestone_order.get(source, 999) >= milestone_order.get(target, -1):
            failures.append(f"dependency {dependency_id} must link an earlier milestone to a later milestone")
        if not isinstance(row.get("reason"), str) or not row.get("reason", "").strip():
            failures.append(f"dependency {dependency_id} needs reason")
        validate_source_subset(row, top_sources, f"dependency {dependency_id}", failures)
    gates = data.get("decision_gates")
    if not isinstance(gates, list) or len(gates) < 2:
        failures.append("transition instance needs at least two decision gates")
        gates = []
    for row in gates:
        if not isinstance(row, dict):
            failures.append("every decision gate must be an object")
            continue
        gate_id = row.get("gate_id", "<unknown>")
        if row.get("after_milestone_id") not in milestone_order:
            failures.append(f"decision gate {gate_id} references an unknown milestone")
        if row.get("gate_type") not in {"continue", "pause", "re-scope", "conditional"}:
            failures.append(f"decision gate {gate_id} has invalid gate_type")
        for field in ("metric", "operator", "unit", "owner", "consequence"):
            if row.get(field) in (None, ""):
                failures.append(f"decision gate {gate_id} needs {field}")
        if row.get("threshold") in (None, ""):
            failures.append(f"decision gate {gate_id} needs threshold")
        validate_source_subset(row, top_sources, f"decision gate {gate_id}", failures)
    if not nonempty_list(data.get("decision_implications")):
        failures.append("data.decision_implications must be a non-empty list")


def validate_instance(instance: dict[str, Any], path: Path, recipes: dict[str, dict[str, Any]]) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    if instance.get("schema_version") != 1:
        failures.append("schema_version must equal 1")
    recipe_id = instance.get("recipe_id")
    if recipe_id not in recipes:
        failures.append(f"unknown recipe_id: {recipe_id}")
    if not is_slug(instance.get("instance_id")):
        failures.append("instance_id must be a lowercase hyphen-case slug")
    page_context = instance.get("page_context")
    if not isinstance(page_context, dict):
        failures.append("page_context must be an object")
    else:
        for field in ("title", "audience", "as_of_date", "source_policy"):
            if not isinstance(page_context.get(field), str) or not page_context.get(field, "").strip():
                failures.append(f"page_context.{field} is required")
        if page_context.get("as_of_date") and not valid_iso_date(page_context.get("as_of_date")):
            failures.append("page_context.as_of_date must be YYYY-MM-DD")
    if not nonempty_list(instance.get("source_ids")):
        failures.append("source_ids must be a non-empty list")

    if recipe_id == "legal-entity-mutation-sequence":
        validate_legal_instance(instance, failures, warnings)
    elif recipe_id == "issue-impact-resolution-ledger":
        validate_ledger_instance(instance, failures, warnings)
    elif recipe_id == "market-penetration-funnel-and-white-space":
        validate_market_penetration_instance(instance, failures, warnings)
    elif recipe_id == "product-portfolio-fit-matrix":
        validate_product_portfolio_instance(instance, failures, warnings)
    elif recipe_id == "capability-stack-and-proof-band":
        validate_capability_stack_instance(instance, failures, warnings)
    elif recipe_id == "adjusted-earnings-reconciliation":
        validate_adjusted_earnings_instance(instance, failures, warnings)
    elif recipe_id == "market-growth-and-ranking-dashboard":
        validate_market_growth_ranking_instance(instance, failures, warnings)
    elif recipe_id == "growth-driver-to-outlook-map":
        validate_growth_driver_outlook_instance(instance, failures, warnings)
    elif recipe_id == "segment-growth-small-multiples":
        validate_segment_growth_instance(instance, failures, warnings)
    elif recipe_id == "margin-mix-profitability-dashboard":
        validate_margin_mix_instance(instance, failures, warnings)
    elif recipe_id == "operating-leverage-small-multiples":
        validate_operating_leverage_instance(instance, failures, warnings)
    elif recipe_id == "liquidity-and-cash-conversion-dashboard":
        validate_liquidity_instance(instance, failures, warnings)
    elif recipe_id == "ownership-control-subsidiary-tree":
        validate_ownership_tree_instance(instance, failures, warnings)
    elif recipe_id == "valuation-football-field-and-price-bridge":
        validate_valuation_instance(instance, failures, warnings)
    elif recipe_id == "transaction-timeline-and-decision-gates":
        validate_timeline_instance(instance, failures, warnings)
    elif recipe_id == "transaction-sources-uses-and-dilution":
        validate_sources_uses_instance(instance, failures, warnings)
    elif recipe_id == "risk-heatmap-and-decision-conditions":
        validate_risk_heatmap_instance(instance, failures, warnings)
    elif recipe_id == "parallel-contract-cash-goods-flows":
        validate_three_flows_instance(instance, failures, warnings)
    elif recipe_id == "competitive-positioning-and-peer-evidence":
        validate_competition_instance(instance, failures, warnings)
    elif recipe_id == "current-target-transition-path":
        validate_transition_instance(instance, failures, warnings)

    return {
        "file": str(path),
        "instance_id": instance.get("instance_id"),
        "recipe_id": recipe_id,
        "status": "passed" if not failures else "failed",
        "warnings": warnings,
        "failures": failures,
    }


def resolve_recipe_files(path: Path) -> tuple[list[Path], list[str]]:
    failures: list[str] = []
    if path.is_file():
        return [path], failures
    index_path = path / "index.json"
    if not index_path.is_file():
        failures.append(f"recipe directory is missing index.json: {path}")
        return [], failures
    try:
        index = load_json(index_path)
    except (json.JSONDecodeError, ValueError) as exc:
        failures.append(f"invalid recipe index: {exc}")
        return [], failures
    entries = index.get("recipes")
    if not nonempty_list(entries):
        failures.append("recipe index needs a non-empty recipes list")
        return [], failures
    files: list[Path] = []
    declared_ids: list[str] = []
    for entry in entries:
        if not isinstance(entry, dict) or not entry.get("file") or not entry.get("recipe_id"):
            failures.append("every recipe index entry needs file and recipe_id")
            continue
        declared_ids.append(entry["recipe_id"])
        recipe_file = path / entry["file"]
        if not recipe_file.is_file():
            failures.append(f"recipe file is missing: {recipe_file}")
            continue
        files.append(recipe_file)
    duplicates = duplicate_values(declared_ids)
    if duplicates:
        failures.append(f"duplicate recipe IDs in index: {duplicates}")
    return files, failures


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate finance layout recipes and instances.")
    parser.add_argument("recipes", type=Path, help="Recipe JSON file or directory containing index.json")
    parser.add_argument("--instances", type=Path, help="Optional instance JSON file or directory")
    parser.add_argument("--json", action="store_true", help="Print a full JSON report")
    args = parser.parse_args()

    recipe_path = args.recipes.resolve()
    recipe_files, failures = resolve_recipe_files(recipe_path)
    recipe_results: list[dict[str, Any]] = []
    recipes: dict[str, dict[str, Any]] = {}
    for path in recipe_files:
        try:
            recipe = load_json(path)
        except (json.JSONDecodeError, ValueError) as exc:
            result = {"file": str(path), "status": "failed", "warnings": [], "failures": [str(exc)]}
            recipe_results.append(result)
            continue
        result = validate_recipe(recipe, path)
        recipe_results.append(result)
        if result["status"] == "passed" and isinstance(recipe.get("recipe_id"), str):
            if recipe["recipe_id"] in recipes:
                failures.append(f"duplicate loaded recipe_id: {recipe['recipe_id']}")
            recipes[recipe["recipe_id"]] = recipe

    instance_results: list[dict[str, Any]] = []
    if args.instances:
        instance_path = args.instances.resolve()
        if instance_path.is_file():
            instance_files = [instance_path]
        elif instance_path.is_dir():
            instance_files = sorted(instance_path.glob("*.json"))
        else:
            failures.append(f"instances path does not exist: {instance_path}")
            instance_files = []
        if not instance_files:
            failures.append("no instance JSON files found")
        for path in instance_files:
            try:
                instance = load_json(path)
            except (json.JSONDecodeError, ValueError) as exc:
                instance_results.append({"file": str(path), "status": "failed", "warnings": [], "failures": [str(exc)]})
                continue
            instance_results.append(validate_instance(instance, path, recipes))

    for result in recipe_results + instance_results:
        failures.extend(f"{result.get('file')}: {item}" for item in result.get("failures", []))
    warnings = [
        f"{result.get('file')}: {item}"
        for result in recipe_results + instance_results
        for item in result.get("warnings", [])
    ]
    report = {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "recipe_count": len(recipe_results),
        "instance_count": len(instance_results),
        "recipes": recipe_results,
        "instances": instance_results,
        "warnings": warnings,
        "failures": failures,
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT layout recipe gate: {report['status']}")
        for result in recipe_results:
            print(f"- recipe {result.get('recipe_id')}: {result['status']}")
        for result in instance_results:
            print(f"- instance {result.get('instance_id')}: {result['status']}")
        for warning in warnings:
            print(f"WARNING: {warning}")
        for failure in failures:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
