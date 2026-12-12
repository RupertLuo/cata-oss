"""Prepared image acquisition boundary and actual Planning -> page handoff."""
from __future__ import annotations

import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
SKILL = ROOT / "skills/catalyst-ppt-pro"
sys.path.insert(0, str(SKILL / "scripts/presentation_engine"))
sys.path.insert(0, str(SKILL))
from image_assets import image_asset_issues, prepared_image_assets
from planning_contract import planning_completion_schema, planning_semantic_input_issues
from project_manager import ProjectManager
from page_context import build_page_context
from svg_quality_checker import SVGQualityChecker


class ImageAssetTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.manager = ProjectManager(self.root)
        self.project = Path(self.manager.init_project("image-handoff", emit_summary=False))
        self.asset = {"filename": "device.png", "pages": ["P02"], "source": "user",
                      "purpose": "识别具体设备", "composition": "右侧放置，完整保留接口，原生标注与接口相邻"}
        Image.new("RGB", (320, 160), "#17324D").save(self.project / "images/device.png")
        self.spec = {"workflow_route": "direct-create", "presentation_profile": "general",
                     "length": {"slides": 2}, "information_density": "standard",
                     "consumption_mode": "readable", "image_policy": "mixed"}
        self.write("presentation_spec.json", self.spec)

    def write(self, path, value):
        (self.project / path).write_text(json.dumps(value, ensure_ascii=False))

    def issues(self, asset=None):
        return image_asset_issues(self.project, [asset or self.asset], self.spec, 2)

    def test_invalid_files_and_paths_cannot_enter_prepared_assets(self):
        self.assertEqual([], self.issues())
        for name in ("../device.png", "absent.png"):
            self.assertTrue(self.issues({**self.asset, "filename": name}))
        (self.project / "images/device.png").write_text("not a picture")
        self.assertTrue(any("decoded" in issue for issue in self.issues()))
        outside = self.root / "external.png"
        Image.new("RGB", (8, 8)).save(outside)
        (self.project / "images/linked.png").symlink_to(outside)
        self.assertTrue(self.issues({**self.asset, "filename": "linked.png"}))

    def test_source_policy_and_page_assignments_are_enforced(self):
        self.spec["image_policy"] = "none"
        self.assertTrue(self.issues())
        self.spec["image_policy"] = "user-only"
        self.assertEqual([], self.issues())
        self.assertTrue(self.issues({**self.asset, "source": "ai"}))
        self.assertTrue(self.issues({**self.asset, "pages": ["P03"]}))
        self.assertTrue(self.issues({**self.asset, "pages": ["P02", "P02"]}))

    def test_ai_and_web_need_their_own_provenance(self):
        ai = {**self.asset, "source": "ai"}
        self.assertTrue(self.issues(ai))
        self.write("images/image_prompts.json", {"items": [{"filename": "device.png", "prompt": "Illustrative device cutaway", "status": "Pending"}]})
        self.assertTrue(self.issues(ai))
        self.write("images/image_prompts.json", {"items": [{"filename": "device.png", "prompt": "Illustrative device cutaway", "status": "Generated"}]})
        self.assertEqual([], self.issues(ai))
        web = {**self.asset, "source": "web"}
        self.assertTrue(self.issues(web))
        source = {"filename": "device.png", "source_page_url": "https://example.org/device",
                  "license_tier": "attribution-required", "license_name": "CC BY 4.0"}
        self.write("images/image_sources.json", {"items": [source]})
        self.assertTrue(self.issues(web))
        source["attribution_text"] = "Device — Example — CC BY 4.0"
        self.write("images/image_sources.json", {"items": [source]})
        self.assertEqual([], self.issues(web))
        prepared = prepared_image_assets(self.project, [web])[0]
        self.assertEqual((320, 160), (prepared["width"], prepared["height"]))
        self.assertEqual(source, prepared["provenance"])
        self.assertEqual(64, len(prepared["sha256"]))

    def test_real_compiler_projects_only_the_assigned_page(self):
        claim = "设备包含输入与输出接口，读者需要辨认接口位置。"
        self.write("facts.json", {"facts": [{"id": "F1", "type": "qualitative", "status": "verified", "claim": claim, "source_ids": ["S1"]}]})
        self.write("evidence_map.json", {"mappings": [{"fact_id": "F1", "source_ids": ["S1"]}]})
        self.write("analysis/context_package_report.json", {"status": "passed"})
        page = {"title": "接口识别", "key_message": claim, "fact_ids": ["F1"],
                "visual_intent": "图片和原生标注共同定位接口", "explanation": claim,
                "implication": "对照接口操作", "question": "接口在哪里", "page_necessity": "识别接口",
                "evidence_groups": [{"role": "primary", "label": "接口", "visible_content": claim, "fact_ids": ["F1"]}],
                "density_budget": {"effective_body_chars_hard_min": 20, "effective_body_chars_target_min": 30, "effective_body_chars_target_max": 180},
                "numeric_anchor_exception": ""}
        payload = {"design": {"colors": {"bg": "#FFFFFF", "primary": "#17324D", "accent": "#A93226", "text": "#17212B"},
                               "rationale": "以实物和原生标注辨认对象", "image_assets": [self.asset]},
                   "slides": [page, copy.deepcopy(page)]}
        self.assertEqual([], planning_semantic_input_issues(self.project, payload))
        self.assertIn("image_assets", planning_completion_schema(self.project)["properties"]["design"]["properties"])
        self.write("analysis/planning_semantic_input.json", payload)
        # The external density gate is unrelated; exercise the real compiler,
        # document serializer and page-context resource selection.
        with mock.patch("project_manager.run_project_gate", return_value={"status": "passed"}):
            self.manager.compile_planning_contract(self.project)
        deck = json.loads((self.project / "deck_plan.json").read_text())
        self.assertEqual([], deck["slides"][0]["image_assets"])
        self.assertEqual("device.png", deck["slides"][1]["image_assets"][0]["filename"])
        self.assertIn("- asset_001: device.png", (self.project / "spec_lock.md").read_text())
        with mock.patch("project_specs.SCAFFOLD_DIR", SKILL / "assets/presentation-engine/templates/scaffolds"):
            first = build_page_context(self.project, "P01").context["page_context"]
            second = build_page_context(self.project, "P02").context["page_context"]
        self.assertEqual("confirmed-none", first["image_selection"])
        self.assertEqual("explicit", second["image_selection"])
        self.assertEqual({"asset_001": "device.png"}, second["images"])

    def test_required_credit_keeps_actual_license_and_owner(self):
        checker = SVGQualityChecker.__new__(SVGQualityChecker)
        item = {"filename": "device.png", "license_tier": "attribution-required",
                "license_name": "Publisher media terms", "attribution_text": "Photo: Example Media"}
        with mock.patch.object(checker, "_load_image_sources_manifest", return_value={"items": [item]}):
            for text, expected in (("Photo: Example Media", 0), ("CC BY 4.0", 1), ("", 1)):
                result = {"errors": []}
                checker._check_sourced_image_attribution(f'<svg><image href="device.png"/><text>{text}</text></svg>', self.project / "P02.svg", result)
                self.assertEqual(expected, len(result["errors"]))


if __name__ == "__main__":
    unittest.main()
