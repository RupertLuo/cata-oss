from __future__ import annotations

import argparse
import importlib.util
import tempfile
import unittest
from pathlib import Path

import openpyxl


SCRIPT = Path(__file__).parents[1] / "scripts" / "validate_model.py"
SPEC = importlib.util.spec_from_file_location("validate_model", SCRIPT)
assert SPEC and SPEC.loader
VALIDATOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATOR)


class ValidateModelTest(unittest.TestCase):
    def save_model(
        self,
        directory: str,
        *,
        calc_value: object = "=Inputs!B2",
        output_value: object = "=Calc!B2",
    ) -> Path:
        path = Path(directory) / "model.xlsx"
        workbook = openpyxl.Workbook()
        workbook.active.title = "Inputs"
        workbook["Inputs"]["A2"] = "Revenue"
        workbook["Inputs"]["B2"] = 100
        for title in ["Calc", "Output", "Checks"]:
            workbook.create_sheet(title)
        workbook["Calc"]["B2"] = calc_value
        workbook["Output"]["B2"] = output_value
        workbook["Checks"]["B2"] = "=Output!B2-Calc!B2"
        workbook.save(path)
        return path

    def args(self, path: Path) -> argparse.Namespace:
        return argparse.Namespace(
            input=path,
            inputs=["Inputs"],
            calc=["Calc"],
            outputs=["Output"],
            checks=["Checks"],
            allow_cycles=False,
        )

    def test_accepts_a_formula_driven_model(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = VALIDATOR.validate(self.args(self.save_model(directory)))

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["formula_counts"], {"Calc": 1, "Checks": 1, "Output": 1})

    def test_rejects_numeric_hardcodes_in_a_calculation_sheet(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = VALIDATOR.validate(
                self.args(self.save_model(directory, calc_value=100))
            )

        self.assertEqual(result["status"], "error")
        self.assertTrue(
            any("calculation sheets contain numeric hardcodes" in error for error in result["errors"])
        )

    def test_rejects_cross_sheet_cycles(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            result = VALIDATOR.validate(
                self.args(
                    self.save_model(
                        directory,
                        calc_value="=Output!B2",
                        output_value="=Calc!B2",
                    )
                )
            )

        self.assertEqual(result["status"], "error")
        self.assertTrue(
            any("cross-sheet dependency cycle detected" in error for error in result["errors"])
        )


if __name__ == "__main__":
    unittest.main()
