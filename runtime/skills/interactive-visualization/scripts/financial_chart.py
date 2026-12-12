#!/usr/bin/env python3
"""Validate finance observations and render one self-contained chart/table/source artifact."""
import argparse
import csv
from decimal import Decimal, InvalidOperation
import hashlib
import json
from pathlib import Path


def number(value):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("Cell values must be finite numbers or null")
    result = Decimal(str(value))
    if not result.is_finite():
        raise ValueError("Cell values must be finite")
    return result


def validate(data):
    if data.get("version") != 1 or data.get("basis") not in ("consolidated", "standalone", "notApplicable"):
        raise ValueError("Version and financial basis are required")
    if data.get("coverage") not in ("complete", "partial") or not data.get("coverageNote"):
        raise ValueError("Coverage and its scope explanation are required")
    if not data.get("title") or not data.get("asOf"):
        raise ValueError("Title and as-of date are required")
    columns, rows, sources = data["columns"], data["rows"], data["sources"]
    if not 1 <= len(columns) <= 12 or not 1 <= len(rows) <= 500 or len(sources) > 200:
        raise ValueError("Dataset bounds exceeded")
    ids = [column["id"] for column in columns]
    if len(set(ids)) != len(ids):
        raise ValueError("Duplicate column ID")
    for column in columns:
        if not column.get("label") or not column.get("unit") or "currency" not in column:
            raise ValueError("Each column needs its unit and currency convention")
    chart = data.get("chart", {"kind": "bar"})
    if chart.get("kind") not in ("bar", "scatter", "bridge", "sensitivity"):
        raise ValueError("Unknown chart kind")
    if chart["kind"] == "scatter" and any(chart.get(key) not in ids for key in ("xColumn", "yColumn")):
        raise ValueError("Scatter charts require existing x/y columns")
    source_ids = [source["id"] for source in sources]
    if len(set(source_ids)) != len(source_ids):
        raise ValueError("Duplicate source ID")
    for source in sources:
        if not all(source.get(key) for key in ("id", "title", "retrievedAt", "locator")):
            raise ValueError("Incomplete source identity")
    cells = {}
    for row in rows:
        if not row.get("label") or not row.get("period") or set(row["cells"]) != set(ids):
            raise ValueError("Rows need a period and exactly one cell per column")
        for cell in row["cells"].values():
            if not isinstance(cell.get("id"), str) or not cell["id"] or cell["id"] in cells:
                raise ValueError("Missing or duplicate cell ID")
            number(cell.get("value"))
            if "value" not in cell:
                raise ValueError("Missing values must be explicit nulls")
            kind = cell.get("kind")
            refs = cell.get("sourceRefs", [])
            if not isinstance(refs, list) or any(not isinstance(ref, str) for ref in refs):
                raise ValueError("Source references must be an array of IDs")
            if any(ref not in source_ids for ref in refs):
                raise ValueError("Unknown source reference")
            if kind == "fact" and cell["value"] is not None and not refs:
                raise ValueError("Observed values need sources")
            if kind == "assumption" and not cell.get("reason"):
                raise ValueError("Assumptions need a reason")
            if kind not in ("fact", "calculation", "assumption"):
                raise ValueError("Unknown cell kind")
            cells[cell["id"]] = cell
    active, evaluated = set(), {}

    def value(cell_id):
        if cell_id not in cells or cell_id in active:
            raise ValueError("Unknown or circular calculation reference")
        if cell_id in evaluated:
            return evaluated[cell_id]
        active.add(cell_id)
        cell = cells[cell_id]
        computed = formula(cell["formula"]) if cell["kind"] == "calculation" else number(cell["value"])
        supplied = number(cell["value"])
        if cell["kind"] == "calculation" and ((computed is None) != (supplied is None) or (computed is not None and abs(computed - supplied) > Decimal("0.00000001"))):
            raise ValueError(f"Calculation mismatch: {cell_id}")
        active.remove(cell_id)
        evaluated[cell_id] = computed
        return computed

    def formula(node):
        if set(node) == {"ref"}:
            return value(node["ref"])
        if set(node) == {"constant"}:
            if node["constant"] is None:
                raise ValueError("Formula constants must be numbers")
            return number(node["constant"])
        if set(node) != {"op", "args"} or len(node["args"]) != 2 or node["op"] not in ("add", "subtract", "multiply", "divide"):
            raise ValueError("Invalid calculation expression")
        a, b = (formula(argument) for argument in node["args"])
        if a is None or b is None or (node["op"] == "divide" and b == 0):
            return None
        return {"add": lambda: a + b, "subtract": lambda: a - b, "multiply": lambda: a * b, "divide": lambda: a / b}[node["op"]]()

    for cell_id in cells:
        value(cell_id)
    return data


def render(data, output):
    validate(data)
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False).replace("<", "\\u003c").replace("&", "\\u0026")
    template = (Path(__file__).resolve().parents[1] / "assets" / "chart.html").read_text()
    html = template.replace("__FINANCIAL_DATA__", payload)
    encoded = html.encode()
    if len(encoded) > 1048576:
        raise ValueError("Inline HTML exceeds 1 MiB")
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(encoded)
    output.with_suffix(".json").write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False))
    with output.with_suffix(".csv").open("w", newline="", encoding="utf-8-sig") as file:
        writer = csv.writer(file)
        def csv_text(value):
            text = str(value)
            return "'" + text if text.startswith(("=", "+", "-", "@", "\t", "\r")) else text
        writer.writerow(["项目", "期间"] + [csv_text(" · ".join(filter(None, [column["label"], column["unit"], {"CNY": "人民币", "USD": "美元", "EUR": "欧元", "HKD": "港元", "JPY": "日元", "GBP": "英镑"}.get(column["currency"], column["currency"])]))) for column in data["columns"]])
        for row in data["rows"]:
            writer.writerow([csv_text(row["label"]), csv_text(row["period"])] + [row["cells"][column["id"]]["value"] for column in data["columns"]])
    return {"version": 1, "path": output.as_posix(), "digest": hashlib.sha256(encoded).hexdigest(), "title": data["title"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.output.is_absolute() or ".." in args.output.parts:
        parser.error("Output must be relative to the current conversation workspace")
    try:
        print(json.dumps(render(json.loads(args.input.read_text()), args.output), ensure_ascii=False))
    except (ValueError, KeyError, TypeError, InvalidOperation, RecursionError) as error:
        parser.exit(1, f"Invalid financial dataset: {error}\n")
