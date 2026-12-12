import copy
import csv
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("financial_chart", Path(__file__).parents[1] / "scripts" / "financial_chart.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def dataset():
    return {"version": 1, "title": "利润情景 · 演示数据", "asOf": "2026-09-14", "basis": "consolidated", "coverage": "partial", "coverageNote": "本地测试样例，不代表真实公司", "columns": [
        {"id": "revenue", "label": "营收", "unit": "亿元", "currency": "CNY"},
        {"id": "margin", "label": "利润率", "unit": "比例", "currency": None},
        {"id": "profit", "label": "利润", "unit": "亿元", "currency": "CNY"}], "rows": [
        {"label": "基准情景", "period": "FY2025", "cells": {
            "revenue": {"id": "rev", "kind": "fact", "value": 100, "sourceRefs": ["fixture"]},
            "margin": {"id": "margin", "kind": "assumption", "value": 0.12, "reason": "利润率假设"},
            "profit": {"id": "profit", "kind": "calculation", "value": 12, "formula": {"op": "multiply", "args": [{"ref": "rev"}, {"ref": "margin"}]}}}},
        {"label": "未披露样本", "period": "FY2025", "cells": {
            "revenue": {"id": "missing_rev", "kind": "fact", "value": None},
            "margin": {"id": "missing_margin", "kind": "fact", "value": None},
            "profit": {"id": "missing_profit", "kind": "calculation", "value": None, "formula": {"op": "multiply", "args": [{"ref": "missing_rev"}, {"ref": "margin"}]}}}}],
        "sources": [{"id": "fixture", "title": "测试数据表", "retrievedAt": "2026-09-14", "locator": "local synthetic fixture", "quote": "用于确定性测试，不是投资数据"}]}


class FinancialChartTest(unittest.TestCase):
    def test_calculation_and_missing_values_match_exported_table(self):
        data = dataset()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "chart.html"
            result = module.render(data, output)
            self.assertEqual(result["digest"], module.hashlib.sha256(output.read_bytes()).hexdigest())
            with output.with_suffix(".csv").open(encoding="utf-8-sig") as file:
                rows = list(csv.reader(file))
            self.assertEqual(rows[0][:2], ["项目", "期间"])
            self.assertIn("人民币", rows[0][2])
            self.assertNotIn("N/A", str(rows[0]))
            self.assertEqual(rows[1][2:], ["100", "0.12", "12"])
            self.assertEqual(rows[2][2:], ["", "", ""])
            self.assertEqual(json.loads(output.with_suffix(".json").read_text()), data)

    def test_wrong_computation_circular_reference_and_unattributed_fact_are_rejected(self):
        for mutate in [
            lambda d: d["rows"][0]["cells"]["profit"].update(value=13),
            lambda d: d["rows"][0]["cells"]["profit"].update(formula={"ref": "profit"}),
            lambda d: d["rows"][0]["cells"]["revenue"].update(sourceRefs=[]),
            lambda d: d["rows"][1]["cells"]["profit"].update(value=0),
            lambda d: d.update(chart={"kind": "scatter", "xColumn": "missing", "yColumn": "profit"}),
        ]:
            data = dataset(); mutate(data)
            with self.assertRaises(ValueError): module.validate(data)

    def test_source_text_cannot_escape_html_or_become_a_csv_formula(self):
        data = dataset(); data["title"] = "</script><script>alert(1)</script>"; data["rows"][0]["label"] = '=HYPERLINK("https://example.invalid")'
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "chart.html"; module.render(data, output)
            self.assertNotIn(data["title"], output.read_text())
            with output.with_suffix(".csv").open(encoding="utf-8-sig") as file:
                rows = list(csv.reader(file))
            self.assertTrue(rows[1][0].startswith("'="))


if __name__ == "__main__": unittest.main()
