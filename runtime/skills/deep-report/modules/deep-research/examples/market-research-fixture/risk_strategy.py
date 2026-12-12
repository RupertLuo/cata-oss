"""Validate the risk and strategy portion of the market fixture."""
from __future__ import annotations

RISK_CATEGORIES = {
    "market",
    "competitive",
    "regulatory",
    "technology",
    "operational",
    "financial",
    "reputational",
}


def risk_band(score: int) -> str:
    if not isinstance(score, int) or isinstance(score, bool) or not 1 <= score <= 25:
        raise ValueError("risk score must be from 1 to 25")
    return "high" if score >= 15 else "medium" if score >= 8 else "low"


def risk_score(probability: int, impact: int) -> int:
    if any(
        not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 5
        for value in (probability, impact)
    ):
        raise ValueError("probability and impact must be integers from 1 to 5")
    return probability * impact


def relative_market_share(focal_share: float, largest_competitor_share: float) -> float:
    if largest_competitor_share <= 0:
        raise ValueError("largest competitor share must be positive")
    return round(focal_share / largest_competitor_share, 6)


def opportunity_quadrant(attractiveness: int, ability_to_win: int) -> str:
    if any(
        not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 5
        for value in (attractiveness, ability_to_win)
    ):
        raise ValueError("opportunity scores must be integers from 1 to 5")
    if attractiveness >= 4 and ability_to_win >= 4:
        return "Pursue with Validation"
    if attractiveness < 4 and ability_to_win >= 4:
        return "Selective Investment"
    if attractiveness >= 4 and ability_to_win < 4:
        return "Build Capabilities"
    return "Ignore or Monitor"


def evidence_status(records_found: int, verified_population: int | None, core_input_missing: bool) -> str:
    if core_input_missing:
        return "core_evidence_gap"
    if records_found == 0:
        return "no_data_found"
    if verified_population is None or records_found < verified_population:
        return "overall_insufficient"
    return "sufficient"


def validate_risk_strategy(record: dict) -> dict:
    work = record["risk_strategy_analysis"]
    risks = work["risks"]
    required_risk_fields = {
        "id", "name", "category", "trigger", "consequence", "exposed_actor", "horizon",
        "contributing_factors", "warning_indicators", "probability_1_5", "probability_reason",
        "impact_1_5", "impact_reason", "score", "priority", "severe_consequence",
        "interaction", "scenario_link", "model_links", "source_ids", "mitigation",
    }
    required_risk_content = required_risk_fields - {
        "probability_1_5", "impact_1_5", "score", "priority", "severe_consequence", "mitigation",
    }
    if len(risks) < 10 or len({row["id"] for row in risks}) != len(risks):
        raise ValueError("risk register requires at least ten uniquely identified risks")
    if {row["category"] for row in risks} != RISK_CATEGORIES:
        raise ValueError("risk register requires all seven categories")
    valid_model_links = {
        *(f"forecast:{name}" for name in record["forecast_assumptions"]),
        *(f"financial:{name}" for name in record["financial_analysis"]["scenario_assumptions"]),
        *(f"linkage:{row['term']}" for row in record["forecast_linkage"]),
    }
    for row in risks:
        if not required_risk_fields <= row.keys() or any(not row[field] for field in required_risk_content):
            raise ValueError("risk register is missing required analysis fields")
        score = risk_score(row["probability_1_5"], row["impact_1_5"])
        if row["score"] != score or row["priority"] != risk_band(score):
            raise ValueError("risk score does not reconcile to probability, impact and priority")
        if not row["probability_reason"] or not row["impact_reason"] or not row["source_ids"]:
            raise ValueError("risk ratings require evidence and scale reasons")
        if not set(row["model_links"]) <= valid_model_links:
            raise ValueError("risk scenario link is not in the shared model")
        if row["impact_1_5"] == 5 and not row["severe_consequence"]:
            raise ValueError("severe low-score risk must remain explicit")
    severe_low = [row for row in risks if row["severe_consequence"] and row["priority"] == "low"]
    ordered = sorted(risks, key=lambda row: (-row["score"], -row["impact_1_5"], row["id"]))
    selected_severe = severe_low[:10]
    ranked = selected_severe + [row for row in ordered if row not in severe_low][:10 - len(selected_severe)]
    ranked = sorted(ranked, key=lambda row: (-row["score"], -row["impact_1_5"], row["id"]))
    ranked_ids = {row["id"] for row in ranked}
    mitigation_fields = {
        "prevention", "detection", "response", "recovery", "contingency",
        "effect", "cost", "prerequisites", "residual_impact",
    }
    if any(
        not mitigation_fields <= row["mitigation"].keys()
        or any(not row["mitigation"][field] for field in mitigation_fields)
        for row in ranked
    ):
        raise ValueError("Top 10 mitigation analysis is incomplete")

    swot = work["swot"]
    if not work.get("focal_subject") or set(swot) != {"strengths", "weaknesses", "opportunities", "threats"} or any(
        not rows or any(not row.get("evidence") or not row.get("source_ids") for row in rows)
        for rows in swot.values()
    ):
        raise ValueError("SWOT requires four sourced categories for the named focal subject")
    tows = work["tows"]
    if set(tows) != {"SO", "WO", "ST", "WT"} or any(
        not rows or any(
            not row.get("evidence") or not row.get("dependencies")
            or not row.get("falsifier") or not row.get("source_ids")
            for row in rows
        )
        for rows in tows.values()
    ):
        raise ValueError("TOWS requires all four evidence-supported combinations")

    bcg_input = work["bcg"]
    midpoint = bcg_input["growth_midpoint_pct"]
    required_bcg_fields = {
        "revenue_usd_m", "focal_share_pct", "largest_competitor",
        "largest_competitor_share_pct", "share_period", "market_growth_pct",
        "growth_period", "candidate_strategy", "cash_flow_check", "synergy_check",
        "exit_cost_check", "source_ids",
    }
    units = []
    for row in bcg_input["units"]:
        if not required_bcg_fields <= row.keys() or not row["source_ids"]:
            raise ValueError("BCG unit analysis is incomplete")
        relative_share = relative_market_share(row["focal_share_pct"], row["largest_competitor_share_pct"])
        high_growth = row["market_growth_pct"] >= midpoint
        high_share = relative_share >= 1
        quadrant = (
            "Star" if high_growth and high_share
            else "Question Mark" if high_growth
            else "Cash Cow" if high_share
            else "Dog"
        )
        units.append({**row, "relative_market_share": relative_share, "quadrant": quadrant})
    portfolio_total = sum(row["revenue_usd_m"] for row in units)
    if portfolio_total <= 0:
        raise ValueError("BCG portfolio revenue denominator must be positive")
    units = [
        {**row, "portfolio_revenue_share_pct": round(row["revenue_usd_m"] / portfolio_total * 100, 4)}
        for row in units
    ]

    opportunities = work["opportunities"]
    required_opportunity_fields = {
        "id", "name", "source_ids", "size", "basis", "value", "limits", "growth",
        "success_factors", "capabilities", "investment", "return", "time_to_value",
        "decision_window", "attractiveness_1_5", "ability_to_win_1_5", "matrix_label",
        "evidence_status", "decision_status", "affected_conclusion",
    }
    if not 5 <= len(opportunities) <= 8:
        raise ValueError("strategy analysis requires five to eight opportunities")
    for row in opportunities:
        if not required_opportunity_fields <= row.keys() or any(not row[field] for field in required_opportunity_fields):
            raise ValueError("opportunity analysis is incomplete")
        if row["matrix_label"] != opportunity_quadrant(row["attractiveness_1_5"], row["ability_to_win_1_5"]):
            raise ValueError("opportunity matrix label does not match its axes")
        evidence_input = work["opportunity_evidence"][row["id"]]
        computed_evidence_status = evidence_status(
            evidence_input["records_found"], evidence_input.get("verified_population"),
            evidence_input["core_input_missing"],
        )
        if row["evidence_status"] != computed_evidence_status:
            raise ValueError("opportunity evidence status does not match inputs")
        if computed_evidence_status == "core_evidence_gap" and row["decision_status"] != "blocked_pending_core_evidence":
            raise ValueError("core evidence gap must block the affected conclusion")
    path_fields = {"path", "basis", "cost", "success_conditions", "decision_timing", "opportunity_window"}
    if {row["path"] for row in work["path_comparison"]} != {"Build", "Buy", "Partner", "Ignore"} or any(
        not path_fields <= row.keys() or any(not row[field] for field in path_fields)
        for row in work["path_comparison"]
    ):
        raise ValueError("strategy path comparison requires Build, Buy, Partner and Ignore")
    if not 6 <= len(work["priority_matrix"]) <= 8:
        raise ValueError("impact-effort priority matrix requires six to eight recommendations")
    priority_fields = {
        "opportunity_id", "recommendation", "impact_1_5", "effort_1_5",
        "quadrant", "research_time", "success_condition",
    }
    if any(
        not priority_fields <= row.keys()
        or any(not row[field] for field in priority_fields)
        or any(
            not isinstance(row[field], int) or isinstance(row[field], bool) or not 1 <= row[field] <= 5
            for field in ("impact_1_5", "effort_1_5")
        )
        for row in work["priority_matrix"]
    ):
        raise ValueError("impact-effort recommendation is incomplete")

    boundaries = {
        row["case"]: evidence_status(row["records_found"], row.get("verified_population"), row["core_input_missing"])
        for row in work["evidence_boundaries"]
    }
    if boundaries != {
        "searched_zero_records": "no_data_found",
        "partial_unclosed_population": "overall_insufficient",
        "missing_load_bearing_input": "core_evidence_gap",
    }:
        raise ValueError("no data, overall insufficiency and core gaps must remain distinct")

    return {
        "risk": {
            "registry_count": len(risks),
            "categories": sorted(RISK_CATEGORIES),
            "probability_scale": {
                "1": "rare", "2": "unlikely", "3": "possible",
                "4": "likely", "5": "near-certain",
            },
            "impact_scale": {
                "1": "minor", "2": "limited", "3": "material",
                "4": "major", "5": "conclusion-invalidating",
            },
            "bands": {"low": "1-7", "medium": "8-14", "high": "15-25"},
            "registry": risks,
            "top_10": ranked,
            "severe_low_score_ids": [row["id"] for row in severe_low],
            "severe_outside_top_10_ids": [row["id"] for row in severe_low if row["id"] not in ranked_ids],
            "heatmap": {
                "probability_axis": [1, 2, 3, 4, 5],
                "impact_axis": [1, 2, 3, 4, 5],
                "displayed_ids": [row["id"] for row in ranked],
                "cells": [
                    {
                        "id": row["id"], "probability": row["probability_1_5"],
                        "impact": row["impact_1_5"], "band": row["priority"],
                    }
                    for row in ranked
                ],
            },
        },
        "strategy": {
            "focal_subject": work["focal_subject"],
            "swot": swot,
            "tows": tows,
            "bcg": {
                "growth_midpoint_pct": midpoint,
                "share_axis": {"scale": "log", "midpoint": 1.0},
                "share_denominator": "largest compatible competitor excluding focal entity",
                "quadrant_definitions": {
                    "Stars": "high growth / high relative share",
                    "Cash Cows": "low growth / high relative share",
                    "Question Marks": "high growth / low relative share",
                    "Dogs": "low growth / low relative share",
                },
                "units": units,
                "portfolio_revenue_share_pct": round(sum(row["portfolio_revenue_share_pct"] for row in units), 4),
                "coverage_limit": bcg_input["coverage_limit"],
            },
            "opportunities": opportunities,
            "opportunity_matrix": {
                "axes": {"attractiveness": {"low": "1-3", "high": "4-5"}, "ability_to_win": {"low": "1-3", "high": "4-5"}},
                "cells": [
                    {
                        "id": row["id"], "attractiveness": row["attractiveness_1_5"],
                        "ability_to_win": row["ability_to_win_1_5"], "label": row["matrix_label"],
                        "evidence_status": row["evidence_status"], "decision_status": row["decision_status"],
                    }
                    for row in opportunities
                ],
            },
            "path_comparison": work["path_comparison"],
            "priority_matrix": work["priority_matrix"],
            "impact_effort_matrix": {
                "axes": {"impact": {"low": "1-3", "high": "4-5"}, "effort": {"low": "1-3", "high": "4-5"}},
                "quadrants": {
                    "high_impact_low_effort": "validate then decide",
                    "high_impact_high_effort": "major project",
                    "low_impact_low_effort": "selective quick win",
                    "low_impact_high_effort": "selective or avoid",
                },
                "cells": [
                    {
                        "id": row["opportunity_id"], "impact": row["impact_1_5"],
                        "effort": row["effort_1_5"], "label": row["quadrant"],
                        "research_time": row["research_time"], "success_condition": row["success_condition"],
                    }
                    for row in work["priority_matrix"]
                ],
            },
            "evidence_boundaries": boundaries,
        },
    }
