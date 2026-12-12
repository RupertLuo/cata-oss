#!/usr/bin/env python3
"""Validate the role and formula topology of an Excel financial model."""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import defaultdict
from pathlib import Path


SHEET_REFERENCE = re.compile(r"(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_. ]*))!")
FORMULA_ERRORS = ("#REF!", "#DIV/0!", "#VALUE!", "#N/A", "#NAME?", "#NUM!", "#NULL!")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--inputs", action="append", required=True, metavar="SHEET")
    parser.add_argument("--calc", action="append", required=True, metavar="SHEET")
    parser.add_argument("--outputs", action="append", required=True, metavar="SHEET")
    parser.add_argument("--checks", action="append", required=True, metavar="SHEET")
    parser.add_argument("--allow-cycles", action="store_true")
    return parser.parse_args()


def formula_sheet_references(formula: str) -> set[str]:
    references = set()
    for quoted, plain in SHEET_REFERENCE.findall(formula):
        references.add((quoted or plain).replace("''", "'").strip())
    return references


def graph_cycles(graph: dict[str, set[str]]) -> list[list[str]]:
    visiting: list[str] = []
    visited: set[str] = set()
    cycles: list[list[str]] = []

    def visit(node: str) -> None:
        if node in visiting:
            start = visiting.index(node)
            cycles.append(visiting[start:] + [node])
            return
        if node in visited:
            return
        visiting.append(node)
        for dependency in graph.get(node, set()):
            if dependency in graph:
                visit(dependency)
        visiting.pop()
        visited.add(node)

    for node in graph:
        visit(node)
    return cycles


def validate(args: argparse.Namespace) -> dict[str, object]:
    errors: list[str] = []
    warnings: list[str] = []
    formula_counts: dict[str, int] = defaultdict(int)
    graph: dict[str, set[str]] = defaultdict(set)

    try:
        import openpyxl
    except ImportError:
        return result(args.input, ["managed Python runtime is missing openpyxl"], [], {}, {})

    try:
        workbook = openpyxl.load_workbook(args.input, data_only=False)
    except Exception as error:
        return result(args.input, [f"could not open workbook: {error}"], [], {}, {})

    roles = {
        "inputs": set(args.inputs),
        "calc": set(args.calc),
        "outputs": set(args.outputs),
        "checks": set(args.checks),
    }
    assigned: dict[str, str] = {}
    for role, sheets in roles.items():
        for sheet in sheets:
            if sheet not in workbook.sheetnames:
                errors.append(f"{role} sheet does not exist: {sheet}")
            previous = assigned.setdefault(sheet, role)
            if previous != role:
                errors.append(f"sheet is assigned to both {previous} and {role}: {sheet}")

    calc_hardcodes: list[str] = []
    error_cells: list[str] = []
    for sheet in workbook.worksheets:
        for row in sheet.iter_rows():
            for cell in row:
                value = cell.value
                is_formula = cell.data_type == "f" or (
                    isinstance(value, str) and value.startswith("=")
                )
                if is_formula:
                    formula = str(value)
                    formula_counts[sheet.title] += 1
                    graph[sheet.title].update(formula_sheet_references(formula))
                    for token in FORMULA_ERRORS:
                        if token in formula.upper():
                            error_cells.append(f"{sheet.title}!{cell.coordinate}:{token}")
                elif sheet.title in roles["calc"] and isinstance(value, (int, float)) and not isinstance(value, bool):
                    calc_hardcodes.append(f"{sheet.title}!{cell.coordinate}")
                if cell.data_type == "e":
                    error_cells.append(f"{sheet.title}!{cell.coordinate}:{value}")

    if calc_hardcodes:
        preview = ", ".join(calc_hardcodes[:12])
        errors.append(f"calculation sheets contain numeric hardcodes: {preview}")
    if error_cells:
        errors.append(f"formula errors found: {', '.join(error_cells[:12])}")

    if not any(formula_counts[sheet] for sheet in roles["calc"]):
        errors.append("calculation role contains no formulas")
    if not any(formula_counts[sheet] for sheet in roles["outputs"]):
        errors.append("output role contains no formulas")
    if not any(formula_counts[sheet] for sheet in roles["checks"]):
        errors.append("checks role contains no formulas")

    calc_dependencies = set().union(*(graph.get(sheet, set()) for sheet in roles["calc"]))
    output_dependencies = set().union(*(graph.get(sheet, set()) for sheet in roles["outputs"]))
    if not calc_dependencies.intersection(roles["inputs"]):
        warnings.append("no direct calculation-to-input sheet reference was detected; verify named-range inputs")
    if not output_dependencies.intersection(roles["calc"]):
        warnings.append("no direct output-to-calculation sheet reference was detected; verify named-range outputs")

    cycles = graph_cycles(graph)
    if cycles and not args.allow_cycles:
        errors.append(
            "cross-sheet dependency cycle detected: "
            + "; ".join(" -> ".join(cycle) for cycle in cycles[:5])
        )
    elif cycles:
        warnings.append("declared cross-sheet cycles require spreadsheet-engine review")

    return result(args.input, errors, warnings, formula_counts, graph)


def result(
    path: Path,
    errors: list[str],
    warnings: list[str],
    formula_counts: dict[str, int],
    graph: dict[str, set[str]],
) -> dict[str, object]:
    return {
        "schema_version": 1,
        "path": str(path.resolve()),
        "status": "ok" if not errors else "error",
        "formula_counts": dict(sorted(formula_counts.items())),
        "sheet_dependencies": {
            sheet: sorted(dependencies) for sheet, dependencies in sorted(graph.items())
        },
        "errors": errors,
        "warnings": warnings,
    }


def main() -> int:
    output = validate(parse_args())
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if output["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())

