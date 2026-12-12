"""Content-profile routing and evidence budgets; no provider or GUI dependency."""
from __future__ import annotations

import json
import hashlib
import os
from pathlib import Path
import sys
import subprocess
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
SKILL = ROOT / "skills/catalyst-ppt-pro"
sys.path.insert(0, str(SKILL / "scripts/presentation_engine"))
sys.path.insert(0, str(SKILL))

from presentation_profile import GENERAL, PITCH, selected_profile, project_profile, profile_resources, research_reference
from planning_contract import planning_density_requirements, planning_execution_contract_payload, planning_completion_schema, evidence_decision_issues
from project_manager import create_contract_template, ProjectManager
from scripts.author.workflow.stages import authoring


class PresentationProfileTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.dict(os.environ, {"PYTHONDONTWRITEBYTECODE": "1"}))
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.project = Path(self.temp.name)

    def spec(self, profile=None, density="standard"):
        spec = {"workflow_route": "direct-create", "length": {"slides": 2}, "information_density": density}
        if profile is not None:
            spec["presentation_profile"] = profile
        (self.project / "presentation_spec.json").write_text(json.dumps(spec))

    def test_legacy_projects_retain_pitch(self):
        self.assertEqual(PITCH, selected_profile({}))
        self.assertEqual(PITCH, project_profile(self.project))
        self.spec()
        self.assertEqual("investment-research.md", research_reference(self.project))
        for density in ("finance-dense", "standard", "roadshow-lean", "custom", None):
            self.assertEqual(planning_density_requirements(density), planning_density_requirements(density, PITCH))
        self.assertEqual(2, planning_density_requirements("finance-dense")["minimum_numeric_anchors_per_page"])

    def test_authoring_keeps_profile_rules_in_flat_and_template_views(self):
        # Exercise the actual authoring-view producer, including the structured
        # template branch that removes body_layout. Geometry is irrelevant here.
        for name in ("deck_plan.json", "design_spec.md", "spec_lock.md", "context.json", "scaffold.json"):
            (self.project / name).write_text("{}")
        dependencies = {
            "read_object": lambda path: json.loads(path.read_text()) if path.is_file() else None,
            "sha256": lambda path: hashlib.sha256(path.read_bytes()).hexdigest(),
            "ENGINE_ENTRY": SKILL / "scripts/render/catalyst_ppt_engine.py",
            "_slide_for_page": lambda project, page: {"density_budget": {"target_characters": 300}},
            "AUTHORING": mock.Mock(),
        }
        dependencies["AUTHORING"].frozen_svg_issue.return_value = None
        for directory in ("analysis/page-authoring", "analysis/renders"):
            (self.project / directory).mkdir(parents=True, exist_ok=True)
        direction = {"behavior": "用跨栏主体组织整页", "references": {"editorial": {"composition": "cross-column figure"}}}
        (self.project / "analysis/planning_contract.json").write_text(json.dumps({"visual_direction": direction, "strategist": {"selection_rationale": "主图承担视觉重量"}}))
        (self.project / "analysis/page-authoring/P01.lease.json").write_text("{}")
        (self.project / "analysis/renders/P01.png").write_bytes(b"review-surface-fixture")
        with mock.patch.multiple(authoring, create=True, **dependencies):
            for profile in (None, PITCH, GENERAL):
                self.spec(profile)
                for structured in (False, True):
                    with self.subTest(profile=profile, structured=structured):
                        dependencies["AUTHORING"].structured_pptx_project.return_value = structured
                        view = authoring._candidate_authoring_view_payload(
                            self.project, "P01", self.project / "context.json", self.project / "scaffold.json")
                        rule = view["content_density"]["rule"] if structured else view["body_layout"]["content_rule"]
                        if profile == GENERAL:
                            self.assertNotIn("at least two complementary", rule)
                            self.assertIn("no finance-specific", rule)
                        else:
                            self.assertIn("at least two complementary", rule)
                        self.assertEqual({"target_characters": 300},
                            view["content_density"]["budget"] if structured else view["body_layout"]["density_budget"])
                        review = authoring.sequential_main_action(self.project, {
                            "pages": {"P01": {"status": "review-ready"}}, "candidates": {},
                        })
                        self.assertEqual("review-authored-page", review["kind"])
                        self.assertEqual(view["design_requirements"], review["design_requirements"])
                        self.assertEqual(direction, view["global_authoring_contract"]["visual_direction"])
                        self.assertEqual(view["global_authoring_contract"], review["global_authoring_contract"])
                        projected = planning_execution_contract_payload(project=self.project)
                        for line in view["design_requirements"].splitlines():
                            if line.startswith("- "):
                                self.assertIn(line[2:], projected["rules"]["visual-design-workflow.md"])

    def test_profile_is_explicit_not_inferred_from_industry(self):
        self.assertEqual(GENERAL, selected_profile({"presentation_profile": GENERAL, "scenario": "银行员工培训"}))
        with self.assertRaises(ValueError):
            selected_profile({"presentation_profile": "banking"})

    def test_create_contract_selects_general_without_removing_pitch_choice(self):
        template = create_contract_template("direct-create", 2, "disabled")
        self.assertEqual(GENERAL, template["presentation_profile"])
        self.assertEqual("standard", template["information_density"])
        self.assertEqual([PITCH, GENERAL], template["field_contract"]["presentation_profile"])

    def test_real_create_compiler_passes_intake_and_preference_gates(self):
        for profile in (GENERAL, PITCH, None):
            with self.subTest(profile=profile):
                manager = ProjectManager(self.project)
                project = Path(manager.init_project(str(profile), emit_summary=False))
                contract = create_contract_template("direct-create", 2, "disabled")
                contract.update(user_request="制作两页示例", scenario="教学", core_request="解释工作流程", image_policy="none")
                if profile is None:
                    contract.pop("presentation_profile")
                    contract["information_density"] = "finance-dense"
                else:
                    contract["presentation_profile"] = profile
                    contract["information_density"] = "finance-dense" if profile == PITCH else "standard"
                (project / "analysis/create_contract.json").write_text(json.dumps(contract, ensure_ascii=False))
                subprocess.run([sys.executable, str(SKILL / "scripts/author/workflow_timing.py"), str(project), "create", "intake", "start", "--json"], check=True, capture_output=True)
                manager.compile_create_contract(project)
                spec = json.loads((project / "presentation_spec.json").read_text())
                self.assertEqual(profile or PITCH, spec["presentation_profile"])
                for report in ("intake_guidance_report.json", "preference_confirmation_report.json"):
                    self.assertEqual("passed", json.loads((project / "analysis" / report).read_text())["status"])
                if profile == GENERAL:
                    context_path = project / "analysis/context_contract.json"
                    context = json.loads(context_path.read_text())
                    context["topics"] = [{"topic": "培训术语的适用范围", "criticality": "critical", "gaps": [{"gap_type": "presentation_context", "objective": "从已提供的制度材料核对术语", "source_scope": "provided-materials"}]}]
                    context_path.write_text(json.dumps(context, ensure_ascii=False))
                    manager.compile_context_plan(project)
                    route = json.loads((project / "analysis/context-orchestration/context_route_plan.json").read_text())
                    self.assertEqual("passed", route["status"])
                    self.assertEqual("bounded-research", route["route"])
                    self.assertEqual(["G01"], route["bounded_gap_ids"])
                    self.assertEqual([], route["selected_tasks"])

    def test_general_research_preserves_source_permissions_and_pitch_routing(self):
        from project_manager import CONTEXT_SELECTOR_SCRIPT, CONTEXT_ROUTE_CATALOG, load_local_module, context_gap_types
        from context_contract import _gap_types
        selector = load_local_module("profile_context_selector", CONTEXT_SELECTOR_SCRIPT)
        catalog = json.loads(CONTEXT_ROUTE_CATALOG.read_text())
        gap = {"gap_id": "G1", "topic_id": "T1", "gap_type": "presentation_context", "objective": "解释培训术语", "criticality": "critical", "status": "open", "source_scope": "public-research"}
        assessment = {"schema_version": 1, "material_inventory": [], "required_topics": [{"topic_id": "T1", "topic": "培训", "criticality": "critical"}], "gaps": [gap]}
        research = {"schema_version": 1, "questions": [{"gap_id": "G1", "question_id": "Q1", "question": "术语含义是什么", "completion_criteria": ["原始资料定义"], "requested_outputs": ["facts"]}]}
        for profile, scope, policy, expected in [(GENERAL, "public-research", "allowed", "passed"), (GENERAL, "public-research", "prohibited", "failed"), (GENERAL, "private-required", "allowed", "failed"), (PITCH, "public-research", "allowed", "failed")]:
            with self.subTest(profile=profile, scope=scope, policy=policy):
                gap["source_scope"] = scope
                spec = {"presentation_profile": profile, "workflow_route": "direct-create", "material_policy": {"external_research": policy}}
                result = selector.build_route_plan(spec, assessment, research, catalog, {})
                self.assertEqual(expected, result["status"])
                self.spec(profile)
                self.assertEqual(profile == GENERAL, "presentation_context" in _gap_types(self.project))
                self.assertEqual(profile == GENERAL, "presentation_context" in context_gap_types(profile))

    def test_resolved_provided_gap_routes_direct_transform(self):
        project = self.project / "resolved-context"
        (project / "analysis").mkdir(parents=True)
        (project / "presentation_spec.json").write_text(json.dumps({
            "presentation_profile": PITCH,
            "workflow_route": "direct-create",
            "material_policy": {"external_research": "prohibited"},
        }))
        (project / "intake_assessment.json").write_text(json.dumps({
            "material_inventory": [{"display_name": "完整交易材料"}],
            "user_request": "仅使用材料制作国内交易讨论稿",
        }, ensure_ascii=False))
        (project / "analysis/context_contract.json").write_text(json.dumps({
            "schema": "catalyst.ppt-context-contract.v1",
            "topics": [{
                "topic": "估值与资金结构",
                "criticality": "critical",
                "gaps": [{
                    "gap_type": "company_financials",
                    "objective": "从现有材料提取估值和资金数字",
                    "source_scope": "provided-materials",
                    "status": "resolved",
                }],
            }],
        }, ensure_ascii=False))
        result = ProjectManager().compile_context_plan(project)
        self.assertEqual("ready-for-context", result["status"])
        route = json.loads(
            (project / "analysis/context-orchestration/context_route_plan.json").read_text()
        )
        self.assertEqual("direct-transform", route["route"])
        self.assertEqual([], route["selected_tasks"])
        self.assertFalse((project / "research_plan.json").exists())
        assessment = json.loads((project / "context_assessment.json").read_text())
        self.assertEqual("resolved", assessment["gaps"][0]["status"])

    def test_both_profiles_keep_native_kaiti_defaults(self):
        from scripts.validate.typography_contract import default_east_asian_font, DEFAULT_LATIN_FONT
        self.assertEqual("Kaiti SC", default_east_asian_font("darwin"))
        self.assertEqual("KaiTi", default_east_asian_font("win32"))
        self.assertEqual("Arial", DEFAULT_LATIN_FONT)

    def test_context_uses_selected_method_and_deduplicates_resources(self):
        (self.project / "analysis").mkdir()
        (self.project / "analysis/create_contract.json").write_text(json.dumps({"presentation_profile": GENERAL}))
        self.assertEqual("general-presentation-workflow.md", research_reference(self.project))
        resources = [str(SKILL / "references/investment-research.md"), "references/financial-density-contract.md", "references/context-orchestration.md"]
        self.assertEqual(["references/general-presentation-workflow.md", resources[-1]], profile_resources(self.project, resources))
        self.spec(PITCH)
        self.assertEqual(resources, profile_resources(self.project, resources))

    def test_planning_projects_only_selected_content_rules(self):
        self.spec(GENERAL)
        general = planning_execution_contract_payload(project=self.project)
        self.assertIn("general-presentation-workflow.md", general["rules"])
        self.assertIn("visual-design-workflow.md", general["rules"])
        self.assertIn("ppt-master-color-palettes.md", general["rules"])
        self.assertIn("color-systems.md", general["rules"])
        self.assertIn("editorial", general["visual_direction_catalog"])
        self.assertNotIn("investment-research.md", general["rules"])
        self.assertNotIn("financial-density-contract.md", general["rules"])
        self.assertEqual(0, general["project_requirements"]["minimum_numeric_anchors_per_page"])
        self.spec(PITCH, "finance-dense")
        pitch = planning_execution_contract_payload(project=self.project)
        self.assertIn("investment-research.md", pitch["rules"])
        self.assertIn("pitch-visual-directions.md", pitch["rules"])
        self.assertIn("visual-design-workflow.md", pitch["rules"])
        for source in ("ppt-master-color-palettes.md", "color-systems.md"):
            self.assertEqual(general["rules"][source], pitch["rules"][source])
        self.assertNotIn("general-presentation-workflow.md", pitch["rules"])
        self.assertEqual(3, pitch["project_requirements"]["minimum_visible_evidence_blocks_per_page"])

    def test_schema_matches_profile_evidence_budget(self):
        for profile, count in ((GENERAL, 1), (PITCH, 3)):
            with self.subTest(profile=profile):
                self.spec(profile, "finance-dense" if profile == PITCH else "standard")
                schema = planning_completion_schema(self.project)
                self.assertEqual(count, schema["$defs"]["content_slide"]["properties"]["evidence_groups"]["minItems"])

    def test_qualitative_general_page_does_not_require_fake_supports_or_numbers(self):
        raw = {"fact_ids": ["F1"], "evidence_groups": [{"role": "primary", "label": "故障升级流程", "visible_content": "操作员发现异常后停机并通知班组长；维修人员核查后授权复机。", "fact_ids": ["F1"]}],
               "density_budget": {"effective_body_chars_hard_min": 20, "effective_body_chars_target_min": 50, "effective_body_chars_target_max": 180}, "numeric_anchor_exception": ""}
        facts = {"F1": {"fact_id": "F1", "status": "verified", "type": "qualitative", "statement": raw["evidence_groups"][0]["visible_content"]}}
        self.assertEqual([], evidence_decision_issues(raw, "P01", facts, 0, minimum_supports=0))
        self.assertTrue(any("supporting" in issue for issue in evidence_decision_issues(raw, "P01", facts, 2)))

    def test_model_typography_reaches_design_lock_and_header(self):
        from planning_contract import planning_design_issues
        from project_specs import validate_project_artifacts
        manager = ProjectManager(self.project)
        project = Path(manager.init_project("typography", emit_summary=False))
        spec = {"workflow_route": "direct-create", "presentation_profile": GENERAL, "length": {"slides": 1}, "information_density": "standard", "consumption_mode": "spoken"}
        (project / "presentation_spec.json").write_text(json.dumps(spec))
        statement = "操作员发现异常后报告班组长；班组长联络维修与质量确认，条件齐备后安排复机。"
        (project / "facts.json").write_text(json.dumps({"facts": [{"id": "F1", "type": "qualitative", "status": "verified", "claim": statement, "source_ids": ["S1"]}]}))
        (project / "evidence_map.json").write_text(json.dumps({"mappings": [{"fact_id": "F1", "source_ids": ["S1"]}]}))
        (project / "analysis/context_package_report.json").write_text(json.dumps({"status": "passed"}))
        sizes = {"title": 32, "body": 24, "annotation": 20, "small_label": 18, "source": 12}
        design = {
            "colors": {
                "bg": "#FFFFFF",
                "primary": "#123C5A",
                "accent": "#A93226",
                "text": "#16202A",
                "pending": "#E1692F",
                "material_copper": "#995234",
                "surface_accent": "#A93226",
            },
            "rationale": "按现场讲解突出动作和授权条件，橙色仅表示待确认状态",
            "visual_direction": {
                "behavior": "以非等分栏组织责任层级，跨栏关系成为主体；楷体字级和细分隔承载解释。",
                "references": ["editorial"],
            },
            "typography": sizes,
            "color_meanings": {
                "pending": {
                    "hex": "#E1692F",
                    "means": "尚未确认或尚未授权",
                    "used_for": "待确认边框、空心状态点和对应标签",
                }
            },
        }
        slide = {"title": "条件齐备后安排复机", "key_message": statement, "fact_ids": ["F1"], "visual_intent": "按责任顺序呈现并突出授权条件", "explanation": statement, "implication": "先报告再确认", "question": "何时可以复机", "page_necessity": "说明授权前提", "evidence_groups": [{"role": "primary", "label": "责任与条件", "visible_content": statement, "fact_ids": ["F1"]}], "density_budget": {"effective_body_chars_hard_min": 20, "effective_body_chars_target_min": 30, "effective_body_chars_target_max": 180}, "numeric_anchor_exception": ""}
        payload = {"design": design, "slides": [slide]}
        path = project / "analysis/planning_semantic_input.json"
        path.write_text(json.dumps(payload, ensure_ascii=False))
        with mock.patch("project_manager.run_project_gate", return_value={"status": "passed"}):
            manager.compile_planning_contract(project)
        lock = (project / "spec_lock.md").read_text()
        self.assertIn("- body: 24", lock)
        self.assertIn("- title_font_size: 32", lock)
        self.assertIn("- consumption_mode: presentation", lock)
        self.assertIn("## semantic_colors", lock)
        self.assertIn("- pending: #E1692F | means: 尚未确认或尚未授权", lock)
        self.assertIn("- material_copper: #995234", lock)
        self.assertIn("- surface_accent: #A93226", lock)
        self.assertNotIn("- surface_soft:", lock)
        self.assertIn("- visual_palette_tokens: material_copper", lock)
        self.assertNotIn("unlicensed_tokens", lock)
        self.assertIn("body: 24px", (project / "design_spec.md").read_text())
        self.assertEqual(sizes, json.loads((project / "analysis/planning_contract.json").read_text())["typography"])
        compiled = json.loads((project / "analysis/planning_contract.json").read_text())
        self.assertEqual("#995234", compiled["colors"]["material_copper"])
        self.assertNotIn("material_copper", compiled["color_meanings"])
        self.assertEqual("content-informed", compiled["visual_style"])
        from planning_contract import canonical_planning_contract
        (project / "presentation_spec.json").write_text(json.dumps({**spec, "visual_style": "professional-finance"}))
        self.assertEqual("professional-finance", canonical_planning_contract(project, payload)["visual_style"])
        (project / "presentation_spec.json").write_text(json.dumps({**spec, "presentation_profile": PITCH}))
        pitch_payload = json.loads(json.dumps(payload))
        pitch_slide = pitch_payload["slides"][0]
        pitch_slide["numeric_anchor_exception"] = "本测试材料仅有角色与授权关系，不补造数字。"
        pitch_slide["evidence_groups"].extend([
            {"role": "supporting", "label": "报告动作", "visible_content": "操作员发现异常后报告班组长", "fact_ids": ["F1"]},
            {"role": "supporting", "label": "授权条件", "visible_content": "班组长联络维修与质量确认，条件齐备后安排复机", "fact_ids": ["F1"]},
        ])
        self.assertEqual("professional-finance", canonical_planning_contract(project, pitch_payload)["visual_style"])
        (project / "presentation_spec.json").write_text(json.dumps(spec))
        self.assertEqual(design["visual_direction"]["behavior"], compiled["visual_direction"]["behavior"])
        self.assertEqual({"editorial"}, set(compiled["visual_direction"]["references"]))
        with mock.patch.object(authoring, "read_object", lambda p: json.loads(p.read_text()) if p.is_file() else None, create=True):
            authored = authoring._global_authoring_contract(project)
        self.assertEqual(compiled["visual_direction"], authored["visual_direction"])
        self.assertEqual(design["rationale"], authored["design_rationale"])
        self.assertIn("跨栏", (project / "design_spec.md").read_text())
        schema_dir = SKILL / "assets/presentation-engine/templates/schemas"
        with mock.patch("project_specs.SCHEMA_DIR", schema_dir):
            artifact_errors, _ = validate_project_artifacts(project)
        self.assertEqual([], artifact_errors)
        for invalid in (True, float("nan"), 0, 100):
            design["typography"] = {**sizes, "body": invalid}
            self.assertTrue(planning_design_issues(design))
        design.pop("typography")
        path.write_text(json.dumps(payload, ensure_ascii=False))
        with mock.patch("project_manager.run_project_gate", return_value={"status": "passed"}):
            manager.compile_planning_contract(project)
        scale_lock = (project / "spec_lock.md").read_text()
        self.assertIn("- body: 22", scale_lock)
        self.assertIn("- title: 40", scale_lock)
        self.assertIn("- reading_scale: spoken", scale_lock)
        self.assertIn("- min_body: 19", scale_lock)

        # An explicitly chosen integrated title must survive the same compiler
        # and reach later content-page scaffolds, not just the P01 exception.
        from scripts.plan.page_geometry_context import load_content_header_contract
        spec["length"] = {"slides": 2}
        (project / "presentation_spec.json").write_text(json.dumps(spec))
        design["header_layout"] = "integrated"
        payload["slides"] = [slide, dict(slide, title="明确角色与条件")]
        path.write_text(json.dumps(payload, ensure_ascii=False))
        with mock.patch("project_manager.run_project_gate", return_value={"status": "passed"}):
            manager.compile_planning_contract(project)
        self.assertIn("- variant: integrated-title", (project / "spec_lock.md").read_text())
        # Validate the actual compiled Markdown against the shipped schema.
        # Mocking the project gate above must not hide a schema that rejects
        # integrated titles and forces the model back to a fixed report bar.
        with mock.patch("project_specs.SCHEMA_DIR", schema_dir):
            artifact_errors, _ = validate_project_artifacts(project)
        self.assertEqual([], artifact_errors)
        header = load_content_header_contract(project, "P02", "content", None)
        self.assertEqual("semantic-title-only", header["mode"])
        self.assertEqual("明确角色与条件", header["expected_text"])
        self.assertNotIn("rule_geometry", header)
        native = load_content_header_contract(project, "P02", "content", {
            "mode": "structured", "title_safe_area": [64, 40, 1152, 80]})
        self.assertEqual("native-title-placeholder", native["mode"])
        design["header_layout"] = "unknown"
        self.assertTrue(planning_design_issues(design))

    def test_visual_direction_references_are_real_and_optional(self):
        from planning_contract import planning_design_issues, visual_direction_catalog
        design = {"colors": {"bg": "#FFFFFF", "primary": "#123456", "accent": "#AA3300", "text": "#111111"}, "rationale": "读者任务决定颜色"}
        self.assertEqual([], planning_design_issues(design))
        for refs in ([], ["editorial"], ["editorial", "paper-cut"]):
            design["visual_direction"] = {"behavior": "按主体关系构图，使用楷体", "references": refs}
            self.assertEqual([], planning_design_issues(design))
        for refs in (["../editorial"], ["invented"], ["editorial", "editorial"], "editorial"):
            design["visual_direction"]["references"] = refs
            self.assertTrue(planning_design_issues(design))
        for reference in visual_direction_catalog().values():
            self.assertEqual(64, len(reference["sha256"]))
            self.assertNotIn("Best for", reference["composition"])
            self.assertNotIn("confirmation", reference["composition"])

    def test_semantic_color_ledger_is_validated_and_projected(self):
        from planning_contract import planning_design_issues

        design = {
            "colors": {
                "bg": "#FFFFFF",
                "primary": "#17324D",
                "accent": "#2E7D8F",
                "text": "#17212B",
                "pending": "#E1692F",
            },
            "rationale": "结构色保持克制，橙色只承担待确认状态",
            "color_meanings": {
                "pending": {
                    "hex": "#E1692F",
                    "means": "尚未确认或尚未授权",
                    "used_for": "待确认边框、空心状态点和对应标签",
                }
            },
        }
        self.assertEqual([], planning_design_issues(design))
        design["color_meanings"]["pending"]["hex"] = "#FF0000"
        self.assertTrue(planning_design_issues(design))

        (self.project / "analysis").mkdir()
        (self.project / "analysis/planning_contract.json").write_text(
            json.dumps({"deck_title": "权限说明"})
        )
        (self.project / "spec_lock.md").write_text(
            """## colors
- bg: #FFFFFF
- primary: #17324D
- pending: #E1692F

## semantic_colors
- pending: #E1692F | means: 尚未确认或尚未授权 | used_for: 待确认边框和状态点

## typography
- body: 18
- title: 36
- reading_scale: balanced
- min_body: 15
"""
        )
        with mock.patch.object(
            authoring,
            "read_object",
            lambda path: json.loads(path.read_text()) if path.is_file() else None,
            create=True,
        ):
            projected = authoring._global_authoring_contract(self.project)
        self.assertIn("pending", projected["semantic_colors"])
        self.assertEqual("balanced", projected["typography"]["reading_scale"])
        self.assertEqual("15", projected["typography"]["min_body"])

        schema = json.loads(
            (SKILL / "assets/presentation-engine/templates/schemas/spec_lock.schema.json").read_text()
        )
        self.assertIn("semantic_colors", schema["properties"])
        self.assertIn(
            "semantic_colors",
            {section["id"] for section in schema["x-markdown"]["sections"]},
        )
        scaffold = (
            SKILL / "assets/presentation-engine/templates/scaffolds/spec_lock.md"
        ).read_text()
        self.assertIn("## semantic_colors", scaffold)

    def test_value_scale_checker_uses_declared_axis(self):
        from xml.etree import ElementTree as ET
        from svg_quality_checker import SVGQualityChecker

        checker = SVGQualityChecker()
        valid = ET.fromstring(
            '<svg><g id="bars" data-scale="0,2" data-scale-axis="x">'
            '<rect id="bar-a" data-value="40" width="20" height="8" />'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_value_scale_marks(valid, result)
        self.assertEqual([], result["warnings"])
        self.assertEqual(
            [{
                "group": "bars",
                "axis": "x",
                "baseline": 0.0,
                "units_per_px": 2.0,
                "baseline_reason": None,
                "marks": [{
                    "mark": "bar-a",
                    "value": 40.0,
                    "drawn_px": 20.0,
                    "expected_px": 20.0,
                }],
            }],
            result["value_geometry"],
        )

        wrong = ET.fromstring(
            '<svg><g id="bars" data-scale="0,2" data-scale-axis="x">'
            '<rect id="bar-a" data-value="40" width="30" height="8" />'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_value_scale_marks(wrong, result)
        self.assertIn("value-encoded geometry", result["warnings"][0])

        unspecified = ET.fromstring(
            '<svg><g id="bars" data-scale="0,2">'
            '<rect id="bar-a" data-value="40" width="20" height="8" />'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_value_scale_marks(unspecified, result)
        self.assertIn("data-scale-axis", result["warnings"][0])

        offset = ET.fromstring(
            '<svg><g id="bars" data-scale="10,2" data-scale-axis="x">'
            '<rect id="bar-a" data-value="20" width="5" height="8" />'
            '<rect id="bar-b" data-value="40" width="15" height="8" />'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_value_scale_marks(offset, result)
        self.assertIn("non-zero baseline", result["warnings"][0])

        explained_offset = ET.fromstring(
            '<svg><g id="bars" data-scale="10,2" data-scale-axis="x" '
            'data-scale-baseline-reason="visible broken axis">'
            '<rect id="bar-a" data-value="20" width="5" height="8" />'
            '<rect id="bar-b" data-value="40" width="15" height="8" />'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_value_scale_marks(explained_offset, result)
        self.assertEqual([], result["warnings"])

    def test_undeclared_value_bar_checker_is_narrow(self):
        from xml.etree import ElementTree as ET
        from svg_quality_checker import SVGQualityChecker

        checker = SVGQualityChecker()
        bars = ET.fromstring(
            '<svg><g id="bars">'
            '<rect x="10" y="10" width="100" height="16" />'
            '<rect x="10" y="40" width="200" height="16" />'
            '<text>40</text><text>80</text>'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_undeclared_value_bars(bars, result)
        self.assertIn("without a declared scale", result["warnings"][0])

        equal_cards = ET.fromstring(
            '<svg><g id="cards">'
            '<rect x="10" y="10" width="200" height="80" />'
            '<rect x="10" y="110" width="200" height="80" />'
            '<text>阶段1</text><text>阶段2</text>'
            '</g></svg>'
        )
        result = {"warnings": []}
        checker._check_undeclared_value_bars(equal_cards, result)
        self.assertEqual([], result["warnings"])

    def test_maker_facing_text_checker_preserves_reader_facing_sources(self):
        from xml.etree import ElementTree as ET
        from svg_quality_checker import SVGQualityChecker

        checker = SVGQualityChecker()
        leaked = ET.fromstring(
            '<svg><text>来源：用户提供材料 inputs/water-product-deck.md，虚构产品方案笔记</text></svg>'
        )
        result = {"warnings": []}
        checker._check_maker_facing_text(leaked, result)
        self.assertIn("maker-facing text", result["warnings"][0])

        legitimate = ET.fromstring(
            '<svg><text>来源：2025年审计报告.pdf，第42页；2025年数据未经审计</text>'
            '<text>来源：用户提供的虚构案例，2026年9月</text>'
            '<text>来源：用户提供材料；全部企业与数据均为虚构</text>'
            '<text>培训示例使用虚构数据，不代表实际业绩</text>'
            '<text>异常上报不得编造设备状态</text></svg>'
        )
        result = {"warnings": []}
        checker._check_maker_facing_text(legitimate, result)
        self.assertEqual([], result["warnings"])

    def test_restatement_checker_flags_long_duplicate_but_allows_short_motif(self):
        from xml.etree import ElementTree as ET
        from svg_quality_checker import SVGQualityChecker

        checker = SVGQualityChecker()
        repeated = ET.fromstring(
            '<svg><text>最大客户合同2026年到期，续约尚未完成。</text>'
            '<text><tspan>最大客户合同2026年到期，</tspan><tspan>续约尚未完成。</tspan></text></svg>'
        )
        result = {"warnings": []}
        checker._check_restated_text(repeated, result)
        self.assertIn("repeated body text", result["warnings"][0])

        motif = ET.fromstring(
            '<svg><text>把一小时，还给好奇心</text><text>把一小时，还给好奇心</text></svg>'
        )
        result = {"warnings": []}
        checker._check_restated_text(motif, result)
        self.assertEqual([], result["warnings"])


if __name__ == "__main__":
    unittest.main()
