#!/usr/bin/env python3
"""
Boundary: source-only private Skill contract regression test. It keeps the PPT
Pro intake guidance examples aligned with the deterministic gate and must not
own product runtime, UI, storage, presentation content, or model behavior.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import re
import unittest


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
CONTRACT_PATH = SKILL_ROOT / "references" / "intake-guidance-contract.md"
GATE_PATH = SKILL_ROOT / "scripts" / "validate" / "intake_guidance_gate.py"


def load_gate_module():
    spec = importlib.util.spec_from_file_location("ppt_pro_intake_guidance_gate", GATE_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load intake gate: {GATE_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def json_block_after_heading(markdown: str, heading: str) -> object:
    pattern = rf"{re.escape(heading)}.*?```json\s*(.*?)\s*```"
    match = re.search(pattern, markdown, flags=re.DOTALL)
    if match is None:
        raise AssertionError(f"missing JSON example after heading: {heading}")
    return json.loads(match.group(1))


class IntakeContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.gate = load_gate_module()
        cls.contract = CONTRACT_PATH.read_text(encoding="utf-8")

    def test_documented_allowed_values_match_gate_constants(self) -> None:
        documented = json_block_after_heading(self.contract, "### 2.1 确定性允许值")
        expected = {
            "interaction_mode": sorted(self.gate.INTERACTION_MODES),
            "material_inventory.role": sorted(self.gate.MATERIAL_ROLES),
            "material_inventory.readability": sorted(self.gate.READABILITY),
            "preliminary_context.material_richness": sorted(self.gate.RICHNESS),
            "preliminary_context.gaps[].criticality": sorted(self.gate.CRITICALITY),
            "preliminary_context.gaps[].resolution_owner": sorted(
                self.gate.RESOLUTION_OWNERS
            ),
            "recommendations.material_policy.transformation_scope": sorted(
                self.gate.TRANSFORMATION_SCOPES
            ),
            "recommendations.material_policy.external_research": sorted(
                self.gate.RESEARCH_POLICIES
            ),
            "recommendations.length.mode": ["adaptive", "fixed", "range"],
            "recommendations.consumption_mode": sorted(self.gate.CONSUMPTION_MODES),
            "recommendations.information_density": sorted(self.gate.DENSITIES),
            "recommendations.template_adherence": sorted(self.gate.TEMPLATE_POLICIES),
            "recommendations.image_policy": sorted(self.gate.IMAGE_POLICIES),
            "status": ["blocked", "ready"],
        }
        normalized = {key: sorted(value) for key, value in documented.items()}
        self.assertEqual(expected, normalized)

    def test_minimal_documented_fragment_passes_matching_validators(self) -> None:
        fragment = json_block_after_heading(self.contract, "### 2.2 最小合法片段")
        failures: list[str] = []
        self.gate.validate_preliminary_context(fragment["preliminary_context"], failures)
        self.gate.validate_recommendations(fragment["recommendations"], failures)
        self.assertEqual([], failures)

    def test_common_aliases_remain_fail_closed(self) -> None:
        context = {
            "inferred_scenario": "投委会汇报",
            "inferred_core_request": "形成判断材料",
            "audience": None,
            "decision_or_action": None,
            "material_richness": "partial",
            "recognized_topics": [],
            "gaps": [
                {
                    "gap": "缺少数据",
                    "criticality": "medium",
                    "resolution_owner": "background",
                    "reason": "尚未提供",
                }
            ],
        }
        failures: list[str] = []
        self.gate.validate_preliminary_context(context, failures)
        self.gate.validate_length({"mode": "fixed", "pages": 3}, failures)
        self.assertIn("preliminary_context.gaps[0].criticality is invalid", failures)
        self.assertIn("fixed recommendation length requires positive slides", failures)

    def test_gap_only_preliminary_context_fails_before_context_can_drop_it(self) -> None:
        context = {
            "inferred_scenario": "投委会汇报",
            "inferred_core_request": "形成判断材料",
            "audience": None,
            "decision_or_action": None,
            "material_richness": "partial",
            "recognized_topics": [],
            "gaps": [
                {
                    "gap": "缺少可比口径",
                    "criticality": "critical",
                    "resolution_owner": "background",
                    "reason": "现有材料没有统一口径",
                }
            ],
        }
        failures: list[str] = []

        self.gate.validate_preliminary_context(context, failures)

        self.assertIn(
            "preliminary_context.recognized_topics requires at least one topic when gaps are present",
            failures,
        )


if __name__ == "__main__":
    unittest.main()
