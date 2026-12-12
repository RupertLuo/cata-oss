"""Reproduce the fixed EIA residential retail electricity market slice."""
from __future__ import annotations
import argparse, json, math, sys
from collections import Counter
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from risk_strategy import evidence_status, opportunity_quadrant, relative_market_share, risk_band, risk_score, validate_risk_strategy
VALUE_CHAIN_ACTIVITIES = {
    "primary": {"Inbound logistics", "Operations", "Outbound logistics", "Marketing and sales", "Service"},
    "support": {"Infrastructure", "Human resources", "Technology development", "Procurement"},
}
PESTLE_FACTORS = {
    "Political": {"government stability", "trade policies", "tax regulations", "government support", "political relations"},
    "Economic": {"GDP growth", "interest rates", "inflation", "exchange rates", "consumer spending", "unemployment"},
    "Social": {"demographics", "cultural attitudes", "consumer behavior", "education levels", "health consciousness", "work-life balance"},
    "Technological": {"R&D activity", "technology adoption", "automation", "digital infrastructure", "innovation rate", "disruptive technology"},
    "Legal": {"industry regulations", "data protection", "employment law", "consumer protection", "IP rights", "antitrust"},
    "Environmental": {"climate change", "sustainability requirements", "resource availability", "waste management", "carbon regulations", "environmental awareness"},
}
INHIBITOR_CATEGORIES = {
    "growth resistance",
    "adoption barriers",
    "resource constraints",
    "competitive pressure",
    "regulatory hurdles",
}
CUSTOMER_VIEWS = {"company_size", "industry", "geography", "buying_behavior", "need_use_case"}
JOURNEY_STAGES = [
    "awareness",
    "consideration",
    "decision",
    "implementation-onboarding",
    "usage",
    "advocacy-renewal",
]
def cagr(beginning: float, ending: float, intervals: int) -> dict:
    if beginning <= 0 or ending <= 0 or intervals <= 0:
        return {"status": "not_meaningful", "intervals": intervals}
    return {
        "status": "ok",
        "value_pct": round(((ending / beginning) ** (1 / intervals) - 1) * 100, 4),
        "intervals": intervals,
    }


def classify_competitor_population(verified_total: int | None, found_count: int) -> str:
    if verified_total is None:
        return "evidence_gap_keep_researching"
    if verified_total < 10:
        return (
            "true_population_below_10"
            if found_count == verified_total
            else "evidence_gap_keep_researching"
        )
    if found_count < 10:
        return "evidence_gap_keep_researching"
    return "top_10_required"


def customer_unit_economics(
    cac: float, arpu: float, arpu_period: str, gross_margin: float, ltv: float
) -> dict:
    if cac <= 0 or arpu <= 0 or ltv < 0 or not 0 < gross_margin <= 1:
        raise ValueError("customer economics inputs must be positive and gross margin at most one")
    if arpu_period not in {"monthly", "annual"}:
        raise ValueError("ARPU period must be monthly or annual")
    monthly_gross_profit = arpu * gross_margin / (12 if arpu_period == "annual" else 1)
    ratio = ltv / cac
    return {
        "cac_payback_months": round(cac / monthly_gross_profit, 4),
        "ltv_cac_ratio": round(ratio, 4),
        "passes_strict_gt_3": ratio > 3,
    }
def customer_economics_from_churn(
    acquisition_spend: float, new_paying_customers: float, arpu: float, arpu_period: str,
    gross_margin: float, churn: float, churn_period: str,
) -> dict:
    if acquisition_spend <= 0 or new_paying_customers <= 0 or arpu <= 0 or not 0 < gross_margin <= 1 or not 0 < churn < 1:
        raise ValueError("CAC/LTV inputs must be positive; margin and churn must be between zero and one")
    if arpu_period not in {"monthly", "annual"} or churn_period not in {"monthly", "annual"}:
        raise ValueError("ARPU and churn periods must be monthly or annual")
    monthly_arpu = arpu / 12 if arpu_period == "annual" else arpu
    monthly_churn = 1 - (1 - churn) ** (1 / 12) if churn_period == "annual" else churn
    cac = acquisition_spend / new_paying_customers
    ltv = monthly_arpu * gross_margin / monthly_churn
    return {"cac": round(cac, 4), "monthly_churn": round(monthly_churn, 8), "ltv": round(ltv, 4), **customer_unit_economics(cac, monthly_arpu, "monthly", gross_margin, ltv), "ltv_method": "stable geometric churn"}
def npv(discount_rate: float, cash_flows: list[float]) -> float:
    if discount_rate <= -1 or not cash_flows:
        raise ValueError("NPV requires cash flows and a discount rate greater than -100%")
    return round(sum(value / (1 + discount_rate) ** period for period, value in enumerate(cash_flows)), 4)
def irr(cash_flows: list[float], candidate_rates_pct: list[float] | None = None, expected_solution_count: int | None = None) -> dict:
    rates = sorted(set(candidate_rates_pct or []))
    if len(cash_flows) < 2 or not any(value < 0 for value in cash_flows) or not any(value > 0 for value in cash_flows):
        if rates or expected_solution_count not in (None, 0):
            raise ValueError("IRR candidate set is inconsistent with cash-flow signs")
        return {"status": "no_solution", "rates_pct": []}
    tolerance = max(abs(value) for value in cash_flows) * 1e-5
    if any(rate <= -100 or abs(sum(value / (1 + rate / 100) ** period for period, value in enumerate(cash_flows))) > tolerance for rate in rates):
        raise ValueError("IRR candidate does not zero NPV")
    if expected_solution_count is None:
        return {"status": "requires_mature_numerical_routine", "rates_pct": []}
    if len(rates) != expected_solution_count:
        raise ValueError("IRR candidate set is incomplete")
    if not rates:
        return {"status": "no_solution", "rates_pct": []}
    return {"status": "ok" if len(rates) == 1 else "multiple_solutions", "rates_pct": rates}
def investment_returns(
    cash_flows: list[float], discount_rate: float, terminal_enterprise_value: float | None,
    year_5_incremental_ebitda: float, irr_candidates_pct: list[float] | None = None,
    irr_solution_count: int | None = None,
) -> dict:
    investment = -cash_flows[0] if cash_flows else 0
    if investment <= 0:
        roi = {"status": "not_meaningful", "reason": "investment denominator is zero or negative"}
        cash_multiple = dict(roi)
    else:
        roi = {"status": "ok", "value_pct": round((sum(cash_flows[1:]) - investment) / investment * 100, 4)}
        cash_multiple = {"status": "ok", "value": round(sum(cash_flows[1:]) / investment, 4)}
    cumulative = cash_flows[0] if cash_flows else 0
    payback = {"status": "unrecovered"}
    for period, value in enumerate(cash_flows[1:], 1):
        before = cumulative
        cumulative += value
        if before < 0 <= cumulative and value > 0:
            payback = {"status": "ok", "years": float(period)}
            break
    multiple = (
        {
            "status": "ok",
            "value": round(terminal_enterprise_value / year_5_incremental_ebitda, 4),
            "numerator": "terminal enterprise value",
            "denominator": "year-5 incremental EBITDA",
        }
        if terminal_enterprise_value is not None and year_5_incremental_ebitda > 0
        else {
            "status": "not_computable" if terminal_enterprise_value is None else "not_meaningful",
            "reason": "compatible terminal enterprise value is unavailable" if terminal_enterprise_value is None else "year-5 incremental EBITDA denominator is zero or negative",
        }
    )
    return {
        "roi": roi,
        "npv": {"status": "ok", "value_usd_m": npv(discount_rate, cash_flows)},
        "irr": irr(cash_flows, irr_candidates_pct, irr_solution_count),
        "project_payback": payback,
        "cash_on_cash_multiple": cash_multiple,
        "terminal_ev_ebitda_multiple": multiple,
    }
def _five_year_projection(actual: dict, assumptions: dict) -> list[dict]:
    opening_customers = actual["customers"]
    annual_revenue_per_customer = actual["revenue_usd_m"] * 1_000_000 / opening_customers
    previous_driver_revenue = actual["revenue_usd_m"]
    previous_revenue = actual["revenue_usd_m"]
    rows = []
    for offset, year in enumerate(range(2025, 2030), 1):
        gross_additions = opening_customers * assumptions["gross_additions_pct"] / 100
        account_exits = opening_customers * assumptions["account_exits_pct"] / 100
        equivalent_customers = (
            opening_customers
            - account_exits * assumptions["exit_recognition"]
            + gross_additions * assumptions["new_customer_recognition"]
        )
        ending_customers = opening_customers + gross_additions - account_exits
        annual_revenue_per_customer *= 1 + assumptions["price_growth_pct"] / 100
        served_share = 100 + (assumptions["end_served_share_pct"] - 100) * offset / 5
        driver_revenue = equivalent_customers * annual_revenue_per_customer / 1_000_000 * served_share / 100
        recursive_revenue = previous_revenue * (1 + assumptions["revenue_growth_pct"][offset - 1] / 100)
        difference = driver_revenue - recursive_revenue
        rows.append(
            {
                "year": year,
                "status": "scenario_forecast",
                "opening_customers": round(opening_customers),
                "gross_additions": round(gross_additions),
                "account_exits": round(account_exits),
                "new_customer_recognition": assumptions["new_customer_recognition"],
                "ending_customers": round(ending_customers),
                "served_share_pct": round(served_share, 4),
                "annual_revenue_per_customer_usd": round(annual_revenue_per_customer, 4),
                "revenue_usd_m": round(driver_revenue, 4),
                "driver_revenue_usd_m": round(driver_revenue, 4),
                "recursive_revenue_usd_m": round(recursive_revenue, 4),
                "growth_pct": round((driver_revenue / previous_driver_revenue - 1) * 100, 4),
                "recursive_growth_pct": round(assumptions["revenue_growth_pct"][offset - 1], 4),
                "gross_margin_pct": assumptions["gross_margin_pct"],
                "gross_profit_usd_m": round(driver_revenue * assumptions["gross_margin_pct"] / 100, 4),
                "ebitda_usd_m": round(driver_revenue * assumptions["ebitda_margin_pct"] / 100, 4),
                "ebitda_margin_pct": assumptions["ebitda_margin_pct"],
                "revenue_reconciliation_difference_usd_m": round(difference, 4),
                "reconciliation_status": "reconciled" if abs(difference) <= 0.01 else "explained_method_difference",
            }
        )
        opening_customers = ending_customers
        previous_driver_revenue = driver_revenue
        previous_revenue = recursive_revenue
    return rows
def financial_analysis(record: dict) -> dict:
    inputs = record["financial_analysis"]
    actual = inputs["actual"]
    fpl = next(row for row in record["concentration_extract"]["top_10"] if row["name"] == "Florida Power & Light Co")
    if actual["revenue_usd_m"] != record["market"]["sam_service_area_revenue_usd_m"] or actual["customers"] != fpl["customers"]:
        raise ValueError("financial actuals do not reconcile to the verified market inputs")
    proxy = inputs["company_cost_proxy"]
    gross_margin = (proxy["operating_revenue_usd_m"] - proxy["fuel_purchased_power_usd_m"]) / proxy["operating_revenue_usd_m"]
    ebitda_margin = (proxy["operating_income_usd_m"] + proxy["depreciation_amortization_usd_m"]) / proxy["operating_revenue_usd_m"]
    actual_ebitda = actual["revenue_usd_m"] * ebitda_margin
    allocated_investment = proxy["capital_expenditures_usd_m"] * actual["revenue_usd_m"] / proxy["operating_revenue_usd_m"]
    actual_output = {
        **actual,
        "currency": inputs["currency"],
        "entity_scope": inputs["entity_scope"],
        "growth_pct": None,
        "gross_margin_pct": round(gross_margin * 100, 4),
        "gross_profit_usd_m": round(actual["revenue_usd_m"] * gross_margin, 4),
        "ebitda_usd_m": round(actual_ebitda, 4),
        "ebitda_margin_pct": round(ebitda_margin * 100, 4),
        "allocated_capital_investment_usd_m": round(allocated_investment, 4),
        "allocated_operating_cash_flow_usd_m": round(proxy["operating_cash_flow_usd_m"] * actual["revenue_usd_m"] / proxy["operating_revenue_usd_m"], 4),
        "metric_status": {
            "revenue": "actual",
            "growth": "not_applicable_first_period",
            "gross_margin": "estimate_from_company_cost_proxy",
            "ebitda": "estimate_from_company_margin_proxy",
            "ebitda_margin": "estimate_from_company_margin_proxy",
        },
    }
    cash_conversion = proxy["operating_cash_flow_usd_m"] / (proxy["operating_income_usd_m"] + proxy["depreciation_amortization_usd_m"])
    capex_intensity = proxy["capital_expenditures_usd_m"] / proxy["operating_revenue_usd_m"]
    counterfactual_fcf = actual_ebitda * cash_conversion - actual["revenue_usd_m"] * capex_intensity
    scenarios = {}
    for name, assumptions in inputs["scenario_assumptions"].items():
        if assumptions["ebitda_margin_pct"] > assumptions["gross_margin_pct"]:
            raise ValueError("EBITDA margin cannot exceed gross margin")
        projection = _five_year_projection(actual, assumptions)
        cash_flow_bridge = []
        for row in projection:
            operating_cash_flow = row["ebitda_usd_m"] * cash_conversion
            capital_expenditures = row["revenue_usd_m"] * capex_intensity * assumptions["capital_cost_factor"]
            free_cash_flow = operating_cash_flow - capital_expenditures
            cash_flow_bridge.append({"year": row["year"], "operating_cash_flow_usd_m": round(operating_cash_flow, 4), "capital_expenditures_usd_m": round(capital_expenditures, 4), "free_cash_flow_usd_m": round(free_cash_flow, 4), "counterfactual_free_cash_flow_usd_m": round(counterfactual_fcf, 4), "incremental_free_cash_flow_usd_m": round(free_cash_flow - counterfactual_fcf, 4)})
        initial_investment = allocated_investment * assumptions["capital_cost_factor"]
        cash_flows = [-initial_investment] + [row["incremental_free_cash_flow_usd_m"] for row in cash_flow_bridge]
        returns = investment_returns(
            cash_flows,
            inputs["discount_rate_pct"] / 100,
            None,
            projection[-1]["ebitda_usd_m"] - actual_ebitda,
            assumptions["irr_candidates_pct"],
            assumptions["irr_solution_count"],
        )
        scenarios[name] = {
            "assumptions": assumptions,
            "projection": projection,
            "cash_flow_bridge": cash_flow_bridge,
            "cash_flows_usd_m": [round(value, 4) for value in cash_flows],
            "returns": returns,
            "y5_summary": {
                "revenue_usd_m": projection[-1]["revenue_usd_m"],
                "ebitda_usd_m": projection[-1]["ebitda_usd_m"],
                "served_share_pct": projection[-1]["served_share_pct"],
                "initial_investment_usd_m": round(initial_investment, 4),
                "roi_pct": returns["roi"].get("value_pct"),
            },
        }
    base = inputs["scenario_assumptions"]["base"]
    sensitivity = {}
    for label, key, values in (
        ("customer_growth", "gross_additions_pct", inputs["sensitivity"]["customer_growth_pp"]),
        ("price", "price_growth_pct", inputs["sensitivity"]["price_pp"]),
        ("timing", "new_customer_recognition", inputs["sensitivity"]["new_customer_recognition"]),
    ):
        sensitivity[label] = []
        for value in values:
            varied = {**base, key: value if label == "timing" else base[key] + value}
            sensitivity[label].append({"input": varied[key], "y5_revenue_usd_m": _five_year_projection(actual, varied)[-1]["revenue_usd_m"]})
    break_even = inputs["break_even"]
    if break_even["fixed_cost_usd_m"] <= 0 or not 0 <= break_even["variable_cost_pct"] < 100:
        raise ValueError("break-even requires positive fixed cost and variable cost from 0% to below 100%")
    expected_fixed_cost = (proxy["operating_revenue_usd_m"] - proxy["fuel_purchased_power_usd_m"] - proxy["operating_income_usd_m"] - proxy["depreciation_amortization_usd_m"]) * actual["revenue_usd_m"] / proxy["operating_revenue_usd_m"]
    expected_variable_cost = proxy["fuel_purchased_power_usd_m"] / proxy["operating_revenue_usd_m"] * 100
    if abs(break_even["fixed_cost_usd_m"] - expected_fixed_cost) > 0.0001 or abs(break_even["variable_cost_pct"] - expected_variable_cost) > 0.0001:
        raise ValueError("break-even inputs do not reconcile to the company cost proxy")
    contribution_margin = 1 - break_even["variable_cost_pct"] / 100
    break_even_revenue = break_even["fixed_cost_usd_m"] / contribution_margin
    return {
        "entity_scope": inputs["entity_scope"],
        "currency": inputs["currency"],
        "forecast_period": "2025-2029; five annual forecast years",
        "classification": inputs["classification"],
        "revenue_reconciliation_explanation": inputs["revenue_growth_cross_check_basis"],
        "return_counterfactual": inputs["return_counterfactual"],
        "actual": actual_output,
        "scenarios": scenarios,
        "sensitivity": sensitivity,
        "break_even": {
            "status": "ok",
            **break_even,
            "contribution_margin_pct": round(contribution_margin * 100, 4),
            "break_even_revenue_usd_m": round(break_even_revenue, 4),
            "break_even_customers": round(
                break_even_revenue * 1_000_000 / (actual["revenue_usd_m"] * 1_000_000 / actual["customers"])
            ),
        },
        "discount_rate_pct": inputs["discount_rate_pct"],
        "cash_flow_timing": "t0 initial investment; t1-t5 year-end cash flows; no terminal value",
    }


def add_growth(rows: list[dict]) -> list[dict]:
    result = []
    previous = None
    for row in rows:
        value = row["revenue_usd_m"]
        result.append(
            {
                **row,
                "yoy_pct": (
                    None
                    if previous is None or previous <= 0
                    else round((value / previous - 1) * 100, 4)
                ),
                "yoy_status": (
                    "no_prior"
                    if previous is None
                    else "not_meaningful"
                    if previous <= 0
                    else "ok"
                ),
            }
        )
        previous = value
    return result


def dimension_series(rows: list[dict], names: list[str], forecast_growth: float) -> dict:
    output = {}
    for name in names:
        history = add_growth(
            [{"year": row["year"], "revenue_usd_m": row[name]} for row in rows]
        )
        value = history[-1]["revenue_usd_m"]
        forecast = []
        for year in range(2025, 2031):
            value *= 1 + forecast_growth
            forecast.append(
                {
                    "year": year,
                    "revenue_usd_m": round(value, 2),
                    "yoy_pct": round(forecast_growth * 100, 4),
                }
            )
        output[name] = {
            "history": history,
            "history_cagr": cagr(
                history[0]["revenue_usd_m"], history[-1]["revenue_usd_m"], len(history) - 1
            ),
            "base_forecast": forecast,
        }
    return output


def aggregate_regions(state_rows: list[dict], region_states: dict[str, list[str]]) -> list[dict]:
    source_states = {key for row in state_rows for key in row if key != "year"}
    mapped_states = [state for states in region_states.values() for state in states]
    if len(mapped_states) != len(set(mapped_states)) or set(mapped_states) != source_states:
        raise ValueError("region_states must assign every state and DC exactly once")
    return [
        {
            "year": row["year"],
            **{
                region: round(sum(row[state] for state in states), 4)
                for region, states in region_states.items()
            },
        }
        for row in state_rows
    ]


def positioning_scores(competitor: dict, share_pct: float) -> dict:
    scale = max(1, min(10, round(share_pct / 0.4)))
    if competitor["ownership"] == "Retail Power Marketer" and "Bundled" in competitor["service"]:
        service = 6
    elif competitor["ownership"] == "Investor Owned" and "Delivery" in competitor["service"]:
        service = 8
    elif "Bundled" in competitor["service"]:
        service = 10
    elif "Delivery" in competitor["service"]:
        service = 5
    else:
        service = 1
    return {"national_scale_1_10": scale, "reported_service_model_1_10": service}


def validate_frameworks(record: dict) -> dict:
    ecosystem = record["ecosystem"]
    flow_types = sorted(row["type"] for row in ecosystem["flows"])
    if len(ecosystem["stages"]) != 4 or len(ecosystem["regulatory_layers"]) != 2:
        raise ValueError("ecosystem requires four stages and two regulatory layers")
    if flow_types != ["funds", "information", "product/service"]:
        raise ValueError("ecosystem requires product/service, information and funds flows")

    activities = record["value_chain"]["activities"]
    if len(activities) != 9:
        raise ValueError("value chain requires all nine named activities")
    for kind, expected in VALUE_CHAIN_ACTIVITIES.items():
        if {row["activity"] for row in activities if row["kind"] == kind} != expected:
            raise ValueError("value chain requires all nine named activities")
    cost_ids: set[str] = set()
    for row in activities:
        for cost in row["allocated_costs"]:
            if cost["id"] in cost_ids:
                raise ValueError("cost component counted more than once")
            cost_ids.add(cost["id"])

    benchmark = record["value_chain"]["benchmark"]
    company = benchmark["company"]
    comparable_fields = (
        "activity",
        "metric",
        "entity_scope",
        "period",
        "currency",
        "unit",
        "accounting_basis",
    )
    for name in ("industry_average", "best_in_class"):
        peer = benchmark[name]
        if peer["status"] == "observed" and any(
            peer.get(field) != company.get(field) for field in comparable_fields
        ):
            raise ValueError("benchmark is not comparable")

    pestle = record["pestle"]
    if len(pestle) != 35 or {
        dimension: {row["factor"] for row in pestle if row["dimension"] == dimension}
        for dimension in PESTLE_FACTORS
    } != PESTLE_FACTORS:
        raise ValueError("PESTLE requires the complete 35-factor inventory")
    for row in pestle:
        if row["status"] == "low_impact_after_check" and not row["source_ids"]:
            raise ValueError("low impact requires completed research")
        if row["status"] == "evidence_gap" and not row.get("missing_evidence"):
            raise ValueError("evidence gap must name missing evidence")
        if row["status"] == "true_not_applicable" and not row.get("inapplicable_prerequisite"):
            raise ValueError("true not applicable must name the absent prerequisite")

    drivers = record["drivers"]
    matrix_drivers = [row for row in drivers if row["matrix_display"]]
    if not 5 <= len(drivers) <= 10 or not 8 <= len(matrix_drivers) <= 10:
        raise ValueError("drivers require 5-10 analyses and 8-10 matrix entries")
    if any(not 1 <= row[key] <= 5 for row in drivers for key in ("probability_1_5", "impact_1_5")):
        raise ValueError("driver probability and impact must use the 1-5 scale")
    if any(not row.get(key) for row in drivers for key in ("probability_reason", "impact_reason")):
        raise ValueError("driver scores require evidence-based reasons")
    legend = record["driver_matrix_legend"]
    if any(set(legend[axis]) != {"1", "2", "3", "4", "5"} for axis in ("probability", "impact")):
        raise ValueError("driver matrix requires complete probability and impact legends")
    horizons = sorted({row["horizon"] for row in drivers})
    if set(horizons) != {"immediate", "1–3 years", "3–5 years"}:
        raise ValueError("drivers require immediate, 1-3 year and 3-5 year horizons")

    trends = record["trends"]
    timeline_trends = [row for row in trends if row["timeline_display"]]
    if not 5 <= len(trends) <= 8 or not 6 <= len(timeline_trends) <= 8:
        raise ValueError("trends require 5-8 analyses and 6-8 timeline entries")
    if any(
        row["source_kind"] == "company_promotion" and row["status"] == "observed_industry_change"
        for row in trends
    ):
        raise ValueError("promotion is not an industry trend")

    inhibitors = Counter(row["category"] for row in record["inhibitors"])
    if inhibitors != Counter({category: 1 for category in INHIBITOR_CATEGORIES}):
        raise ValueError("inhibitors require all five categories")
    linkage_rows = record["forecast_linkage"]
    linkage = {row["term"]: row for row in linkage_rows}
    required_terms = {row["model_term"] for row in drivers} | {
        row["forecast_link"] for row in record["inhibitors"]
    }
    if len(linkage) != len(linkage_rows) or set(linkage) != required_terms:
        raise ValueError("every driver and inhibitor requires one forecast linkage")
    if any(row["id"] not in linkage[row["model_term"]]["driver_ids"] for row in drivers):
        raise ValueError("every driver must enter its forecast linkage")
    if any(
        row["category"] not in linkage[row["forecast_link"]]["inhibitor_categories"]
        for row in record["inhibitors"]
    ):
        raise ValueError("every inhibitor must enter its forecast linkage")
    for check in record["corroboration_checks"]:
        origins = [item["origin_id"] for item in check["evidence"]]
        if check["independent_required"] and len(origins) != len(set(origins)):
            raise ValueError("syndicated evidence is not independent")

    status_counts = Counter(row["status"] for row in pestle)
    return {
        "ecosystem": {
            "stages": len(ecosystem["stages"]),
            "regulatory_layers": len(ecosystem["regulatory_layers"]),
            "flow_types": flow_types,
        },
        "value_chain": {
            "primary_activities": len(VALUE_CHAIN_ACTIVITIES["primary"]),
            "support_activities": len(VALUE_CHAIN_ACTIVITIES["support"]),
            "cost_status": "evidence_gap" if all(row["cost_status"] == "evidence_gap" for row in activities) else "mixed",
            "benchmark_status": benchmark["gap"]["status"],
        },
        "pestle": {"dimensions": len(PESTLE_FACTORS), "factors": len(pestle), "status_counts": dict(sorted(status_counts.items()))},
        "drivers": {"analyzed": len(drivers), "matrix_displayed": len(matrix_drivers), "horizons": horizons},
        "trends": {"analyzed": len(trends), "timeline_displayed": len(timeline_trends)},
        "inhibitors": dict(sorted(inhibitors.items())),
    }


def validate_customer_technology_regulation(record: dict) -> dict:
    customer = record["customer_analysis"]
    segmentation = customer["segmentation"]
    if {row["view"] for row in segmentation} != CUSTOMER_VIEWS or len(segmentation) != 5:
        raise ValueError("customer segmentation requires all five views")
    for view in segmentation:
        if view["status"] == "applied":
            if any(row["denominator_usd_m"] != view["denominator_usd_m"] for row in view["segments"]):
                raise ValueError("customer segments must use the declared denominator")
            if round(sum(row["revenue_2024_usd_m"] for row in view["segments"]), 4) != view["denominator_usd_m"]:
                raise ValueError("customer segments do not reconcile to the declared denominator")
        elif (
            not view.get("absent_prerequisite")
            or not view.get("internal_review")
            or not view.get("source_ids")
        ):
            raise ValueError("inapplicable customer view requires sourced evidence and internal review")

    attractiveness = customer["attractiveness"]
    factors = {"size", "growth", "profitability", "competition", "accessibility", "strategic_fit"}
    if (
        set(attractiveness["factors"]) != factors
        or set(attractiveness["rubric"]) != factors
        or not attractiveness["focal_subject"]
    ):
        raise ValueError("customer attractiveness requires six factors and a focal subject")
    for candidate in attractiveness["candidates"]:
        if set(candidate["scores"]) != factors or set(candidate["evidence_by_factor"]) != factors:
            raise ValueError("every attractiveness score requires all six factors")
        for factor, score in candidate["scores"].items():
            evidence = candidate["evidence_by_factor"][factor]
            if score is None:
                if evidence.get("status") != "evidence_gap" or not evidence.get("missing_evidence"):
                    raise ValueError("an unscored attractiveness factor requires an evidence gap")
            elif not 1 <= score <= 5 or not evidence.get("reason") or not evidence.get("source_ids"):
                raise ValueError("attractiveness score lacks factor evidence")
            elif factor == "profitability":
                margin = round(
                    evidence["operating_income_usd_m"]
                    / evidence["operating_revenue_usd_m"]
                    * 100,
                    4,
                )
                expected_score = 1 if margin < 0 else 3 if margin < 15 else 5
                if (
                    evidence["period"] != "2024"
                    or evidence["metric_scope"] != "Florida regulated electric utility company"
                    or evidence["operating_margin_pct"] != margin
                    or score != expected_score
                ):
                    raise ValueError("profitability score does not reconcile to the common rubric")
    buying = customer["needs_and_buying"]
    if set(buying["roles"]) != {"user", "buyer", "payer", "decision_maker"}:
        raise ValueError("customer buying evidence requires four distinct roles")
    buying_fields = {
        "buying_trigger", "process", "roles", "criteria", "channels", "cycle",
        "price_sensitivity", "willingness_to_pay", "actual_payment", "budget", "supplier_quote",
    }
    if set(buying["evidence_by_field"]) != buying_fields or any(
        not evidence.get("source_ids") and not evidence.get("missing_evidence")
        for evidence in buying["evidence_by_field"].values()
    ):
        raise ValueError("customer buying field evidence is incomplete")
    journey = [row["stage"] for row in customer["journey"]]
    if journey != JOURNEY_STAGES:
        raise ValueError("customer journey requires exactly six stages including usage")
    if any(not row["activities"] or not row["pains"] or not row["touchpoints"] for row in customer["journey"]):
        raise ValueError("every customer journey stage requires activities, pains and touchpoints")
    if any(
        not row.get("source_ids") and not row.get("missing_evidence") for row in customer["journey"]
    ):
        raise ValueError("customer journey evidence is incomplete")
    proposition = customer["value_proposition"]
    proposition_items = set(proposition["jobs"] + proposition["pains"] + proposition["gains"])
    if set(proposition["evidence_by_item"]) != proposition_items or {
        row["job"] for row in proposition["mapping"]
    } != set(proposition["jobs"]):
        raise ValueError("value proposition requires evidence and product mapping for every job")
    economics = customer["economics"]
    focal = next(
        row for row in record["concentration_extract"]["top_10"]
        if row["name"] == record["market"]["focal_entity"]
    )
    expected_revenue_per_customer = round(focal["revenue_usd_m"] * 1_000_000 / focal["customers"], 4)
    if economics["annual_revenue_per_customer_usd"] != expected_revenue_per_customer:
        raise ValueError("customer revenue does not reconcile to market revenue and customers")
    economics_methods = [economics[name] for name in ("cac", "ltv", "churn")]
    if (
        economics["payback_and_ratio_status"] != "true_not_applicable"
        or any(
            row["status"] != "true_not_applicable"
            or not row.get("absent_prerequisite")
            or not row.get("internal_review")
            or not row.get("source_ids")
            for row in economics_methods
        )
    ):
        raise ValueError("inapplicable customer economics requires an absent prerequisite, evidence and review")

    technology = record["technology_analysis"]
    stack_layers = [row["layer"] for row in technology["stack"]]
    if stack_layers != ["core", "infrastructure", "integration"]:
        raise ValueError("technology stack requires core, infrastructure and integration")
    perspectives = {row["perspective"] for row in technology["applicability"]}
    if perspectives != {
        "domain technology", "AI/ML", "cloud", "IoT", "blockchain/distributed ledger", "automation/robotics"
    }:
        raise ValueError("technology applicability requires all six perspectives")
    if any(
        row["status"] == "evidence_gap"
        and (not row.get("missing_evidence") or not row.get("checked_sources") or not row.get("impact_boundary"))
        for row in technology["applicability"]
    ):
        raise ValueError("technology evidence gap lacks a completed check and impact boundary")
    if any(
        row["status"] == "true_not_applicable"
        and (
            not row.get("absent_prerequisite")
            or not row.get("internal_review")
            or not row.get("source_ids")
        )
        for row in technology["applicability"]
    ):
        raise ValueError("inapplicable technology requires sourced evidence and internal review")
    if any(not row["source_ids"] for row in technology["trl_assessments"]):
        raise ValueError("TRL ratings require evidence")
    roadmap_windows = [row["window"] for row in technology["roadmap"]]
    if roadmap_windows != ["1–2 years", "3–5 years", "5–10 years"]:
        raise ValueError("technology roadmap requires three horizons")
    adoption = technology["adoption"]
    if (
        adoption["status"] != "observed"
        or adoption["metric_type"] != "residential_net_metering_customer_share"
        or len(adoption["curve"]) != 11
        or any(
            row["rate_pct"]
            != round(row["adopting_customers"] / row["residential_accounts"] * 100, 4)
            for row in adoption["curve"]
        )
    ):
        raise ValueError("technology adoption rate does not reconcile to adopting customers and accounts")
    if adoption["curve"][-1]["residential_accounts"] != record["market"]["customers"]:
        raise ValueError("technology adoption denominator does not match the market period")
    mainstreaming = adoption["mainstreaming"]
    first, last = adoption["curve"][-5], adoption["curve"][-1]
    annual_share_multiplier = (
        (last["adopting_customers"] / first["adopting_customers"]) ** (1 / 4)
        / (last["residential_accounts"] / first["residential_accounts"]) ** (1 / 4)
    )
    if (
        last["rate_pct"] <= 0
        or not math.isfinite(annual_share_multiplier)
        or (
            last["rate_pct"] < mainstreaming["threshold_pct"]
            and annual_share_multiplier <= 1
        )
    ):
        raise ValueError("mainstreaming scenario requires growing adoption share")
    years_to_threshold = (
        0
        if last["rate_pct"] >= mainstreaming["threshold_pct"]
        else math.ceil(
            math.log(mainstreaming["threshold_pct"] / last["rate_pct"])
            / math.log(annual_share_multiplier)
        )
    )
    scenario_year = last["year"] + years_to_threshold
    if (
        mainstreaming["observed_status"] != "not reached by 2024"
        or not mainstreaming["not_official_forecast"]
        or mainstreaming["scenario_year"] != scenario_year
    ):
        raise ValueError("technology mainstreaming scenario does not match the stated method")
    if not adoption["revenue_share_proxy"]["not_adoption_rate"]:
        raise ValueError("revenue share is not an adoption rate")
    if set(adoption["barriers"]) != {
        "complexity", "integration", "cost", "skills", "security/privacy", "change management"
    }:
        raise ValueError("technology adoption requires all six barrier checks")
    hype = technology["hype_cycle"]
    if hype["attribution"] != "analyst_judgment_not_gartner":
        raise ValueError("fixture hype placements are analyst judgments, not official Gartner positions")
    if len(hype["phases"]) != 5 or not 6 <= len(hype["technologies"]) <= 8:
        raise ValueError("hype analysis requires five phases and six to eight technologies")
    if any(
        not row.get("source_ids") or not row.get("phase_evidence") or row.get("confidence") not in {"low", "medium", "high"}
        for row in hype["technologies"]
    ):
        raise ValueError("hype placements require evidence")

    regulation = record["regulatory_analysis"]
    required_rule_fields = {
        "jurisdiction", "entities", "products", "conduct", "requirements", "enforcement", "penalties",
        "exceptions", "thresholds", "transitions", "authority", "status", "source_date", "version",
    }
    if any(not required_rule_fields <= set(rule) for rule in regulation["rules"]):
        raise ValueError("regulation record is missing applicability fields")
    status_fields = {"proposed", "comment", "passed", "effective", "enforced"}
    if any(set(rule["status"]) != status_fields for rule in regulation["rules"]):
        raise ValueError("regulation record requires all five status stages")
    rules = {row["name"]: row for row in regulation["rules"]}
    order_2222_status = rules["FERC Order No. 2222"]["status"]
    if order_2222_status != {
        "proposed": "historical",
        "comment": "historical",
        "passed": "final order issued 2020-09-17",
        "effective": "60 days after Federal Register publication",
        "enforced": "tariff compliance and implementation vary by RTO/ISO",
    }:
        raise ValueError("regulation status does not match controlling source")
    focal_rule = "FPL 2021 rate settlement reaffirmed in 2024"
    if focal_rule not in rules or "FL-PSC-2024-0078" not in rules[focal_rule]["source_ids"]:
        raise ValueError("focal regulation requires the controlling Florida PSC order")
    regions = {row["region"] for row in regulation["regional_implementations"]}
    if "ERCOT" not in regions:
        raise ValueError("regulation must preserve regional exceptions")
    unresolved = [row for row in regulation["version_conflicts"] if row["selected_version"] != "newer"]
    if unresolved:
        raise ValueError("regulation version conflict is unresolved")
    policy_types = {row["type"] for row in regulation["policy_checks"]}
    if policy_types != {"funding", "trade", "environmental", "industry"} or any(
        not row.get("source_ids") or not row.get("impact") for row in regulation["policy_checks"]
    ):
        raise ValueError("policy checks require sourced funding, trade, environmental and industry impacts")
    environmental_policy = next(
        row for row in regulation["policy_checks"] if row["type"] == "environmental"
    )
    if (
        environmental_policy["status"]
        != "2024_final_rule_with_repeal_at_final_rule_stage"
        or set(environmental_policy.get("status_history", {}))
        != {"proposed", "comment", "passed", "effective", "enforced", "repeal_stage"}
        or not {
            "EPA-POWER-PLANT-GHG-2024",
            "EPA-POWER-PLANT-GHG-CURRENT",
            "OMB-CPS-REPEAL-2026",
            "SCOTUS-WV-EPA-STAY-2024",
        }
        <= set(environmental_policy["source_ids"])
    ):
        raise ValueError("environmental policy status is incomplete")

    return {
        "customer": {
            "segmentation_views": len(segmentation),
            "attractiveness_factors": len(factors),
            "attractiveness_scores": {
                row["segment"]: (
                    sum(row["scores"].values())
                    if all(score is not None for score in row["scores"].values())
                    else None
                )
                for row in attractiveness["candidates"]
            },
            "attractiveness_ranking": [
                row["segment"]
                for row in sorted(
                    (
                        row
                        for row in attractiveness["candidates"]
                        if all(score is not None for score in row["scores"].values())
                    ),
                    key=lambda item: sum(item["scores"].values()),
                    reverse=True,
                )
            ],
            "journey_stages": journey,
            "annual_revenue_per_customer_usd": expected_revenue_per_customer,
            "economics_status": economics["payback_and_ratio_status"],
        },
        "technology": {
            "stack_layers": stack_layers,
            "applicability_checks": len(technology["applicability"]),
            "roadmap_windows": roadmap_windows,
            "hype_phases": len(hype["phases"]),
            "hype_technologies": len(hype["technologies"]),
            "adoption_status": adoption["status"],
            "adoption_rate_2024_pct": adoption["curve"][-1]["rate_pct"],
            "adoption_curve_points": len(adoption["curve"]),
            "mainstreaming_scenario_year": mainstreaming["scenario_year"],
        },
        "regulation": {
            "rules": len(regulation["rules"]),
            "focal_rule": focal_rule,
            "regional_implementations": len(regulation["regional_implementations"]),
            "version_conflicts_resolved": len(regulation["version_conflicts"]),
            "environmental_policy_status": environmental_policy["status"],
        },
    }


def analyze(record: dict) -> dict:
    market = record["market"]
    if market["currency"] != "USD nominal" or market["unit"] != "USD millions":
        raise ValueError("the fixture requires one nominal-USD revenue denominator")

    top_down = market["top_down_revenue_usd_m"]
    annual_revenue = market["bottom_up_annual_electricity_expenditure_usd"]
    bottom_up = market["bottom_up_consumer_units"] * annual_revenue / 1_000_000
    tam_gap = (bottom_up / top_down - 1) * 100
    eia_internal_check = (
        market["customers"]
        * (market["sales_million_kwh"] * 1_000_000 / market["customers"])
        * market["average_price_usd_per_kwh"]
        / 1_000_000
    )

    history = add_growth(record["history"])
    regional_history = aggregate_regions(record["state_history"], record["region_states"])
    if regional_history != record["regional_history"]:
        raise ValueError("regional_history does not reconcile to state_history")
    frameworks = validate_frameworks(record)
    customer_technology_regulation = validate_customer_technology_regulation(record)
    financials = financial_analysis(record)
    basis = record["forecast_basis"]
    begin_revenue_per_customer = (
        basis["begin_revenue_usd_m"] * 1_000_000 / basis["begin_customers"]
    )
    end_revenue_per_customer = (
        basis["end_revenue_usd_m"] * 1_000_000 / basis["end_customers"]
    )
    forecast = {}
    forecast_cagr = {}
    scenario_growth = {}
    for scenario, assumptions in record["forecast_assumptions"].items():
        annual_growth = (
            (1 + assumptions["customer_growth_pct"] / 100)
            * (1 + assumptions["revenue_per_customer_growth_pct"] / 100)
            - 1
        )
        scenario_growth[scenario] = annual_growth
        value = top_down
        rows = []
        for year in range(2025, 2031):
            value *= 1 + annual_growth
            rows.append({"year": year, "revenue_usd_m": round(value, 2), "yoy_pct": round(annual_growth * 100, 4)})
        forecast[scenario] = rows
        forecast_cagr[scenario] = cagr(top_down, rows[-1]["revenue_usd_m"], len(rows))

    extract = record["concentration_extract"]
    denominator_thousand = top_down * 1000
    top_10 = []
    for competitor in extract["top_10"]:
        share = competitor["revenue_usd_m"] / top_down * 100
        top_10.append(
            {
                **competitor,
                "share_2024_pct": round(share, 4),
                "share_change_2020_2024_pp": round(share - competitor["share_2020_pct"], 4),
                "revenue_cagr_2020_2024_pct": cagr(
                    competitor["revenue_2020_usd_m"], competitor["revenue_usd_m"], 4
                )["value_pct"],
                "positioning": positioning_scores(competitor, share),
            }
        )
    shares = [competitor["revenue_usd_m"] / top_down * 100 for competitor in extract["top_10"]]
    concentration = {
        "share_denominator_usd_m": top_down,
        "coverage_pct": round(extract["observed_revenue_thousand_usd"] / denominator_thousand * 100, 4),
        "competitor_count": extract["competitor_count"],
        "population_status": classify_competitor_population(
            extract["competitor_count"], extract["competitor_count"]
        ),
        "cr4_pct": round(sum(shares[:4]), 4),
        "cr8_pct": round(sum(shares[:8]), 4),
        "hhi_lower_bound": round(
            extract["sum_squared_revenue_thousand_usd"] / denominator_thousand**2 * 10_000,
            4,
        ),
        "top_10": top_10,
    }
    risk_strategy = validate_risk_strategy(record)

    regions = [
        {**row, "share_pct": round(row["revenue_usd_m"] / top_down * 100, 4)}
        for row in record["regions"]
    ]
    segments = [
        {**row, "share_pct": round(row["revenue_usd_m"] / top_down * 100, 4)}
        for row in record["ownership_segments"]
    ]
    sam = market["sam_service_area_revenue_usd_m"]
    return {
        "status": "reproduced",
        "market": {
            "currency": market["currency"],
            "top_down_tam_usd_m": top_down,
            "bottom_up_tam_raw_usd_m": round(bottom_up, 6),
            "bottom_up_tam_display_usd_m": round(bottom_up),
            "bottom_up_consumer_units": market["bottom_up_consumer_units"],
            "annual_electricity_expenditure_per_consumer_unit_usd": annual_revenue,
            "bottom_up_input_rounding_half_width_usd_m": round(
                market["bottom_up_consumer_units"] * 0.5 / 1_000_000, 2
            ),
            "tam_gap_raw_pct": round(tam_gap, 7),
            "tam_gap_display_pct": round(tam_gap, 2),
            "eia_volume_price_internal_check_usd_m": round(eia_internal_check, 2),
            "sam_usd_m": sam,
            "florida_geographic_opportunity_usd_m": market[
                "florida_geographic_opportunity_usd_m"
            ],
            "som_2030_usd_m": {
                scenario: round(
                    sam
                    * (1 + scenario_growth[scenario]) ** 6
                    * assumptions["attainable_share_pct"]
                    / 100,
                    2,
                )
                for scenario, assumptions in record["forecast_assumptions"].items()
            },
        },
        "worked_example": {
            "sam_usd_b": 25 * 0.40 * 0.60,
            "som_usd_m": {"conservative": 6000 * 0.05, "base": 6000 * 0.10, "optimistic": 6000 * 0.15},
        },
        "history": history,
        "history_cagr": cagr(history[0]["revenue_usd_m"], history[-1]["revenue_usd_m"], len(history) - 1),
        "forecast_basis": {
            **basis,
            "begin_revenue_per_customer_usd": round(begin_revenue_per_customer, 4),
            "end_revenue_per_customer_usd": round(end_revenue_per_customer, 4),
            "customer_cagr": cagr(
                basis["begin_customers"], basis["end_customers"], basis["intervals"]
            ),
            "revenue_per_customer_cagr": cagr(
                begin_revenue_per_customer,
                end_revenue_per_customer,
                basis["intervals"],
            ),
        },
        "forecast": forecast,
        "forecast_cagr": forecast_cagr,
        "regions": regions,
        "regional_series": dimension_series(
            regional_history, [row["name"] for row in record["regions"]], scenario_growth["base"]
        ),
        "deep_markets": record["deep_markets"],
        "deep_market_series": dimension_series(
            record["deep_market_history"],
            [row["state"] for row in record["deep_markets"]],
            scenario_growth["base"],
        ),
        "state_series": dimension_series(
            record["state_history"],
            sorted(key for key in record["state_history"][-1] if key != "year"),
            scenario_growth["base"],
        ),
        "service_series": dimension_series(
            record["service_history"],
            sorted(key for key in record["service_history"][-1] if key != "year"),
            scenario_growth["base"],
        ),
        "ownership_segments": segments,
        "ownership_series": dimension_series(
            record["ownership_history"],
            [row["name"] for row in record["ownership_segments"]],
            scenario_growth["base"],
        ),
        "concentration": concentration,
        "frameworks": frameworks,
        "customer_technology_regulation": customer_technology_regulation,
        "customer_economics_worked_cases": {
            "monthly": customer_unit_economics(1200, 200, "monthly", 0.75, 3601),
            "annual": customer_unit_economics(1200, 2400, "annual", 0.75, 3601),
            "equal_three": customer_unit_economics(1200, 2400, "annual", 0.75, 3600),
        },
        "customer_ltv_worked_cases": {
            "monthly": customer_economics_from_churn(12000, 10, 200, "monthly", 0.75, 0.05, "monthly"),
            "annual": customer_economics_from_churn(12000, 10, 2400, "annual", 0.75, 1 - 0.95**12, "annual"),
        },
        "financial_analysis": financials,
        "risk_strategy": risk_strategy,
        "driver_matrix": {"legend": record["driver_matrix_legend"], "entries": record["drivers"]},
        "forecast_linkage": record["forecast_linkage"],
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, default=Path(__file__).with_name("source-record.json"))
    args = parser.parse_args()
    print(json.dumps(analyze(json.loads(args.input.read_text(encoding="utf-8"))), indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
