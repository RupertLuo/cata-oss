#!/usr/bin/env python3
"""Validate finance-model arithmetic and fact/evidence traceability.

Boundary: standalone Skill deterministic validator. It recomputes declared
financial formulas and verifies source bindings; it does not create financial
assumptions, make investment judgments, or modify Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any


MODEL_SCHEMA = "catalyst.financial-model-map.v1"
REPORT_SCHEMA = "catalyst.financial-model-gate.v1"
CHART_MANIFEST_SCHEMA = "catalyst.chart-data-manifest.v1"
SUPPORTED_OPERATIONS = {
    "sum",
    "mean",
    "median",
    "moic",
    "irr",
    "difference",
    "ratio",
    "cagr",
    "balance",
    "discounted_sum",
    "present_value",
    "terminal_value_gordon",
    "dcf_per_share",
    "ev_to_equity",
    "per_share",
}
MAX_RELATIVE_TOLERANCE = Decimal("0.000001")
CALCULATION_EPSILON = Decimal("0.000000000001")
ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
DATE_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _decimal(value: Any, label: str, failures: list[str]) -> Decimal | None:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        failures.append(f"{label} must be numeric")
        return None
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        failures.append(f"{label} must be numeric")
        return None
    if not number.is_finite():
        failures.append(f"{label} must be finite")
        return None
    return number


def _json_number(value: Decimal | None) -> int | float | None:
    if value is None:
        return None
    if value == value.to_integral_value():
        return int(value)
    return float(value)


def _duplicates(values: list[str]) -> list[str]:
    seen: set[str] = set()
    duplicates: set[str] = set()
    for value in values:
        if value in seen:
            duplicates.add(value)
        seen.add(value)
    return sorted(duplicates)


def _string_list(value: Any) -> list[str] | None:
    if not isinstance(value, list) or not value:
        return None
    if any(not isinstance(item, str) or not item.strip() for item in value):
        return None
    return value


def _resolve_pointer(document: Any, pointer: Any) -> Any:
    if not isinstance(pointer, str) or not pointer.startswith("/"):
        raise ValueError("fact_value_path must be a JSON Pointer beginning with '/'")
    current = document
    for raw_token in pointer.split("/")[1:]:
        token = raw_token.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict):
            if token not in current:
                raise ValueError(f"fact_value_path token not found: {token}")
            current = current[token]
        elif isinstance(current, list):
            try:
                index = int(token)
                current = current[index]
            except (ValueError, IndexError) as exc:
                raise ValueError(f"invalid fact_value_path list token: {token}") from exc
        else:
            raise ValueError(f"fact_value_path cannot descend through: {token}")
    return current


def _resolve_chart_manifest_path(
    model_path: Path,
    model: Any,
    failures: list[str],
) -> Path | None:
    if not isinstance(model, dict) or model.get("chart_manifest_path") is None:
        return None
    relative = model.get("chart_manifest_path")
    if not isinstance(relative, str) or not relative.strip():
        failures.append("chart_manifest_path must be a non-empty project-relative path")
        return None
    declared = Path(relative)
    if declared.is_absolute():
        failures.append("chart_manifest_path must be project-relative")
        return None
    root = model_path.parent.resolve()
    resolved = (root / declared).resolve()
    try:
        resolved.relative_to(root)
    except ValueError:
        failures.append("chart_manifest_path escapes the model directory")
        return None
    return resolved


def _role_input(
    roles: Any,
    role: str,
    inputs: dict[str, dict[str, Any]],
    failures: list[str],
) -> Decimal | None:
    if not isinstance(roles, dict) or not isinstance(roles.get(role), str):
        failures.append(f"roles.{role} must name an input")
        return None
    input_id = roles[role]
    if input_id not in inputs:
        failures.append(f"roles.{role} references unknown input: {input_id}")
        return None
    return inputs[input_id]["value"]


def _sequence_values(
    input_ids: Any,
    inputs: dict[str, dict[str, Any]],
    failures: list[str],
    minimum: int,
    exact: int | None = None,
) -> list[Decimal] | None:
    ids = _string_list(input_ids)
    if ids is None:
        failures.append("input_ids must be a non-empty string list")
        return None
    if exact is not None and len(ids) != exact:
        failures.append(f"input_ids must contain exactly {exact} entries")
        return None
    if len(ids) < minimum:
        failures.append(f"input_ids must contain at least {minimum} entries")
        return None
    unknown = [input_id for input_id in ids if input_id not in inputs]
    if unknown:
        failures.append(f"input_ids reference unknown inputs: {sorted(set(unknown))}")
        return None
    return [inputs[input_id]["value"] for input_id in ids]


def _npv(
    cash_flows: list[Decimal],
    periods: list[int],
    rate: Decimal,
) -> Decimal:
    return sum(
        (
            cash_flow / ((Decimal(1) + rate) ** period)
            for cash_flow, period in zip(cash_flows, periods)
        ),
        Decimal(0),
    )


def _solve_conventional_irr(
    cash_flows: list[Decimal],
    periods: list[int],
    failures: list[str],
) -> Decimal | None:
    low = Decimal("-0.999999")
    high = Decimal("1")
    low_npv = _npv(cash_flows, periods, low)
    high_npv = _npv(cash_flows, periods, high)
    while low_npv * high_npv > 0 and high < Decimal("1000000000"):
        high = high * 2 + 1
        high_npv = _npv(cash_flows, periods, high)
    if low_npv * high_npv > 0:
        failures.append("irr root could not be bracketed")
        return None
    for _ in range(256):
        midpoint = (low + high) / 2
        midpoint_npv = _npv(cash_flows, periods, midpoint)
        if abs(midpoint_npv) <= CALCULATION_EPSILON:
            return midpoint
        if low_npv * midpoint_npv <= 0:
            high = midpoint
            high_npv = midpoint_npv
        else:
            low = midpoint
            low_npv = midpoint_npv
    return (low + high) / 2


def _compute_check(
    check: dict[str, Any],
    inputs: dict[str, dict[str, Any]],
    failures: list[str],
) -> tuple[Decimal | None, list[str]]:
    operation = check.get("operation")
    used: list[str] = []
    if operation == "sum":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=1)
        used = check.get("input_ids", []) if values is not None else []
        return (sum(values, Decimal(0)) if values is not None else None), used
    if operation == "mean":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=1)
        used = check.get("input_ids", []) if values is not None else []
        return (sum(values, Decimal(0)) / len(values) if values is not None else None), used
    if operation == "median":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=1)
        used = check.get("input_ids", []) if values is not None else []
        if values is None:
            return None, used
        ordered = sorted(values)
        midpoint = len(ordered) // 2
        if len(ordered) % 2:
            return ordered[midpoint], used
        return (ordered[midpoint - 1] + ordered[midpoint]) / 2, used
    if operation == "moic":
        groups = check.get("groups")
        if not isinstance(groups, dict):
            failures.append("groups must define investments and proceeds")
            return None, used
        investments = _sequence_values(groups.get("investments"), inputs, failures, minimum=1)
        proceeds = _sequence_values(groups.get("proceeds"), inputs, failures, minimum=1)
        if investments is None or proceeds is None:
            return None, used
        used = groups["investments"] + groups["proceeds"]
        if any(value >= 0 for value in investments):
            failures.append("moic investments must be negative cash flows")
            return None, used
        if any(value < 0 for value in proceeds):
            failures.append("moic proceeds must be non-negative cash flows")
            return None, used
        invested_capital = -sum(investments, Decimal(0))
        if invested_capital <= 0:
            failures.append("moic invested capital must be positive")
            return None, used
        return sum(proceeds, Decimal(0)) / invested_capital, used
    if operation == "irr":
        cash_flows = _sequence_values(check.get("input_ids"), inputs, failures, minimum=2)
        period_values = _sequence_values(
            check.get("period_input_ids"),
            inputs,
            failures,
            minimum=2,
        )
        periods = (
            [int(value) for value in period_values]
            if period_values is not None
            and all(value >= 0 and value == value.to_integral_value() for value in period_values)
            else None
        )
        valid_periods = periods is not None and periods[0] == 0 and periods == sorted(set(periods))
        if not valid_periods:
            failures.append("period_input_ids must resolve to whole years starting at 0 and strictly increasing")
        if cash_flows is None or period_values is None or not valid_periods:
            return None, used
        used = check["input_ids"] + check["period_input_ids"]
        if len(periods) != len(cash_flows):
            failures.append("period_input_ids must match cash-flow count")
            return None, used
        units = {inputs[input_id]["entry"].get("unit") for input_id in check["input_ids"]}
        currencies = {inputs[input_id]["entry"].get("currency") for input_id in check["input_ids"]}
        if len(units) != 1 or len(currencies) != 1:
            failures.append("irr cash flows must share currency and unit")
            return None, used
        if any(
            inputs[input_id]["entry"].get("unit") != "years"
            for input_id in check["period_input_ids"]
        ):
            failures.append("irr period inputs must use years")
            return None, used
        non_zero = [value for value in cash_flows if value != 0]
        if not non_zero or non_zero[0] >= 0 or non_zero[-1] <= 0:
            failures.append("irr requires an initial negative cash flow and final positive cash flow")
            return None, used
        signs = [value > 0 for value in non_zero]
        sign_changes = sum(left != right for left, right in zip(signs, signs[1:]))
        if sign_changes != 1:
            failures.append("irr requires exactly one cash-flow sign change")
            return None, used
        result = _solve_conventional_irr(cash_flows, periods, failures)
        return (result * 100 if result is not None else None), used
    if operation == "difference":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=2)
        used = check.get("input_ids", []) if values is not None else []
        if values is None:
            return None, used
        result = values[0]
        for value in values[1:]:
            result -= value
        return result, used
    if operation == "ratio":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=2, exact=2)
        used = check.get("input_ids", []) if values is not None else []
        if values is None:
            return None, used
        if values[1] == 0:
            failures.append("ratio denominator must not be zero")
            return None, used
        return values[0] / values[1], used
    if operation == "cagr":
        values = _sequence_values(check.get("input_ids"), inputs, failures, minimum=2, exact=2)
        used = check.get("input_ids", []) if values is not None else []
        periods = check.get("parameters", {}).get("periods") if isinstance(check.get("parameters"), dict) else None
        if isinstance(periods, bool) or not isinstance(periods, int) or periods <= 0:
            failures.append("parameters.periods must be a positive integer")
            return None, used
        if values is None:
            return None, used
        if values[0] <= 0 or values[1] < 0:
            failures.append("cagr requires a positive start and non-negative end")
            return None, used
        try:
            computed = math.pow(float(values[1] / values[0]), 1.0 / periods) - 1.0
        except (OverflowError, ValueError) as exc:
            failures.append(f"cagr could not be computed: {exc}")
            return None, used
        if not math.isfinite(computed):
            failures.append("cagr result must be finite")
            return None, used
        return Decimal(str(computed)), used
    if operation == "balance":
        groups = check.get("groups")
        if not isinstance(groups, dict):
            failures.append("groups must define sources and uses")
            return None, used
        source_values = _sequence_values(groups.get("sources"), inputs, failures, minimum=1)
        use_values = _sequence_values(groups.get("uses"), inputs, failures, minimum=1)
        if source_values is None or use_values is None:
            return None, used
        used = groups["sources"] + groups["uses"]
        return sum(source_values, Decimal(0)) - sum(use_values, Decimal(0)), used
    if operation == "discounted_sum":
        groups = check.get("groups")
        if not isinstance(groups, dict):
            failures.append("groups must define values")
            return None, used
        values = _sequence_values(groups.get("values"), inputs, failures, minimum=1)
        roles = check.get("roles")
        discount_rate = _role_input(roles, "discount_rate", inputs, failures)
        periods = (
            check.get("parameters", {}).get("periods")
            if isinstance(check.get("parameters"), dict)
            else None
        )
        valid_periods = (
            isinstance(periods, list)
            and periods
            and all(
                not isinstance(period, bool) and isinstance(period, int) and period > 0
                for period in periods
            )
            and periods == sorted(set(periods))
        )
        if not valid_periods:
            failures.append("parameters.periods must be a strictly increasing list of positive integers")
        if values is None or discount_rate is None or not valid_periods:
            return None, used
        value_ids = groups["values"]
        used = value_ids + [roles["discount_rate"]]
        if len(periods) != len(values):
            failures.append("parameters.periods must match values count")
            return None, used
        if inputs[roles["discount_rate"]]["entry"].get("unit") != "ratio":
            failures.append("discount_rate input unit must be ratio")
            return None, used
        if discount_rate <= -1:
            failures.append("discount_rate must be greater than -1")
            return None, used
        return sum(
            (
                value / ((Decimal(1) + discount_rate) ** period)
                for value, period in zip(values, periods)
            ),
            Decimal(0),
        ), used
    if operation == "present_value":
        roles = check.get("roles")
        value = _role_input(roles, "value", inputs, failures)
        discount_rate = _role_input(roles, "discount_rate", inputs, failures)
        periods = (
            check.get("parameters", {}).get("periods")
            if isinstance(check.get("parameters"), dict)
            else None
        )
        if isinstance(periods, bool) or not isinstance(periods, int) or periods <= 0:
            failures.append("parameters.periods must be a positive integer")
        if value is None or discount_rate is None or not isinstance(periods, int) or periods <= 0:
            return None, used
        used = [roles["value"], roles["discount_rate"]]
        if inputs[roles["discount_rate"]]["entry"].get("unit") != "ratio":
            failures.append("discount_rate input unit must be ratio")
            return None, used
        if discount_rate <= -1:
            failures.append("discount_rate must be greater than -1")
            return None, used
        return value / ((Decimal(1) + discount_rate) ** periods), used
    if operation == "terminal_value_gordon":
        roles = check.get("roles")
        cash_flow = _role_input(roles, "cash_flow", inputs, failures)
        discount_rate = _role_input(roles, "discount_rate", inputs, failures)
        growth_rate = _role_input(roles, "growth_rate", inputs, failures)
        if cash_flow is None or discount_rate is None or growth_rate is None:
            return None, used
        used = [roles["cash_flow"], roles["discount_rate"], roles["growth_rate"]]
        for role in ("discount_rate", "growth_rate"):
            if inputs[roles[role]]["entry"].get("unit") != "ratio":
                failures.append(f"{role} input unit must be ratio")
        if any(inputs[roles[role]]["entry"].get("unit") != "ratio" for role in ("discount_rate", "growth_rate")):
            return None, used
        if cash_flow <= 0:
            failures.append("terminal cash_flow must be positive")
            return None, used
        if discount_rate <= growth_rate:
            failures.append("discount_rate must be greater than growth_rate")
            return None, used
        if growth_rate <= -1:
            failures.append("growth_rate must be greater than -1")
            return None, used
        return cash_flow * (Decimal(1) + growth_rate) / (discount_rate - growth_rate), used
    if operation == "dcf_per_share":
        groups = check.get("groups")
        if not isinstance(groups, dict):
            failures.append("groups must define forecast_cash_flows")
            return None, used
        cash_flows = _sequence_values(
            groups.get("forecast_cash_flows"),
            inputs,
            failures,
            minimum=1,
        )
        roles = check.get("roles")
        role_names = [
            "discount_rate",
            "growth_rate",
            "debt",
            "cash",
            "non_controlling_interest",
            "investments",
            "diluted_shares",
        ]
        values = {role: _role_input(roles, role, inputs, failures) for role in role_names}
        periods = (
            check.get("parameters", {}).get("periods")
            if isinstance(check.get("parameters"), dict)
            else None
        )
        valid_periods = (
            isinstance(periods, list)
            and periods
            and all(
                not isinstance(period, bool) and isinstance(period, int) and period > 0
                for period in periods
            )
            and periods == sorted(set(periods))
        )
        if not valid_periods:
            failures.append("parameters.periods must be a strictly increasing list of positive integers")
        if cash_flows is None or any(value is None for value in values.values()) or not valid_periods:
            return None, used
        forecast_ids = groups["forecast_cash_flows"]
        used = forecast_ids + [roles[role] for role in role_names]
        if len(periods) != len(cash_flows):
            failures.append("parameters.periods must match forecast_cash_flows count")
            return None, used
        discount_rate = values["discount_rate"]
        growth_rate = values["growth_rate"]
        diluted_shares = values["diluted_shares"]
        monetary_ids = forecast_ids + [
            roles["debt"],
            roles["cash"],
            roles["non_controlling_interest"],
            roles["investments"],
        ]
        monetary_units = {inputs[input_id]["entry"].get("unit") for input_id in monetary_ids}
        monetary_currencies = {
            inputs[input_id]["entry"].get("currency") for input_id in monetary_ids
        }
        if len(monetary_units) != 1 or len(monetary_currencies) != 1:
            failures.append("forecast cash flows and equity bridge inputs must share currency and unit")
            return None, used
        for role in ("discount_rate", "growth_rate"):
            if inputs[roles[role]]["entry"].get("unit") != "ratio":
                failures.append(f"{role} input unit must be ratio")
        if any(inputs[roles[role]]["entry"].get("unit") != "ratio" for role in ("discount_rate", "growth_rate")):
            return None, used
        if inputs[roles["diluted_shares"]]["entry"].get("unit") != "million shares":
            failures.append("diluted_shares input unit must be million shares")
            return None, used
        if any(
            values[role] < 0
            for role in ("debt", "cash", "non_controlling_interest", "investments")
        ):
            failures.append("equity bridge inputs must use non-negative magnitudes")
            return None, used
        if discount_rate <= growth_rate:
            failures.append("discount_rate must be greater than growth_rate")
            return None, used
        if discount_rate <= -1 or growth_rate <= -1:
            failures.append("discount_rate and growth_rate must be greater than -1")
            return None, used
        if diluted_shares <= 0:
            failures.append("diluted_shares must be positive")
            return None, used
        forecast_present_value = sum(
            (
                cash_flow / ((Decimal(1) + discount_rate) ** period)
                for cash_flow, period in zip(cash_flows, periods)
            ),
            Decimal(0),
        )
        terminal_value = (
            cash_flows[-1]
            * (Decimal(1) + growth_rate)
            / (discount_rate - growth_rate)
        )
        terminal_present_value = terminal_value / (
            (Decimal(1) + discount_rate) ** periods[-1]
        )
        enterprise_value = forecast_present_value + terminal_present_value
        equity_value = (
            enterprise_value
            - values["debt"]
            + values["cash"]
            - values["non_controlling_interest"]
            + values["investments"]
        )
        return equity_value / diluted_shares, used
    if operation == "ev_to_equity":
        roles = check.get("roles")
        role_names = ["enterprise_value", "debt", "cash", "non_controlling_interest", "investments"]
        values = {role: _role_input(roles, role, inputs, failures) for role in role_names}
        if any(value is None for value in values.values()):
            return None, used
        used = [roles[role] for role in role_names]
        return (
            values["enterprise_value"]
            - values["debt"]
            + values["cash"]
            - values["non_controlling_interest"]
            + values["investments"]
        ), used
    if operation == "per_share":
        roles = check.get("roles")
        equity_value = _role_input(roles, "equity_value", inputs, failures)
        diluted_shares = _role_input(roles, "diluted_shares", inputs, failures)
        if equity_value is None or diluted_shares is None:
            return None, used
        used = [roles["equity_value"], roles["diluted_shares"]]
        if diluted_shares == 0:
            failures.append("diluted_shares must not be zero")
            return None, used
        return equity_value / diluted_shares, used
    failures.append(f"unsupported operation: {operation}")
    return None, used


def _calculation_trace(
    check: dict[str, Any],
    inputs: dict[str, dict[str, Any]],
    recomputed: Decimal | None,
) -> dict[str, Any] | None:
    if recomputed is None:
        return None
    operation = check.get("operation")
    roles = check.get("roles")
    if operation == "present_value" and isinstance(roles, dict):
        value = inputs[roles["value"]]["value"]
        discount_rate = inputs[roles["discount_rate"]]["value"]
        periods = check["parameters"]["periods"]
        return {
            "value": _json_number(value),
            "discount_rate": _json_number(discount_rate),
            "periods": periods,
            "present_value": _json_number(recomputed),
        }
    if operation == "discounted_sum" and isinstance(roles, dict):
        value_ids = check["groups"]["values"]
        periods = check["parameters"]["periods"]
        discount_rate = inputs[roles["discount_rate"]]["value"]
        discounted_values = []
        for input_id, period in zip(value_ids, periods):
            value = inputs[input_id]["value"]
            discounted_values.append(
                {
                    "input_id": input_id,
                    "period": period,
                    "value": _json_number(value),
                    "present_value": _json_number(
                        value / ((Decimal(1) + discount_rate) ** period)
                    ),
                }
            )
        return {
            "discount_rate": _json_number(discount_rate),
            "discounted_values": discounted_values,
            "present_value": _json_number(recomputed),
        }
    if operation == "terminal_value_gordon" and isinstance(roles, dict):
        cash_flow = inputs[roles["cash_flow"]]["value"]
        discount_rate = inputs[roles["discount_rate"]]["value"]
        growth_rate = inputs[roles["growth_rate"]]["value"]
        return {
            "terminal_cash_flow": _json_number(cash_flow),
            "discount_rate": _json_number(discount_rate),
            "growth_rate": _json_number(growth_rate),
            "terminal_value": _json_number(recomputed),
        }
    if operation == "moic":
        investment_ids = check["groups"]["investments"]
        proceed_ids = check["groups"]["proceeds"]
        invested_capital = -sum(
            (inputs[input_id]["value"] for input_id in investment_ids),
            Decimal(0),
        )
        total_proceeds = sum(
            (inputs[input_id]["value"] for input_id in proceed_ids),
            Decimal(0),
        )
        return {
            "investment_input_ids": investment_ids,
            "proceed_input_ids": proceed_ids,
            "invested_capital": _json_number(invested_capital),
            "total_proceeds": _json_number(total_proceeds),
            "moic": _json_number(recomputed),
        }
    if operation == "irr":
        input_ids = check["input_ids"]
        period_input_ids = check["period_input_ids"]
        periods = [int(inputs[input_id]["value"]) for input_id in period_input_ids]
        cash_flows = [inputs[input_id]["value"] for input_id in input_ids]
        annual_irr_ratio = recomputed / 100
        return {
            "cash_flows": [
                {
                    "input_id": input_id,
                    "period_input_id": period_input_id,
                    "period": period,
                    "cash_flow": _json_number(cash_flow),
                }
                for input_id, period_input_id, period, cash_flow in zip(
                    input_ids,
                    period_input_ids,
                    periods,
                    cash_flows,
                )
            ],
            "annual_irr_ratio": _json_number(annual_irr_ratio),
            "annual_irr_percent": _json_number(recomputed),
            "npv_at_irr": _json_number(_npv(cash_flows, periods, annual_irr_ratio)),
        }
    if operation == "dcf_per_share" and isinstance(roles, dict):
        forecast_ids = check["groups"]["forecast_cash_flows"]
        periods = check["parameters"]["periods"]
        cash_flows = [inputs[input_id]["value"] for input_id in forecast_ids]
        discount_rate = inputs[roles["discount_rate"]]["value"]
        growth_rate = inputs[roles["growth_rate"]]["value"]
        forecast = []
        forecast_present_value = Decimal(0)
        for input_id, cash_flow, period in zip(forecast_ids, cash_flows, periods):
            present_value = cash_flow / ((Decimal(1) + discount_rate) ** period)
            forecast_present_value += present_value
            forecast.append(
                {
                    "input_id": input_id,
                    "period": period,
                    "cash_flow": _json_number(cash_flow),
                    "present_value": _json_number(present_value),
                }
            )
        terminal_value = (
            cash_flows[-1]
            * (Decimal(1) + growth_rate)
            / (discount_rate - growth_rate)
        )
        terminal_present_value = terminal_value / (
            (Decimal(1) + discount_rate) ** periods[-1]
        )
        enterprise_value = forecast_present_value + terminal_present_value
        debt = inputs[roles["debt"]]["value"]
        cash = inputs[roles["cash"]]["value"]
        non_controlling_interest = inputs[roles["non_controlling_interest"]]["value"]
        investments = inputs[roles["investments"]]["value"]
        diluted_shares = inputs[roles["diluted_shares"]]["value"]
        equity_value = (
            enterprise_value
            - debt
            + cash
            - non_controlling_interest
            + investments
        )
        return {
            "forecast": forecast,
            "forecast_present_value": _json_number(forecast_present_value),
            "terminal_cash_flow": _json_number(cash_flows[-1]),
            "discount_rate": _json_number(discount_rate),
            "growth_rate": _json_number(growth_rate),
            "terminal_value": _json_number(terminal_value),
            "terminal_present_value": _json_number(terminal_present_value),
            "enterprise_value": _json_number(enterprise_value),
            "equity_bridge": {
                "debt": _json_number(debt),
                "cash": _json_number(cash),
                "non_controlling_interest": _json_number(non_controlling_interest),
                "investments": _json_number(investments),
                "equity_value": _json_number(equity_value),
            },
            "diluted_shares": _json_number(diluted_shares),
            "per_share": _json_number(recomputed),
        }
    return None


def _validate_chart_bindings(
    chart_entries: Any,
    chart_manifest: Any,
    inputs: dict[str, dict[str, Any]],
    checks: dict[str, dict[str, Any]],
    failures: list[str],
    used_inputs: set[str],
) -> list[dict[str, Any]]:
    if chart_entries is None:
        return []
    if not isinstance(chart_entries, list) or not chart_entries:
        failures.append("chart_bindings must be a non-empty list when declared")
        return []
    if not isinstance(chart_manifest, dict):
        failures.append("chart_bindings require a chart data manifest")
        return []
    if chart_manifest.get("schema") != CHART_MANIFEST_SCHEMA:
        failures.append(f"chart data manifest schema must be {CHART_MANIFEST_SCHEMA}")
    rendered_entries = chart_manifest.get("charts")
    if not isinstance(rendered_entries, list) or not rendered_entries:
        failures.append("chart data manifest must contain a non-empty charts list")
        rendered_entries = []
    rendered_by_id = {
        item.get("chart_id"): item
        for item in rendered_entries
        if isinstance(item, dict) and isinstance(item.get("chart_id"), str)
    }
    chart_ids = [
        item.get("chart_id")
        for item in chart_entries
        if isinstance(item, dict) and isinstance(item.get("chart_id"), str)
    ]
    for duplicate in _duplicates(chart_ids):
        failures.append(f"duplicate chart_id: {duplicate}")
    rendered_ids = [
        item.get("chart_id")
        for item in rendered_entries
        if isinstance(item, dict) and isinstance(item.get("chart_id"), str)
    ]
    for duplicate in _duplicates(rendered_ids):
        failures.append(f"duplicate rendered chart_id: {duplicate}")
    if set(chart_ids) != set(rendered_ids):
        failures.append(
            f"chart binding IDs do not match rendered chart IDs: "
            f"bindings={sorted(set(chart_ids))}, rendered={sorted(set(rendered_ids))}"
        )
    results: list[dict[str, Any]] = []
    for index, chart in enumerate(chart_entries):
        local: list[str] = []
        if not isinstance(chart, dict):
            failures.append(f"chart_binding[{index}] must be an object")
            continue
        chart_id = chart.get("chart_id")
        if not isinstance(chart_id, str) or not ID_PATTERN.fullmatch(chart_id):
            local.append("chart_id must be a stable identifier")
            chart_id = f"chart_binding[{index}]"
        rendered = rendered_by_id.get(chart_id)
        if not isinstance(rendered, dict):
            local.append(f"rendered chart is missing: {chart_id}")
            rendered = {}
        chart_type = chart.get("chart_type")
        if not isinstance(chart_type, str) or not chart_type.strip():
            local.append("chart_type must be a non-empty string")
        period = chart.get("period")
        basis = chart.get("basis")
        if not isinstance(period, str) or not period.strip():
            local.append("period must be a non-empty string")
        if not isinstance(basis, str) or not basis.strip():
            local.append("basis must be a non-empty string")
        for field_name, expected_value in (
            ("chart_type", chart_type),
            ("period", period),
            ("basis", basis),
        ):
            if rendered.get(field_name) != expected_value:
                local.append(f"rendered chart {field_name} does not match binding")
        category_ids = _string_list(chart.get("category_ids"))
        category_labels = _string_list(chart.get("category_labels"))
        if category_ids is None:
            local.append("category_ids must be a non-empty string list")
            category_ids = []
        if category_labels is None:
            local.append("category_labels must be a non-empty string list")
            category_labels = []
        if len(category_ids) != len(category_labels):
            local.append("category_ids and category_labels must have equal length")
        if _duplicates(category_ids):
            local.append(f"duplicate chart category IDs: {_duplicates(category_ids)}")
        if _duplicates(category_labels):
            local.append(f"duplicate chart category labels: {_duplicates(category_labels)}")
        if rendered.get("category_ids") != category_ids:
            local.append("rendered chart category_ids do not match binding order")
        if rendered.get("category_labels") != category_labels:
            local.append("rendered chart category_labels do not match binding order")

        series_entries = chart.get("series")
        if not isinstance(series_entries, list) or not series_entries:
            local.append("series must be a non-empty list")
            series_entries = []
        series_ids = [
            item.get("series_id")
            for item in series_entries
            if isinstance(item, dict) and isinstance(item.get("series_id"), str)
        ]
        if _duplicates(series_ids):
            local.append(f"duplicate chart series IDs: {_duplicates(series_ids)}")
        rendered_series_entries = rendered.get("series")
        if not isinstance(rendered_series_entries, list):
            local.append("rendered chart series must be a list")
            rendered_series_entries = []
        rendered_series_by_id = {
            item.get("series_id"): item
            for item in rendered_series_entries
            if isinstance(item, dict) and isinstance(item.get("series_id"), str)
        }
        rendered_series_ids = [
            item.get("series_id")
            for item in rendered_series_entries
            if isinstance(item, dict) and isinstance(item.get("series_id"), str)
        ]
        if _duplicates(rendered_series_ids):
            local.append(f"duplicate rendered chart series IDs: {_duplicates(rendered_series_ids)}")
        if set(series_ids) != set(rendered_series_ids):
            local.append("rendered chart series IDs do not match bindings")
        roles: list[str] = []
        series_results: list[dict[str, Any]] = []
        chart_fact_ids: set[str] = set()
        chart_source_ids: set[str] = set()
        for series_index, series in enumerate(series_entries):
            series_local: list[str] = []
            if not isinstance(series, dict):
                local.append(f"series[{series_index}] must be an object")
                continue
            series_id = series.get("series_id")
            role = series.get("role")
            metric_id = series.get("metric_id")
            unit = series.get("unit")
            if not isinstance(series_id, str) or not ID_PATTERN.fullmatch(series_id):
                series_local.append("series_id must be a stable identifier")
                series_id = f"series[{series_index}]"
            if not isinstance(role, str) or not role.strip():
                series_local.append("role must be a non-empty string")
            else:
                roles.append(role)
            for field_name, field_value in (("metric_id", metric_id), ("unit", unit)):
                if not isinstance(field_value, str) or not field_value.strip():
                    series_local.append(f"{field_name} must be a non-empty string")
            rendered_series = rendered_series_by_id.get(series_id)
            if not isinstance(rendered_series, dict):
                series_local.append(f"rendered series is missing: {series_id}")
                rendered_series = {}
            for field_name, expected_value in (
                ("role", role),
                ("metric_id", metric_id),
                ("unit", unit),
            ):
                if rendered_series.get(field_name) != expected_value:
                    series_local.append(f"rendered series {field_name} does not match binding")
            declared_input_ids = series.get("input_ids")
            declared_check_ids = series.get("check_ids")
            input_ids = _string_list(declared_input_ids) if declared_input_ids is not None else None
            check_ids = _string_list(declared_check_ids) if declared_check_ids is not None else None
            rendered_values = rendered_series.get("values")
            if (input_ids is None) == (check_ids is None):
                series_local.append("series must declare exactly one of input_ids or check_ids")
            value_ids = input_ids or check_ids or []
            if not isinstance(rendered_values, list):
                series_local.append("rendered series values must be a list")
                rendered_values = []
            if len(value_ids) != len(category_ids) or len(rendered_values) != len(category_ids):
                series_local.append("series data IDs and rendered values must match category count")
            decimals = series.get("display_decimals")
            if isinstance(decimals, bool) or not isinstance(decimals, int) or not 0 <= decimals <= 8:
                series_local.append("display_decimals must be an integer from 0 to 8")
                decimals = 0
            if rendered_series.get("display_decimals") != decimals:
                series_local.append("rendered series display_decimals does not match binding")
            rounding_step = Decimal(1).scaleb(-decimals)
            reconciled: list[dict[str, Any]] = []
            for item_index, input_id in enumerate(input_ids or []):
                if input_id not in inputs:
                    series_local.append(f"input_ids reference unknown input: {input_id}")
                    continue
                used_inputs.add(input_id)
                entry = inputs[input_id]["entry"]
                if item_index < len(category_ids):
                    if entry.get("entity_id") != category_ids[item_index]:
                        series_local.append(
                            f"input {input_id} entity_id does not match category {category_ids[item_index]}"
                        )
                    if entry.get("entity_label") != category_labels[item_index]:
                        series_local.append(
                            f"input {input_id} entity_label does not match category label {category_labels[item_index]}"
                        )
                for field_name, expected_value in (
                    ("metric_id", metric_id),
                    ("unit", unit),
                    ("period", period),
                    ("basis", basis),
                ):
                    if entry.get(field_name) != expected_value:
                        series_local.append(
                            f"input {input_id} {field_name} does not match chart series"
                        )
                fact_id = entry.get("fact_id")
                if isinstance(fact_id, str):
                    chart_fact_ids.add(fact_id)
                for source_id in entry.get("source_ids", []):
                    if isinstance(source_id, str):
                        chart_source_ids.add(source_id)
                displayed = None
                if item_index < len(rendered_values):
                    displayed = _decimal(
                        rendered_values[item_index],
                        f"chart {chart_id} series {series_id} values[{item_index}]",
                        series_local,
                    )
                expected_display = inputs[input_id]["value"].quantize(
                    rounding_step,
                    rounding=ROUND_HALF_UP,
                )
                if displayed is not None and displayed != expected_display:
                    series_local.append(
                        f"displayed value {displayed} does not match input {input_id} value {expected_display}"
                    )
                reconciled.append(
                    {
                        "input_id": input_id,
                        "entity_id": entry.get("entity_id"),
                        "fact_id": fact_id,
                        "expected_display": _json_number(expected_display),
                        "displayed": _json_number(displayed),
                    }
                )
            for item_index, check_id in enumerate(check_ids or []):
                if check_id not in checks:
                    series_local.append(f"check_ids reference unknown check: {check_id}")
                    continue
                check_result = checks[check_id]
                if check_result.get("status") != "passed":
                    series_local.append(f"check {check_id} must pass before chart binding")
                result_metadata = check_result.get("result_metadata")
                if not isinstance(result_metadata, dict):
                    series_local.append(f"check {check_id} must declare result metadata")
                    result_metadata = {}
                for field_name, expected_value in (
                    ("metric_id", metric_id),
                    ("unit", unit),
                    ("period", period),
                    ("basis", basis),
                ):
                    if result_metadata.get(field_name) != expected_value:
                        series_local.append(
                            f"check {check_id} result {field_name} does not match chart series"
                        )
                if check_result.get("chart_series_id") != series_id:
                    series_local.append(f"check {check_id} chart_series_id does not match series")
                if item_index < len(category_ids) and check_result.get("chart_category_id") != category_ids[item_index]:
                    series_local.append(f"check {check_id} chart_category_id does not match category")
                if check_result.get("display_decimals") != decimals:
                    series_local.append(f"check {check_id} display_decimals does not match series")
                for entry in check_result.get("inputs", []):
                    if not isinstance(entry, dict):
                        continue
                    bound_input_id = entry.get("input_id")
                    if isinstance(bound_input_id, str):
                        used_inputs.add(bound_input_id)
                    fact_id = entry.get("fact_id")
                    if isinstance(fact_id, str):
                        chart_fact_ids.add(fact_id)
                    for source_id in entry.get("source_ids", []):
                        if isinstance(source_id, str):
                            chart_source_ids.add(source_id)
                expected_display = _decimal(
                    check_result.get("recomputed_display"),
                    f"check {check_id}.recomputed_display",
                    series_local,
                )
                displayed = None
                if item_index < len(rendered_values):
                    displayed = _decimal(
                        rendered_values[item_index],
                        f"chart {chart_id} series {series_id} values[{item_index}]",
                        series_local,
                    )
                if displayed is not None and expected_display is not None and displayed != expected_display:
                    series_local.append(
                        f"displayed value {displayed} does not match check {check_id} value {expected_display}"
                    )
                reconciled.append(
                    {
                        "check_id": check_id,
                        "chart_category_id": check_result.get("chart_category_id"),
                        "expected_display": _json_number(expected_display),
                        "displayed": _json_number(displayed),
                    }
                )
            local.extend(f"series {series_id}: {item}" for item in series_local)
            series_results.append(
                {
                    "series_id": series_id,
                    "role": role,
                    "metric_id": metric_id,
                    "unit": unit,
                    "status": "passed" if not series_local else "failed",
                    "values": reconciled,
                    "failures": series_local,
                }
            )
        if chart_type == "bubble":
            if _duplicates(roles) or set(roles) != {"x", "y", "size"}:
                local.append("bubble chart must declare exactly x, y, and size series roles")
        if chart_type == "heatmap" and set(roles) != {"row"}:
            local.append("heatmap chart series must use the row role")
        source_range = chart.get("source_range")
        if not isinstance(source_range, dict):
            local.append("source_range must declare fact_ids and source_ids")
        else:
            declared_facts = _string_list(source_range.get("fact_ids"))
            declared_sources = _string_list(source_range.get("source_ids"))
            if declared_facts is None or set(declared_facts) != chart_fact_ids:
                local.append(
                    f"source_range.fact_ids do not match chart data: expected {sorted(chart_fact_ids)}"
                )
            if declared_sources is None or set(declared_sources) != chart_source_ids:
                local.append(
                    f"source_range.source_ids do not match chart data: expected {sorted(chart_source_ids)}"
                )
        result = {
            "chart_id": chart_id,
            "chart_type": chart_type,
            "period": period,
            "basis": basis,
            "category_ids": category_ids,
            "category_labels": category_labels,
            "series": series_results,
            "source_fact_ids": sorted(chart_fact_ids),
            "source_ids": sorted(chart_source_ids),
            "source_range": chart.get("source_range"),
            "status": "passed" if not local else "failed",
            "failures": local,
        }
        results.append(result)
        failures.extend(f"chart {chart_id}: {item}" for item in local)
    return results


def validate(
    model: Any,
    facts_document: Any,
    evidence_document: Any,
    chart_manifest: Any = None,
) -> dict[str, Any]:
    failures: list[str] = []
    if not isinstance(model, dict):
        return {"schema": REPORT_SCHEMA, "status": "failed", "failures": ["model must be an object"], "checks": []}
    if model.get("schema") != MODEL_SCHEMA:
        failures.append(f"model.schema must be {MODEL_SCHEMA}")
    if model.get("chart_bindings") is not None:
        if not isinstance(model.get("chart_manifest_path"), str) or not model["chart_manifest_path"].strip():
            failures.append("chart_bindings require chart_manifest_path")
    model_id = model.get("model_id")
    if not isinstance(model_id, str) or not ID_PATTERN.fullmatch(model_id):
        failures.append("model_id must be a stable identifier")
    if not isinstance(model.get("as_of_date"), str) or not DATE_PATTERN.fullmatch(model["as_of_date"]):
        failures.append("as_of_date must use YYYY-MM-DD")
    for field in ("currency", "unit"):
        if not isinstance(model.get(field), str) or not model[field].strip():
            failures.append(f"{field} must be a non-empty string")
    source = model.get("model_source")
    if not isinstance(source, dict) or not isinstance(source.get("location"), str) or not source["location"].strip():
        failures.append("model_source.location must be a non-empty string")
    if not isinstance(source, dict) or not isinstance(source.get("refreshed_at"), str) or "T" not in source["refreshed_at"]:
        failures.append("model_source.refreshed_at must be an ISO 8601 date-time")
    required_signs = {
        "debt": "positive_deduction",
        "cash": "positive_addition",
        "non_controlling_interest": "positive_deduction",
        "investments": "positive_addition",
    }
    sign_convention = model.get("sign_convention")
    if not isinstance(sign_convention, dict):
        failures.append("sign_convention must declare EV-to-equity treatment")
    else:
        for item, expected_sign in required_signs.items():
            if sign_convention.get(item) != expected_sign:
                failures.append(f"sign_convention.{item} must be {expected_sign}")

    facts_list = facts_document.get("facts") if isinstance(facts_document, dict) else None
    evidence_sources = evidence_document.get("sources") if isinstance(evidence_document, dict) else None
    evidence_mappings = evidence_document.get("mappings") if isinstance(evidence_document, dict) else None
    if not isinstance(facts_list, list):
        failures.append("facts.json must contain a facts list")
        facts_list = []
    if not isinstance(evidence_sources, list):
        failures.append("evidence_map.json must contain a sources list")
        evidence_sources = []
    if not isinstance(evidence_mappings, list):
        failures.append("evidence_map.json must contain a mappings list")
        evidence_mappings = []

    fact_ids = [item.get("id") for item in facts_list if isinstance(item, dict) and isinstance(item.get("id"), str)]
    source_ids = [item.get("source_id") for item in evidence_sources if isinstance(item, dict) and isinstance(item.get("source_id"), str)]
    for duplicate in _duplicates(fact_ids):
        failures.append(f"duplicate fact id: {duplicate}")
    for duplicate in _duplicates(source_ids):
        failures.append(f"duplicate evidence source id: {duplicate}")
    facts = {item["id"]: item for item in facts_list if isinstance(item, dict) and isinstance(item.get("id"), str)}
    sources = set(source_ids)
    mappings = {
        (item.get("fact_id"), item.get("source_id"))
        for item in evidence_mappings
        if isinstance(item, dict)
    }
    model_source_ids = _string_list(source.get("source_ids")) if isinstance(source, dict) else None
    if model_source_ids is None:
        failures.append("model_source.source_ids must be a non-empty string list")
    else:
        for source_id in model_source_ids:
            if source_id not in sources:
                failures.append(f"model_source references missing evidence source: {source_id}")

    input_entries = model.get("inputs")
    if not isinstance(input_entries, list) or not input_entries:
        failures.append("inputs must be a non-empty list")
        input_entries = []
    declared_input_ids = [item.get("input_id") for item in input_entries if isinstance(item, dict) and isinstance(item.get("input_id"), str)]
    for duplicate in _duplicates(declared_input_ids):
        failures.append(f"duplicate input_id: {duplicate}")
    inputs: dict[str, dict[str, Any]] = {}
    input_results: list[dict[str, Any]] = []
    for index, entry in enumerate(input_entries):
        local: list[str] = []
        if not isinstance(entry, dict):
            failures.append(f"input[{index}] must be an object")
            continue
        input_id = entry.get("input_id")
        if not isinstance(input_id, str) or not ID_PATTERN.fullmatch(input_id):
            local.append("input_id must be a stable identifier")
            input_id = f"input[{index}]"
        value = _decimal(entry.get("value"), f"input {input_id}.value", local)
        fact_id = entry.get("fact_id")
        if not isinstance(fact_id, str) or fact_id not in facts:
            local.append(f"unknown fact_id: {fact_id}")
            fact = None
        else:
            fact = facts[fact_id]
            status = fact.get("status")
            if status == "qualified":
                if not isinstance(entry.get("qualification"), str) or not entry["qualification"].strip():
                    local.append("qualified fact requires a visible qualification")
            elif status != "verified":
                local.append(f"fact status is not usable: {status}")
        bound_sources = _string_list(entry.get("source_ids"))
        if bound_sources is None:
            local.append("source_ids must be a non-empty string list")
            bound_sources = []
        for source_id in bound_sources:
            if source_id not in sources:
                local.append(f"missing evidence source: {source_id}")
            if isinstance(fact_id, str) and (fact_id, source_id) not in mappings:
                local.append(f"missing evidence mapping: {fact_id} -> {source_id}")
        if fact is not None and isinstance(fact.get("source_id"), str) and fact["source_id"] not in bound_sources:
            local.append(f"fact source_id is not bound by input: {fact['source_id']}")
        if fact is not None:
            try:
                fact_value = _resolve_pointer(fact, entry.get("fact_value_path"))
                fact_number = _decimal(fact_value, f"fact {fact_id} bound value", local)
                if value is not None and fact_number is not None and abs(value - fact_number) > CALCULATION_EPSILON:
                    local.append(f"input value does not match fact value: {value} != {fact_number}")
            except ValueError as exc:
                local.append(str(exc))
            for field in ("currency", "unit", "period"):
                if field not in entry or not isinstance(entry.get(field), str) or not entry[field].strip():
                    local.append(f"{field} must be a non-empty string")
                else:
                    fact_field = fact.get(field)
                    if field == "period" and entry.get("fact_period_path") is not None:
                        try:
                            fact_field = _resolve_pointer(fact, entry.get("fact_period_path"))
                        except ValueError as exc:
                            local.append(str(exc).replace("fact_value_path", "fact_period_path"))
                    if fact_field is not None and entry[field] != fact_field:
                        local.append(f"{field} does not match fact {fact_id}")
        result = {
            "input_id": input_id,
            "fact_id": fact_id,
            "source_ids": bound_sources,
            "value": _json_number(value),
            "entity_id": entry.get("entity_id"),
            "entity_label": entry.get("entity_label"),
            "metric_id": entry.get("metric_id"),
            "currency": entry.get("currency"),
            "unit": entry.get("unit"),
            "period": entry.get("period"),
            "basis": entry.get("basis"),
            "status": "passed" if not local else "failed",
            "failures": local,
        }
        input_results.append(result)
        failures.extend(f"input {input_id}: {item}" for item in local)
        if value is not None and isinstance(input_id, str) and input_id not in inputs:
            inputs[input_id] = {"value": value, "entry": entry}

    check_entries = model.get("checks")
    if not isinstance(check_entries, list) or not check_entries:
        failures.append("checks must be a non-empty list")
        check_entries = []
    declared_check_ids = [item.get("check_id") for item in check_entries if isinstance(item, dict) and isinstance(item.get("check_id"), str)]
    for duplicate in _duplicates(declared_check_ids):
        failures.append(f"duplicate check_id: {duplicate}")
    check_results: list[dict[str, Any]] = []
    used_inputs: set[str] = set()
    for index, check in enumerate(check_entries):
        local: list[str] = []
        if not isinstance(check, dict):
            failures.append(f"check[{index}] must be an object")
            continue
        check_id = check.get("check_id")
        if not isinstance(check_id, str) or not ID_PATTERN.fullmatch(check_id):
            local.append("check_id must be a stable identifier")
            check_id = f"check[{index}]"
        operation = check.get("operation")
        if operation not in SUPPORTED_OPERATIONS:
            local.append(f"operation must be one of {sorted(SUPPORTED_OPERATIONS)}")
        if not isinstance(check.get("formula"), str) or not check["formula"].strip():
            local.append("formula must be a non-empty string")
        if not isinstance(check.get("critical"), bool):
            local.append("critical must be boolean")
        recomputed, referenced = _compute_check(check, inputs, local)
        expected = _decimal(check.get("expected"), f"check {check_id}.expected", local)
        actual = _decimal(check.get("actual"), f"check {check_id}.actual", local)
        actual_input_id = check.get("actual_input_id")
        if actual_input_id is not None:
            if not isinstance(actual_input_id, str) or actual_input_id not in inputs:
                local.append(f"actual_input_id references unknown input: {actual_input_id}")
            else:
                if actual is not None and abs(actual - inputs[actual_input_id]["value"]) > CALCULATION_EPSILON:
                    local.append(
                        f"actual {actual} does not match bound input {actual_input_id} "
                        f"value {inputs[actual_input_id]['value']}"
                    )
                if actual_input_id not in referenced:
                    referenced.append(actual_input_id)
        for requirement, input_field in (
            ("required_period", "period"),
            ("required_basis", "basis"),
            ("required_unit", "unit"),
            ("required_currency", "currency"),
        ):
            required_value = check.get(requirement)
            if required_value is None:
                continue
            if not isinstance(required_value, str) or not required_value.strip():
                local.append(f"{requirement} must be a non-empty string")
                continue
            mismatched = [
                input_id
                for input_id in referenced
                if input_id in inputs
                and inputs[input_id]["entry"].get(input_field) != required_value
            ]
            if mismatched:
                local.append(
                    f"{requirement} does not match inputs: {sorted(set(mismatched))}"
                )
        population = check.get("population")
        if population is not None:
            if not isinstance(population, dict):
                local.append("population must declare included_entity_ids and excluded_entity_ids")
            else:
                included = _string_list(population.get("included_entity_ids"))
                excluded_raw = population.get("excluded_entity_ids", [])
                excluded = (
                    excluded_raw
                    if isinstance(excluded_raw, list)
                    and all(isinstance(item, str) and item for item in excluded_raw)
                    else None
                )
                if included is None:
                    local.append("population.included_entity_ids must be a non-empty string list")
                if excluded is None:
                    local.append("population.excluded_entity_ids must be a string list")
                    excluded = []
                actual_entities = [
                    inputs[input_id]["entry"].get("entity_id")
                    for input_id in referenced
                    if input_id in inputs
                ]
                if any(not isinstance(item, str) or not item for item in actual_entities):
                    local.append("population checks require entity_id on every input")
                elif included is not None and set(actual_entities) != set(included):
                    local.append(
                        f"population inputs {sorted(set(actual_entities))} do not match "
                        f"included entities {sorted(set(included))}"
                    )
                if included is not None and set(included).intersection(excluded):
                    local.append("population included and excluded entities must be disjoint")
        used_inputs.update(referenced)
        decimals = check.get("display_decimals")
        if isinstance(decimals, bool) or not isinstance(decimals, int) or not 0 <= decimals <= 8:
            local.append("display_decimals must be an integer from 0 to 8")
            decimals = 0
        rounding_step = Decimal(1).scaleb(-decimals)
        max_absolute = rounding_step / 2
        tolerance = check.get("tolerance")
        if not isinstance(tolerance, dict):
            local.append("tolerance must contain absolute and relative")
            tolerance = {}
        absolute = _decimal(tolerance.get("absolute"), f"check {check_id}.tolerance.absolute", local)
        relative = _decimal(tolerance.get("relative"), f"check {check_id}.tolerance.relative", local)
        if absolute is not None:
            if absolute < 0:
                local.append("absolute tolerance must be non-negative")
            elif absolute > max_absolute:
                local.append(f"absolute tolerance {absolute} exceeds display-rounding maximum {max_absolute}")
        if relative is not None:
            if relative < 0:
                local.append("relative tolerance must be non-negative")
            elif relative > MAX_RELATIVE_TOLERANCE:
                local.append(f"relative tolerance {relative} exceeds maximum {MAX_RELATIVE_TOLERANCE}")
        rounded = recomputed.quantize(rounding_step, rounding=ROUND_HALF_UP) if recomputed is not None else None
        if rounded is not None and expected is not None and expected != rounded:
            local.append(f"declared expected {expected} does not equal recomputed display value {rounded}")
        effective_tolerance = Decimal(0)
        if absolute is not None and absolute >= 0:
            effective_tolerance = absolute
        if relative is not None and relative >= 0 and rounded is not None:
            effective_tolerance = max(effective_tolerance, abs(rounded) * relative)
        if rounded is not None and actual is not None and abs(actual - rounded) > effective_tolerance:
            local.append(f"actual {actual} differs from recomputed display value {rounded} by more than {effective_tolerance}")
        computed_status = "passed" if not local else "failed"
        if check.get("status") not in {"passed", "failed"}:
            local.append("status must be passed or failed")
            computed_status = "failed"
        elif check.get("status") != computed_status:
            local.append(f"declared status {check.get('status')} does not match computed status {computed_status}")
            computed_status = "failed"
        result = {
            "check_id": check_id,
            "operation": operation,
            "formula": check.get("formula"),
            "inputs": [
                {
                    "input_id": input_id,
                    "value": _json_number(inputs[input_id]["value"]),
                    "fact_id": inputs[input_id]["entry"].get("fact_id"),
                    "source_ids": inputs[input_id]["entry"].get("source_ids"),
                    "entity_id": inputs[input_id]["entry"].get("entity_id"),
                    "entity_label": inputs[input_id]["entry"].get("entity_label"),
                    "metric_id": inputs[input_id]["entry"].get("metric_id"),
                    "currency": inputs[input_id]["entry"].get("currency"),
                    "unit": inputs[input_id]["entry"].get("unit"),
                    "period": inputs[input_id]["entry"].get("period"),
                    "basis": inputs[input_id]["entry"].get("basis"),
                }
                for input_id in referenced
                if input_id in inputs
            ],
            "recomputed": _json_number(recomputed),
            "recomputed_display": _json_number(rounded),
            "expected": _json_number(expected),
            "actual": _json_number(actual),
            "actual_input_id": actual_input_id,
            "display_decimals": decimals,
            "result_metadata": {
                "metric_id": check.get("result_metric_id"),
                "currency": check.get("result_currency"),
                "unit": check.get("result_unit"),
                "period": check.get("result_period"),
                "basis": check.get("result_basis"),
            },
            "chart_series_id": check.get("chart_series_id"),
            "chart_category_id": check.get("chart_category_id"),
            "calculation_trace": _calculation_trace(check, inputs, recomputed),
            "requirements": {
                "period": check.get("required_period"),
                "basis": check.get("required_basis"),
                "unit": check.get("required_unit"),
                "currency": check.get("required_currency"),
            },
            "population": check.get("population"),
            "tolerance": {
                "absolute": _json_number(absolute),
                "relative": _json_number(relative),
                "maximum_absolute": _json_number(max_absolute),
                "maximum_relative": _json_number(MAX_RELATIVE_TOLERANCE),
                "effective": _json_number(effective_tolerance),
            },
            "critical": check.get("critical"),
            "status": computed_status,
            "failures": local,
        }
        check_results.append(result)
        failures.extend(f"check {check_id}: {item}" for item in local)

    chart_results = _validate_chart_bindings(
        model.get("chart_bindings"),
        chart_manifest,
        inputs,
        {result["check_id"]: result for result in check_results},
        failures,
        used_inputs,
    )
    unused = sorted(set(inputs) - used_inputs)
    if unused:
        failures.append(f"inputs are not covered by any check: {unused}")
    return {
        "schema": REPORT_SCHEMA,
        "model_id": model_id,
        "status": "passed" if not failures else "failed",
        "summary": {
            "inputs_checked": len(input_results),
            "checks_run": len(check_results),
            "checks_passed": sum(result["status"] == "passed" for result in check_results),
            "chart_bindings_checked": len(chart_results),
            "chart_bindings_passed": sum(
                result["status"] == "passed" for result in chart_results
            ),
        },
        "inputs": input_results,
        "checks": check_results,
        "chart_bindings": chart_results,
        "failures": failures,
    }


def validate_paths(model_path: Path, facts_path: Path, evidence_path: Path) -> dict[str, Any]:
    paths = {
        "financial_model_map": model_path,
        "facts": facts_path,
        "evidence_map": evidence_path,
    }
    try:
        documents = {key: json.loads(path.read_text(encoding="utf-8")) for key, path in paths.items()}
    except (OSError, json.JSONDecodeError) as exc:
        return {"schema": REPORT_SCHEMA, "status": "failed", "failures": [f"input read failed: {exc}"], "checks": []}

    path_failures: list[str] = []
    chart_manifest_path = _resolve_chart_manifest_path(
        model_path,
        documents["financial_model_map"],
        path_failures,
    )
    chart_manifest = None
    if chart_manifest_path is not None:
        paths["chart_manifest"] = chart_manifest_path
        try:
            chart_manifest = json.loads(chart_manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            path_failures.append(f"chart manifest read failed: {exc}")

    report = validate(
        documents["financial_model_map"],
        documents["facts"],
        documents["evidence_map"],
        chart_manifest,
    )
    if path_failures:
        report["failures"] = path_failures + report.get("failures", [])
        report["status"] = "failed"
    report["source_fingerprints"] = {
        key: {"path": str(path.resolve()), "sha256": sha256(path)}
        for key, path in paths.items()
        if path.is_file()
    }
    return report


def verify_report(report_path: Path, model_path: Path, facts_path: Path, evidence_path: Path) -> dict[str, Any]:
    failures: list[str] = []
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return {"schema": REPORT_SCHEMA, "status": "failed", "failures": [f"report read failed: {exc}"]}
    if report.get("schema") != REPORT_SCHEMA:
        failures.append(f"report schema must be {REPORT_SCHEMA}")
    if report.get("status") != "passed":
        failures.append("report status must be passed")
    fingerprints = report.get("source_fingerprints")
    if not isinstance(fingerprints, dict):
        failures.append("report is missing source_fingerprints")
        fingerprints = {}
    paths = {
        "financial_model_map": model_path,
        "facts": facts_path,
        "evidence_map": evidence_path,
    }
    try:
        current_model = json.loads(model_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        current_model = None
        failures.append(f"current financial model map read failed: {exc}")
    if current_model is not None:
        chart_manifest_path = _resolve_chart_manifest_path(model_path, current_model, failures)
        if chart_manifest_path is not None:
            paths["chart_manifest"] = chart_manifest_path
    for key, path in paths.items():
        record = fingerprints.get(key)
        if not path.is_file():
            failures.append(f"current source is missing: {path}")
        elif not isinstance(record, dict) or record.get("sha256") != sha256(path):
            failures.append(f"report is stale for {key}")
    return {
        "schema": REPORT_SCHEMA,
        "status": "passed" if not failures else "failed",
        "verified_report": str(report_path.resolve()),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate a financial model map against facts and evidence.")
    parser.add_argument("financial_model_map", type=Path)
    parser.add_argument("facts", type=Path)
    parser.add_argument("evidence_map", type=Path)
    parser.add_argument("--output", type=Path, help="Write a fresh validation report")
    parser.add_argument("--verify-report", type=Path, help="Verify an existing passed report is still fresh")
    parser.add_argument("--json", action="store_true", help="Print the full report")
    args = parser.parse_args()
    if args.verify_report:
        report = verify_report(args.verify_report, args.financial_model_map, args.facts, args.evidence_map)
    else:
        report = validate_paths(args.financial_model_map, args.facts, args.evidence_map)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.verify_report:
        print(f"Catalyst financial model report freshness: {report['status']}")
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    else:
        summary = report.get("summary", {})
        message = (
            f"Catalyst financial model gate: {report['status']}; "
            f"{summary.get('checks_passed', 0)}/{summary.get('checks_run', 0)} checks passed"
        )
        if summary.get("chart_bindings_checked", 0):
            message += (
                f"; {summary.get('chart_bindings_passed', 0)}/"
                f"{summary.get('chart_bindings_checked', 0)} chart bindings passed"
            )
        print(message)
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
