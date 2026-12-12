"""Reproduce and verify the fixed two-row metafor method case."""

from __future__ import annotations

import argparse
import json
from math import erfc, exp, log, sqrt
from pathlib import Path


SOURCE_COMMIT = "7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319"
Z_975 = 1.959963984540054


def log_risk_ratio(a: int, b: int, c: int, d: int) -> tuple[float, float]:
    if any(not isinstance(value, int) or value < 0 for value in (a, b, c, d)):
        raise ValueError("2x2 cells must be non-negative integers")
    if a + b == 0 or c + d == 0:
        raise ValueError("each group must have a positive total")
    if a == 0 or c == 0:
        raise ValueError("log RR is undefined with a zero event cell; pre-specify a method")
    n1, n2 = a + b, c + d
    return log((a / n1) / (c / n2)), 1 / a - 1 / n1 + 1 / c - 1 / n2


def analyze(record: dict) -> dict:
    if record.get("source", {}).get("commit") != SOURCE_COMMIT:
        return {"status": "cannot_verify", "reason": "source commit does not match the reviewed original"}
    rows = record.get("rows")
    if not isinstance(rows, list) or len(rows) != 2:
        return {"status": "cannot_verify", "reason": "the reviewed case requires exactly two source rows"}
    studies = []
    try:
        for row in rows:
            yi, vi = log_risk_ratio(*(row[name] for name in ("a", "b", "c", "d")))
            if round(yi, 4) != row["expected_yi_4dp"] or round(vi, 4) != row["expected_vi_4dp"]:
                return {
                    "status": "cannot_verify",
                    "reason": f"{row.get('study', 'source row')} conflicts with the fixed original output",
                }
            studies.append({"study": row["study"], "yi": yi, "vi": vi, "rr": exp(yi)})
    except (KeyError, TypeError, ValueError) as exc:
        return {"status": "cannot_verify", "reason": str(exc)}

    dimensions = {(row["outcome"], row["scale"], row["comparison"]) for row in rows}
    if len(dimensions) != 1:
        return {"status": "do_not_pool", "reason": "outcome, scale, or comparison differs", "studies": studies}

    weights = [1 / study["vi"] for study in studies]
    pooled = sum(weight * study["yi"] for weight, study in zip(weights, studies)) / sum(weights)
    variance = 1 / sum(weights)
    standard_error = sqrt(variance)
    q = sum(weight * (study["yi"] - pooled) ** 2 for weight, study in zip(weights, studies))
    return {
        "status": "pooled",
        "source_commit": SOURCE_COMMIT,
        "studies": studies,
        "common_effect": {
            "log_rr": pooled,
            "variance": variance,
            "standard_error": standard_error,
            "rr": exp(pooled),
            "ci_low": exp(pooled - Z_975 * standard_error),
            "ci_high": exp(pooled + Z_975 * standard_error),
            "q_df1": q,
            "q_p_df1": erfc(sqrt(q / 2)),
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, default=Path(__file__).with_name("source-record.json"))
    args = parser.parse_args()
    result = analyze(json.loads(args.input.read_text(encoding="utf-8")))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 2 if result["status"] == "cannot_verify" else 0


if __name__ == "__main__":
    raise SystemExit(main())
