#!/usr/bin/env python3
"""Validate XLSX package integrity and high-signal workbook invariants."""

from __future__ import annotations

import argparse
import csv
import json
import sys
import zipfile
from pathlib import Path


FORMULA_ERRORS = ("#REF!", "#DIV/0!", "#VALUE!", "#N/A", "#NAME?", "#NUM!", "#NULL!")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--allow-external-links", action="store_true")
    return parser.parse_args()


def validate(path: Path, allow_external_links: bool) -> dict[str, object]:
    errors: list[str] = []
    warnings: list[str] = []
    formula_count = 0

    suffix = path.suffix.lower()
    if suffix not in {".xlsx", ".xlsm", ".csv", ".tsv"}:
        errors.append("input must be an .xlsx, .xlsm, .csv, or .tsv file")
    if not path.is_file():
        errors.append("input spreadsheet does not exist")
        return report(path, errors, warnings, formula_count, [])

    if suffix in {".csv", ".tsv"}:
        delimiter = "," if suffix == ".csv" else "\t"
        try:
            with path.open(encoding="utf-8-sig", newline="") as source:
                rows = list(csv.reader(source, delimiter=delimiter, strict=True))
        except (OSError, UnicodeError, csv.Error) as error:
            errors.append(f"delimited text could not be read: {error}")
            return report(path, errors, warnings, formula_count, [])
        if not rows:
            errors.append("delimited text has no rows")
        elif not rows[0]:
            errors.append("delimited text has no columns")
        else:
            expected_columns = len(rows[0])
            for row_number, row in enumerate(rows, start=1):
                if len(row) != expected_columns:
                    errors.append(
                        f"row {row_number} has {len(row)} columns; expected {expected_columns}"
                    )
                for column_number, value in enumerate(row, start=1):
                    if value.startswith("="):
                        formula_count += 1
                    for token in FORMULA_ERRORS:
                        if token in value.upper():
                            errors.append(
                                f"row {row_number}, column {column_number} contains {token}"
                            )
        return report(path, errors, warnings, formula_count, [])

    try:
        with zipfile.ZipFile(path) as package:
            corrupt_member = package.testzip()
            if corrupt_member:
                errors.append(f"corrupt ZIP member: {corrupt_member}")
            names = set(package.namelist())
            for required in ("[Content_Types].xml", "xl/workbook.xml"):
                if required not in names:
                    errors.append(f"missing OOXML member: {required}")
    except zipfile.BadZipFile:
        errors.append("file is not a valid OOXML ZIP package")
        return report(path, errors, warnings, formula_count, [])

    try:
        import openpyxl
    except ImportError:
        errors.append("managed Python runtime is missing openpyxl")
        return report(path, errors, warnings, formula_count, [])

    try:
        workbook = openpyxl.load_workbook(
            path,
            data_only=False,
            keep_vba=suffix == ".xlsm",
        )
    except Exception as error:  # openpyxl raises several format-specific errors
        errors.append(f"openpyxl could not open workbook: {error}")
        return report(path, errors, warnings, formula_count, [])

    visible_sheets = [sheet.title for sheet in workbook.worksheets if sheet.sheet_state == "visible"]
    if not visible_sheets:
        errors.append("workbook has no visible worksheet")

    external_links = getattr(workbook, "_external_links", [])
    if external_links and not allow_external_links:
        errors.append("workbook contains external workbook links")

    for sheet in workbook.worksheets:
        for row in sheet.iter_rows():
            for cell in row:
                value = cell.value
                if cell.data_type == "f" or (isinstance(value, str) and value.startswith("=")):
                    formula_count += 1
                    upper = str(value).upper()
                    for token in FORMULA_ERRORS:
                        if token in upper:
                            errors.append(f"{sheet.title}!{cell.coordinate} formula contains {token}")
                elif cell.data_type == "e" or (
                    isinstance(value, str) and value.upper() in FORMULA_ERRORS
                ):
                    errors.append(f"{sheet.title}!{cell.coordinate} contains formula error {value}")

    calculation = getattr(workbook, "calculation", None)
    if formula_count and calculation is not None:
        if getattr(calculation, "calcMode", None) == "manual":
            warnings.append("workbook calculation mode is manual")
        if not getattr(calculation, "fullCalcOnLoad", False):
            warnings.append("formulas exist but fullCalcOnLoad is not enabled")

    return report(path, errors, warnings, formula_count, visible_sheets)


def report(
    path: Path,
    errors: list[str],
    warnings: list[str],
    formula_count: int,
    visible_sheets: list[str],
) -> dict[str, object]:
    return {
        "schema_version": 1,
        "path": str(path.resolve()),
        "status": "ok" if not errors else "error",
        "formula_count": formula_count,
        "visible_sheets": visible_sheets,
        "errors": errors,
        "warnings": warnings,
    }


def main() -> int:
    args = parse_args()
    result = validate(args.input, args.allow_external_links)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())

