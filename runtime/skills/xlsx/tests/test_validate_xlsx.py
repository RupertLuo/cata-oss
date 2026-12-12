from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path

import openpyxl


SCRIPT = Path(__file__).parents[1] / "scripts" / "validate_xlsx.py"
SPEC = importlib.util.spec_from_file_location("validate_xlsx", SCRIPT)
assert SPEC and SPEC.loader
VALIDATOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATOR)


class ValidateXlsxTest(unittest.TestCase):
    def save_workbook(self, directory: str, *, formula: str | None = None) -> Path:
        path = Path(directory) / "workbook.xlsx"
        workbook = openpyxl.Workbook()
        sheet = workbook.active
        sheet.title = "Data"
        sheet["A1"] = "Value"
        sheet["A2"] = formula or 42
        workbook.calculation.fullCalcOnLoad = True
        workbook.save(path)
        return path

    def test_accepts_a_reopenable_workbook(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = VALIDATOR.validate(self.save_workbook(directory), False)

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["visible_sheets"], ["Data"])
        self.assertEqual(result["errors"], [])

    def test_rejects_non_ooxml_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "workbook.xlsx"
            path.write_bytes(b"not a workbook")
            result = VALIDATOR.validate(path, False)

        self.assertEqual(result["status"], "error")
        self.assertIn("file is not a valid OOXML ZIP package", result["errors"])

    def test_rejects_a_formula_with_a_broken_reference(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = VALIDATOR.validate(self.save_workbook(directory, formula="=#REF!+1"), False)

        self.assertEqual(result["status"], "error")
        self.assertIn("Data!A2 formula contains #REF!", result["errors"])

    def test_accepts_rectangular_csv_and_tsv(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            csv_path = Path(directory) / "data.csv"
            csv_path.write_text("name,value\nalpha,1\n", encoding="utf-8")
            tsv_path = Path(directory) / "data.tsv"
            tsv_path.write_text("name\tvalue\nalpha\t1\n", encoding="utf-8")

            csv_result = VALIDATOR.validate(csv_path, False)
            tsv_result = VALIDATOR.validate(tsv_path, False)

        self.assertEqual(csv_result["status"], "ok")
        self.assertEqual(tsv_result["status"], "ok")

    def test_rejects_ragged_delimited_text(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.csv"
            path.write_text("name,value\nalpha\n", encoding="utf-8")
            result = VALIDATOR.validate(path, False)

        self.assertEqual(result["status"], "error")
        self.assertIn("row 2 has 1 columns; expected 2", result["errors"])


if __name__ == "__main__":
    unittest.main()
