#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies deterministic
PPTX import state preservation and must not own product runtime, protocols,
storage, presentation content, or model behavior.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from xml.etree import ElementTree as ET
import zipfile


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

import native_enhance_pptx_core as native_enhance  # noqa: E402
import project_specs  # noqa: E402
from project_manager import (  # noqa: E402
    IMAGE_POLICIES,
    ProjectManager,
    normalize_image_policy,
    normalize_preliminary_context,
    sha256_file,
)
from native_enhance_pptx_core import SlidePart  # noqa: E402
from pptx_to_svg import slide_to_svg  # noqa: E402
from pptx_to_svg.converter import (  # noqa: E402
    _validate_selected_slide_indices,
    parse_selected_slide_indices,
    publish_staged_workspace,
)
from pptx_to_svg.pic_to_svg import MediaResolutionError  # noqa: E402
from svg_to_pptx.drawingml.context import ConvertContext  # noqa: E402
from svg_to_pptx.drawingml.elements import _text_axis_transform  # noqa: E402
from svg_to_pptx.drawingml.utils import (  # noqa: E402
    _is_unit_axis_reflection,
    parse_transform_operations,
    project_marker_errors,
)
from template_fill_pptx.notes import (  # noqa: E402
    _max_notes_slide_number,
    _slide_rels_with_notes,
)
from template_fill_pptx.ooxml import (  # noqa: E402
    NOTES_SLIDE_REL_TYPE,
    SLIDE_REL_TYPE,
    _qn,
)
from template_fill_pptx.validator import (  # noqa: E402
    _expected_note_sections,
    _source_note_slides,
)


REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"


class _PictureContext:
    def __init__(self, *, strict: bool) -> None:
        self.strict = strict
        self.slide_part = object()
        self.pkg = object()
        self.media_subdir = "assets"
        self.embed_images = False
        self.asset_name_map: dict[str, str] = {}
        self.diagnostics: list[tuple[str, str, str]] = []

    def diagnose(self, code: str, message: str, fallback: str) -> None:
        self.diagnostics.append((code, message, fallback))


class ImportStateTests(unittest.TestCase):
    def test_selected_slide_indices_are_bounded_and_deterministic(self) -> None:
        self.assertEqual((2, 4, 9), parse_selected_slide_indices("9, 2,4"))
        self.assertEqual(
            (2, 4, 9),
            _validate_selected_slide_indices((9, 2, 4), slide_count=12),
        )
        with self.assertRaisesRegex(ValueError, "duplicates"):
            parse_selected_slide_indices("2,2")
        with self.assertRaisesRegex(ValueError, "positive"):
            parse_selected_slide_indices("0,2")
        with self.assertRaisesRegex(ValueError, "slide count is 8"):
            _validate_selected_slide_indices((2, 9), slide_count=8)

    def test_project_bootstrap_create_builds_one_ready_for_contract_surface(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            doctor = {
                "schema": "catalyst.ppt-engine-environment-report.v1",
                "status": "passed",
                "core_ready": True,
                "core_qualified": True,
                "interpreter": {"supported": True},
            }
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                result = ProjectManager().bootstrap_create(
                    "atomic-demo",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor=doctor,
                )
            project = Path(str(result["project"]))
            self.assertEqual("ready-for-contract", result["status"])
            self.assertTrue(project.is_dir())
            self.assertTrue((project / "design_spec.md").is_file())
            self.assertTrue((project / "spec_lock.md").is_file())
            self.assertTrue((project / "analysis/context_contract.json").is_file())
            self.assertTrue((project / "analysis/context_package_contract.json").is_file())
            pending_receipt_path = project / "analysis/create_contract_receipt.json"
            self.assertTrue(pending_receipt_path.is_file())
            self.assertTrue(
                (project / "analysis/planning_semantic_input.json").is_file()
            )
            self.assertFalse((project / "analysis/planning_contract.json").exists())
            self.assertFalse((project / "intake_assessment.json").exists())
            self.assertFalse((project / "presentation_spec.json").exists())
            create_contract = json.loads(
                (project / "analysis/create_contract.json").read_text(encoding="utf-8")
            )
            self.assertEqual("catalyst.ppt-create-contract.v1", create_contract["schema"])
            self.assertEqual(
                sorted(IMAGE_POLICIES),
                create_contract["field_contract"]["image_policy"],
            )
            self.assertEqual("direct-create", create_contract["workflow_route"])
            self.assertEqual(2, create_contract["slides"])
            self.assertEqual("disabled", create_contract["speaker_notes"])
            self.assertEqual("chat-fallback", create_contract["interaction_mode"])
            self.assertEqual("not-applicable", create_contract["template_adherence"])
            pending_receipt = json.loads(
                pending_receipt_path.read_text(encoding="utf-8")
            )
            self.assertEqual("pending-contract", pending_receipt["status"])
            self.assertEqual("direct-create", pending_receipt["workflow_route"])
            self.assertEqual(2, pending_receipt["slides"])
            self.assertEqual("disabled", pending_receipt["speaker_notes"])
            self.assertEqual("chat-fallback", pending_receipt["interaction_mode"])
            self.assertEqual("not-applicable", pending_receipt["template_adherence"])
            timing = json.loads(
                (project / "analysis/workflow_timing.json").read_text(encoding="utf-8")
            )
            self.assertEqual("intake", timing["stages"][0]["stage"])
            self.assertEqual("inProgress", timing["stages"][0]["status"])

    def test_image_policy_requires_the_published_canonical_enum(self) -> None:
        self.assertEqual("ai-allowed", normalize_image_policy("ai-allowed"))
        for invalid in (" AI_ALLOWED ", "licensed library", "diagram-and-data-first"):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(ValueError, "allowed values"):
                    normalize_image_policy(invalid)

    def test_bootstrap_rejects_boolean_slide_count(self) -> None:
        with self.assertRaisesRegex(ValueError, "positive integer"):
            ProjectManager().bootstrap_create(
                "boolean-slide-count",
                "direct-create",
                True,
                doctor={
                    "status": "passed",
                    "core_ready": True,
                    "core_qualified": True,
                },
            )

    def test_bootstrap_reuses_one_matching_project_even_when_slug_changes(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            doctor = {
                "status": "passed",
                "core_ready": True,
                "core_qualified": True,
            }
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                first = ProjectManager().bootstrap_create(
                    "single-project",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor=doctor,
                )
                with mock.patch(
                    "project_manager.bootstrap_doctor_snapshot",
                    side_effect=AssertionError("recovery must not rerun doctor"),
                ):
                    repeated = ProjectManager().bootstrap_create(
                        "invented-v3-slug",
                        "direct-create",
                        2,
                        base_dir=str(base),
                    )

            self.assertTrue(repeated["existing"])
            self.assertEqual(first["project"], repeated["project"])
            self.assertEqual("matching-project-reused", repeated["doctor"]["reason"])
            self.assertEqual(1, len(list(base.glob("*/analysis/create_contract.json"))))

    def test_bootstrap_does_not_reuse_a_project_with_different_locked_scope(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            doctor = {
                "status": "passed",
                "core_ready": True,
                "core_qualified": True,
            }
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                direct = ProjectManager().bootstrap_create(
                    "two-page",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor=doctor,
                )
                full = ProjectManager().bootstrap_create(
                    "ten-page",
                    "full-create",
                    10,
                    base_dir=str(base),
                    doctor=doctor,
                )

            self.assertFalse(full["existing"])
            self.assertNotEqual(direct["project"], full["project"])

    def test_create_contract_normalizes_semantic_context_gaps(self) -> None:
        with self.assertRaisesRegex(ValueError, "must be an object"):
            normalize_preliminary_context(
                {
                    "material_richness": "insufficient",
                    "recognized_topics": ["公司定位"],
                    "gaps": ["缺少用户材料"],
                }
            )
        with self.assertRaisesRegex(ValueError, "criticality"):
            normalize_preliminary_context(
                {
                    "material_richness": "insufficient",
                    "recognized_topics": ["公司定位"],
                    "gaps": [
                        {
                            "gap": "财务披露边界",
                            "reason": "私营公司未披露完整财务数据",
                            "criticality": "medium",
                            "resolution_owner": "background",
                        }
                    ],
                }
            )
        normalized = normalize_preliminary_context(
            {
                "material_richness": "insufficient",
                "recognized_topics": ["公司定位"],
                "gaps": [
                    {
                        "gap": "财务披露边界",
                        "reason": "私营公司未披露完整财务数据",
                        "criticality": "critical",
                        "resolution_owner": "background",
                    },
                ],
            }
        )
        self.assertEqual("critical", normalized["gaps"][0]["criticality"])
        self.assertEqual("background", normalized["gaps"][0]["resolution_owner"])
        self.assertEqual("财务披露边界", normalized["gaps"][0]["gap"])

    def test_full_create_contract_compiles_without_preference_confirmation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            doctor = {
                "status": "passed",
                "core_ready": True,
                "core_qualified": True,
            }
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "compile-demo",
                    "full-create",
                    6,
                    base_dir=str(base),
                    doctor=doctor,
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "生成六页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                    "image_policy": "ai-allowed",
                    "preliminary_context": {
                        "audience": "投资委员会",
                        "decision_or_action": "形成投资判断",
                        "material_richness": "partial",
                        "recognized_topics": ["公司定位", "核心能力"],
                        "gaps": [
                            {
                                "gap": "缺少核心能力可比口径",
                                "reason": "现有材料口径不一致",
                                "criticality": "critical",
                                "resolution_owner": "background",
                            }
                        ],
                    },
                }
            )
            contract_path.write_text(
                json.dumps(contract, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

            result = ProjectManager().compile_create_contract(project)

            self.assertEqual("ready-for-context", result["status"])
            self.assertFalse(result["existing"])
            self.assertEqual(
                "passed",
                json.loads(
                    (project / "analysis/intake_guidance_report.json").read_text(
                        encoding="utf-8"
                    )
                )["status"],
            )
            spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
            self.assertEqual("full-create", spec["workflow_route"])
            self.assertEqual({"mode": "fixed", "slides": 6}, spec["length"])
            self.assertEqual("ai-allowed", spec["image_policy"])
            self.assertNotIn("confirmation", spec)
            intake = json.loads(
                (project / "intake_assessment.json").read_text(encoding="utf-8")
            )
            self.assertEqual("ready", intake["status"])
            self.assertNotIn("guidance", intake)
            self.assertNotIn("recommendation_rationales", intake)
            context_seed = json.loads(
                (project / "analysis/context_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                ["公司定位", "核心能力"],
                context_seed["intake_seed"]["topics"],
            )
            self.assertEqual(
                "缺少核心能力可比口径",
                context_seed["intake_seed"]["gaps"][0]["gap"],
            )
            preference = json.loads(
                (project / "analysis/preference_confirmation_report.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertFalse(preference["confirmation_required"])
            self.assertEqual("not-required", preference["confirmation_status"])
            self.assertEqual([], preference["confirmed_fields"])
            timing = json.loads(
                (project / "analysis/workflow_timing.json").read_text(encoding="utf-8")
            )
            self.assertEqual("completed", timing["stages"][0]["status"])

            receipt = json.loads(
                (project / "analysis/create_contract_receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("ready-for-context", receipt["status"])
            self.assertEqual("full-create", receipt["workflow_route"])
            self.assertEqual(6, receipt["slides"])
            self.assertEqual("disabled", receipt["speaker_notes"])
            self.assertEqual("chat-fallback", receipt["interaction_mode"])
            self.assertEqual("not-applicable", receipt["template_adherence"])

            repeated = ProjectManager().compile_create_contract(project)
            self.assertTrue(repeated["existing"])

    def test_compile_create_contract_derives_brand_recompose_from_template_input(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            inputs = base / "ppt-pro-inputs"
            inputs.mkdir()
            (inputs / "manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": "ppt-pro-inputs/template/selected.pptx",
                                "sha256": "a" * 64,
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "template-derived",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "使用已选模板生成两页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                    "template_adherence": "brand-recompose",
                }
            )
            contract_path.write_text(json.dumps(contract), encoding="utf-8")

            ProjectManager().compile_create_contract(project)

            spec = json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )
            self.assertEqual("brand-recompose", spec["template_adherence"])

    def test_compile_rejects_compiler_scope_tamper_and_restores_pending_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "scope-bound",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            receipt_path = project / "analysis/create_contract_receipt.json"
            original_contract = json.loads(contract_path.read_text(encoding="utf-8"))
            original_contract.update(
                {
                    "user_request": "生成两页决策材料",
                    "scenario": "投资决策",
                    "core_request": "说明结论、证据和条件",
                }
            )
            pending_bytes = receipt_path.read_bytes()
            mutations = (
                ("workflow_route", "full-create"),
                ("slides", 3),
                ("speaker_notes", "requested"),
                ("interaction_mode", "catalyst-front-door"),
                ("template_adherence", "brand-recompose"),
            )
            for field, value in mutations:
                with self.subTest(field=field):
                    mutated = {**original_contract, field: value}
                    contract_path.write_text(json.dumps(mutated), encoding="utf-8")
                    with self.assertRaisesRegex(ValueError, "compiler-owned.*scope"):
                        ProjectManager().compile_create_contract(project)
                    self.assertEqual(pending_bytes, receipt_path.read_bytes())
                    self.assertFalse((project / "intake_assessment.json").exists())
                    self.assertFalse((project / "presentation_spec.json").exists())
            contract_path.write_text(json.dumps(original_contract), encoding="utf-8")
            inputs = base / "ppt-pro-inputs"
            inputs.mkdir()
            (inputs / "manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": "ppt-pro-inputs/template/late.pptx",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "template policy changed"):
                ProjectManager().compile_create_contract(project)
            self.assertEqual(pending_bytes, receipt_path.read_bytes())

    def test_compile_requires_exact_nonblocking_open_decision_items(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "open-decisions",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            base_contract = json.loads(contract_path.read_text(encoding="utf-8"))
            base_contract.update(
                {
                    "user_request": "生成两页决策材料",
                    "scenario": "投资决策",
                    "core_request": "说明结论、证据和条件",
                }
            )
            invalid_items = (
                "not-an-object",
                {"id": "D1", "question": "是否采用？", "blocking": False},
                {
                    "id": "D1",
                    "question": "是否采用？",
                    "blocking": False,
                    "impact": "影响结论",
                    "invented": "second authority",
                },
                {
                    "id": "D1",
                    "question": "是否采用？",
                    "blocking": True,
                    "impact": "阻断生成",
                },
            )
            for item in invalid_items:
                with self.subTest(item=item):
                    contract_path.write_text(
                        json.dumps({**base_contract, "open_decisions": [item]}),
                        encoding="utf-8",
                    )
                    with self.assertRaisesRegex(ValueError, "open_decisions"):
                        ProjectManager().compile_create_contract(project)

    def test_explicit_style_fallback_rebinds_the_canonical_create_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            inputs = base / "ppt-pro-inputs"
            inputs.mkdir()
            (inputs / "manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": "ppt-pro-inputs/template/selected.pptx",
                                "sha256": "a" * 64,
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            manager = ProjectManager()
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = manager.bootstrap_create(
                    "template-fallback",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "使用已选模板生成两页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                }
            )
            contract_path.write_text(json.dumps(contract), encoding="utf-8")
            manager.compile_create_contract(project)
            failure_report = project / "analysis/template_prepare_report.json"
            failure_report.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.template-prepare-report.v1",
                        "status": "failed",
                        "issues": ["native Layout has no reusable content surface"],
                    }
                ),
                encoding="utf-8",
            )

            result = manager.apply_template_style_fallback(
                project,
                {
                    "decision": "approved",
                    "user_response": "同意降级为 style-only 视觉参考",
                    "presented_at": "2026-08-10T20:00:00+08:00",
                    "user_response_received_at": "2026-08-10T20:00:05+08:00",
                    "approval_fingerprint": "b" * 64,
                    "failure_evidence": {
                        "issues": ["native Layout has no reusable content surface"],
                        "files": [
                            {
                                "path": "analysis/template_prepare_report.json",
                                "sha256": sha256_file(failure_report),
                            }
                        ],
                    },
                },
            )

            self.assertEqual("ready-for-context", result["status"])
            spec = json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )
            intake = json.loads(
                (project / "intake_assessment.json").read_text(encoding="utf-8")
            )
            receipt = json.loads(
                (project / "analysis/create_contract_receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("style-only", spec["template_adherence"])
            self.assertEqual(
                "style-only",
                intake["recommendations"]["template_adherence"],
            )
            self.assertEqual(
                sha256_file(project / "presentation_spec.json"),
                receipt["presentation_spec_sha256"],
            )
            self.assertEqual(
                "passed",
                json.loads(
                    (project / "analysis/preference_confirmation_report.json").read_text(
                        encoding="utf-8"
                    )
                )["status"],
            )
            approval = json.loads(
                (project / "analysis/template_style_fallback_approval.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("approved", approval["status"])
            self.assertEqual("brand-recompose", approval["previous_template_adherence"])
            self.assertEqual("style-only", approval["template_adherence"])

    def test_compile_create_contract_derives_not_applicable_without_template(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "no-template-derived",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "生成两页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                    "template_adherence": "not-applicable",
                }
            )
            contract_path.write_text(json.dumps(contract), encoding="utf-8")

            ProjectManager().compile_create_contract(project)

            spec = json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )
            self.assertEqual("not-applicable", spec["template_adherence"])

    def test_compile_create_contract_does_not_invent_intake_semantics(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "semantic-boundary",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "生成两页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                    "visual_style": "",
                }
            )
            contract_path.write_text(json.dumps(contract), encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "visual_style"):
                ProjectManager().compile_create_contract(project)

            contract["visual_style"] = "professional-finance"
            contract["material_inventory"] = [
                {
                    "display_name": "source.pdf",
                    "reference": "sources/source.pdf",
                    "format": "pdf",
                    "role": "content-source",
                    "readability": "readable",
                    "supports_topics": ["公司定位"],
                }
            ]
            contract_path.write_text(json.dumps(contract), encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "role_basis"):
                ProjectManager().compile_create_contract(project)

    def test_compile_create_contract_removes_partial_outputs_on_invalid_enum(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )
            with mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir):
                bootstrap = ProjectManager().bootstrap_create(
                    "invalid-contract",
                    "direct-create",
                    2,
                    base_dir=str(base),
                    doctor={
                        "status": "passed",
                        "core_ready": True,
                        "core_qualified": True,
                    },
                )
            project = Path(str(bootstrap["project"]))
            contract_path = project / "analysis/create_contract.json"
            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract.update(
                {
                    "user_request": "生成两页公司介绍",
                    "scenario": "公司介绍",
                    "core_request": "说明公司定位与核心能力",
                    "consumption_mode": "invalid-mode",
                }
            )
            contract_path.write_text(
                json.dumps(contract, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            preserved_reports = {
                project / "analysis/intake_guidance_report.json": b"preserved-intake-report\n",
                project / "analysis/preference_confirmation_report.json": b"preserved-preference-report\n",
            }
            for path, content in preserved_reports.items():
                path.write_bytes(content)

            with self.assertRaisesRegex(RuntimeError, "intake guidance gate failed"):
                ProjectManager().compile_create_contract(project)

            for relative in (
                "intake_assessment.json",
                "presentation_spec.json",
            ):
                self.assertFalse((project / relative).exists(), relative)
            for path, content in preserved_reports.items():
                self.assertEqual(content, path.read_bytes())
            pending_receipt = json.loads(
                (project / "analysis/create_contract_receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("pending-contract", pending_receipt["status"])

    def test_project_bootstrap_create_removes_its_partial_project_on_failure(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            base = Path(temporary_directory)
            manager = ProjectManager()
            original = manager.scaffold_artifact
            scaffold_dir = (
                REPO_ROOT
                / "skills/catalyst-ppt-pro/assets/presentation-engine/templates/scaffolds"
            )

            def fail_on_lock(project_path: str, artifact: str) -> str:
                if artifact == "spec_lock":
                    raise RuntimeError("forced scaffold failure")
                return original(project_path, artifact)

            with (
                mock.patch.object(project_specs, "SCAFFOLD_DIR", scaffold_dir),
                mock.patch.object(
                    manager,
                    "scaffold_artifact",
                    side_effect=fail_on_lock,
                ),
            ):
                with self.assertRaisesRegex(RuntimeError, "forced scaffold failure"):
                    manager.bootstrap_create(
                        "rollback-demo",
                        "direct-create",
                        2,
                        base_dir=str(base),
                        doctor={
                            "status": "passed",
                            "core_ready": True,
                            "core_qualified": True,
                        },
                    )
            self.assertEqual([], list(base.iterdir()))

    def test_marker_mid_fails_before_pptx_export(self) -> None:
        root = ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<defs><marker id="arrow" orient="auto">'
            '<path d="M 0 0 L 10 5 L 0 10 Z"/></marker></defs>'
            '<path d="M 0 0 L 10 10 L 20 0" marker-mid="url(#arrow)"/>'
            '</svg>'
        )
        failures = project_marker_errors(root)
        self.assertTrue(any("marker-mid" in item for item in failures), failures)

    def test_curved_path_marker_fails_before_pptx_export(self) -> None:
        root = ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<defs><marker id="arrow" orient="auto" markerWidth="10" markerHeight="10">'
            '<path d="M 0 0 L 10 5 L 0 10 Z" fill="#00A7A5"/>'
            '</marker></defs>'
            '<path id="loop-arrow" d="M 480 226 C 530 188 643 188 696 225" '
            'fill="none" stroke="#00A7A5" stroke-width="3" '
            'marker-end="url(#arrow)"/>'
            '</svg>'
        )
        failures = project_marker_errors(root)
        self.assertTrue(any("curved path" in item for item in failures), failures)
        self.assertTrue(any("explicit editable arrowhead" in item for item in failures), failures)

    def test_plain_line_and_linear_path_markers_remain_export_compatible(self) -> None:
        for element in (
            '<line id="straight-line" x1="10" y1="10" x2="100" y2="10"',
            '<path id="linear-path" d="M 10 20 L 100 20"',
        ):
            with self.subTest(element=element):
                root = ET.fromstring(
                    '<svg xmlns="http://www.w3.org/2000/svg">'
                    '<defs><marker id="arrow" orient="auto" markerWidth="10" markerHeight="10">'
                    '<path d="M 0 0 L 10 5 L 0 10 Z" fill="#00A7A5"/>'
                    '</marker></defs>'
                    f'{element} fill="none" stroke="#00A7A5" stroke-width="3" '
                    'marker-end="url(#arrow)"/>'
                    '</svg>'
                )
                self.assertEqual([], project_marker_errors(root))

    def test_project_import_resolves_relative_project_before_running_child_tools(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            project = root / "project"
            source = root / "source.pptx"
            project.mkdir()
            source.write_bytes(b"pptx")
            manager = ProjectManager()
            previous = Path.cwd()
            try:
                os.chdir(root)
                with (
                    mock.patch.object(manager, "_import_pptx_intake") as intake,
                    mock.patch.object(manager, "_import_presentation"),
                ):
                    summary = manager.import_sources(
                        "project",
                        ["source.pptx"],
                        copy=True,
                    )
            finally:
                os.chdir(previous)

            archived = Path(summary["archived"][0])
            self.assertTrue(archived.is_absolute())
            self.assertEqual(project.resolve(), intake.call_args.args[1])
            self.assertEqual(archived, intake.call_args.args[0])

    def test_validator_counts_inherited_source_notes_without_plan_notes_fields(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            source = Path(temporary_directory) / "source.pptx"
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr(
                    "[Content_Types].xml",
                    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                    '<Override PartName="/ppt/presentation.xml" '
                    'ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
                    '</Types>',
                )
                archive.writestr(
                    "_rels/.rels",
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                    '<Relationship Id="rId1" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
                    'Target="ppt/presentation.xml"/>'
                    '</Relationships>',
                )
                archive.writestr(
                    "ppt/presentation.xml",
                    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/'
                    'officeDocument/2006/relationships"><p:sldIdLst>'
                    '<p:sldId id="256" r:id="rId1"/>'
                    '<p:sldId id="257" r:id="rId2"/>'
                    '</p:sldIdLst></p:presentation>',
                )
                archive.writestr(
                    "ppt/_rels/presentation.xml.rels",
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                    'relationships"><Relationship Id="rId1" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                    'relationships/slide" Target="slides/slide4.xml"/>'
                    '<Relationship Id="rId2" '
                    'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                    'relationships/slide" Target="slides/slide7.xml"/>'
                    '</Relationships>',
                )
                for part, notes_part, note_text in ((4, 8, "保留讲稿"), (7, 9, "")):
                    archive.writestr(f"ppt/slides/slide{part}.xml", "<p:sld/>")
                    archive.writestr(
                        f"ppt/slides/_rels/slide{part}.xml.rels",
                        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                        'relationships"><Relationship Id="rId1" '
                        'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                        f'relationships/notesSlide" Target="../notesSlides/notesSlide{notes_part}.xml"/>'
                        '</Relationships>',
                    )
                    archive.writestr(
                        f"ppt/notesSlides/notesSlide{notes_part}.xml",
                        '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/'
                        '2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/'
                        '2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr>'
                        '<p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r>'
                        f'<a:t>{note_text}</a:t></a:r></a:p></p:txBody></p:sp>'
                        '</p:spTree></p:cSld></p:notes>',
                    )

            inherited = _source_note_slides(source)
            self.assertEqual({1}, inherited)
            plan = {
                "slides": [
                    {"source_slide": 1},
                    {"source_slide": 2, "notes": "新增讲稿"},
                ]
            }
            self.assertEqual(2, _expected_note_sections(plan, inherited))

    def test_transactional_publish_replaces_only_managed_roster(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            output = root / "workspace"
            staged = root / "staged"
            (output / "svg").mkdir(parents=True)
            (output / "assets").mkdir()
            (staged / "svg").mkdir(parents=True)

            (output / "svg" / "slide_01.svg").write_text(
                '<svg><image href="../assets/old.png"/></svg>',
                encoding="utf-8",
            )
            (output / "assets" / "old.png").write_bytes(b"old")
            (output / "analyst-notes.md").write_text("preserve", encoding="utf-8")
            (staged / "svg" / "slide_01.svg").write_text(
                "<svg><text>new</text></svg>",
                encoding="utf-8",
            )
            (staged / "conversion-report.json").write_text(
                "{}\n",
                encoding="utf-8",
            )

            publish_staged_workspace(output, staged)

            self.assertEqual(
                "<svg><text>new</text></svg>",
                (output / "svg" / "slide_01.svg").read_text(encoding="utf-8"),
            )
            self.assertFalse((output / "assets" / "old.png").exists())
            self.assertEqual(
                "preserve",
                (output / "analyst-notes.md").read_text(encoding="utf-8"),
            )

    def test_existing_notes_relationship_is_reused_by_part_name(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            package = Path(temporary_directory)
            rels = package / "ppt" / "slides" / "_rels" / "slide3.xml.rels"
            rels.parent.mkdir(parents=True)
            rels.write_text(
                '<?xml version="1.0" encoding="UTF-8"?>'
                f'<Relationships xmlns="{REL_NS}">'
                '<Relationship Id="rId8" '
                f'Type="{native_enhance.NOTES_REL_TYPE}" '
                'Target="../notesSlides/notesSlide7.xml"/>'
                "</Relationships>",
                encoding="utf-8",
            )
            note = package / "note.md"
            note.write_text("# Existing note\nPreserve its relationship.", encoding="utf-8")
            slide = SlidePart(index=1, part_name="ppt/slides/slide3.xml", slide_number=3)

            with mock.patch.object(native_enhance, "_ensure_notes_master"):
                notes_part = native_enhance._apply_notes(package, slide, note)

            self.assertEqual("ppt/notesSlides/notesSlide7.xml", notes_part)
            self.assertIn(
                'Target="../notesSlides/notesSlide7.xml"',
                rels.read_text(encoding="utf-8"),
            )
            self.assertTrue(
                (package / "ppt" / "notesSlides" / "notesSlide7.xml").is_file()
            )

    def test_template_fill_preserves_source_notes_with_collision_free_part_number(self) -> None:
        notes_master_type = (
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster"
        )
        source_notes = b"<p:notes xmlns:p='http://schemas.openxmlformats.org/presentationml/2006/main'/>"
        source_notes_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<Relationships xmlns="{REL_NS}">'
            f'<Relationship Id="rId1" Type="{notes_master_type}" '
            'Target="../notesMasters/notesMaster1.xml"/>'
            f'<Relationship Id="rId2" Type="{SLIDE_REL_TYPE}" '
            'Target="../slides/slide2.xml"/>'
            "</Relationships>"
        ).encode("utf-8")
        source_slide_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<Relationships xmlns="{REL_NS}">'
            f'<Relationship Id="rId4" Type="{NOTES_SLIDE_REL_TYPE}" '
            'Target="../notesSlides/notesSlide2.xml"/>'
            "</Relationships>"
        ).encode("utf-8")
        entries = {
            "ppt/notesSlides/notesSlide2.xml": source_notes,
            "ppt/notesSlides/_rels/notesSlide2.xml.rels": source_notes_rels,
            "ppt/notesSlides/notesSlide7.xml": b"reserved",
        }

        self.assertEqual(7, _max_notes_slide_number(entries))
        output_rels, note_entries = _slide_rels_with_notes(
            source_slide_rels,
            source_slide_part="ppt/slides/slide2.xml",
            slide_number=11,
            notes_number=8,
            notes_text="",
            notes_master_target="../notesMasters/notesMaster1.xml",
            entries=entries,
        )

        self.assertEqual(source_notes, note_entries["ppt/notesSlides/notesSlide8.xml"])
        cloned_rels = ET.fromstring(
            note_entries["ppt/notesSlides/_rels/notesSlide8.xml.rels"]
        )
        slide_targets = [
            rel.attrib["Target"]
            for rel in cloned_rels.findall(_qn(REL_NS, "Relationship"))
            if rel.attrib.get("Type") == SLIDE_REL_TYPE
        ]
        self.assertEqual(["../slides/slide11.xml"], slide_targets)
        self.assertIn(b'../notesSlides/notesSlide8.xml', output_rels)
        self.assertIn(
            b'../slides/slide2.xml',
            entries["ppt/notesSlides/_rels/notesSlide2.xml.rels"],
        )

    def test_template_fill_explicit_notes_replace_source_notes(self) -> None:
        source_slide_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<Relationships xmlns="{REL_NS}">'
            f'<Relationship Id="rId4" Type="{NOTES_SLIDE_REL_TYPE}" '
            'Target="../notesSlides/notesSlide2.xml"/>'
            "</Relationships>"
        ).encode("utf-8")
        entries = {
            "ppt/notesSlides/notesSlide2.xml": b"old notes",
            "ppt/notesSlides/_rels/notesSlide2.xml.rels": (
                '<?xml version="1.0" encoding="UTF-8"?>'
                f'<Relationships xmlns="{REL_NS}">'
                f'<Relationship Id="rId1" Type="{SLIDE_REL_TYPE}" '
                'Target="../slides/slide2.xml"/>'
                "</Relationships>"
            ).encode("utf-8"),
        }

        output_rels, note_entries = _slide_rels_with_notes(
            source_slide_rels,
            source_slide_part="ppt/slides/slide2.xml",
            slide_number=11,
            notes_number=3,
            notes_text="Replacement speaker note",
            notes_master_target=None,
            entries=entries,
        )

        self.assertIn("ppt/notesSlides/notesSlide3.xml", note_entries)
        self.assertNotEqual(b"old notes", note_entries["ppt/notesSlides/notesSlide3.xml"])
        self.assertIn(b'../notesSlides/notesSlide3.xml', output_rels)

    def test_template_fill_fails_closed_when_source_notes_are_incomplete(self) -> None:
        source_slide_rels = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            f'<Relationships xmlns="{REL_NS}">'
            f'<Relationship Id="rId4" Type="{NOTES_SLIDE_REL_TYPE}" '
            'Target="../notesSlides/notesSlide2.xml"/>'
            "</Relationships>"
        ).encode("utf-8")

        with self.assertRaisesRegex(RuntimeError, "Source notes relationships are missing"):
            _slide_rels_with_notes(
                source_slide_rels,
                source_slide_part="ppt/slides/slide2.xml",
                slide_number=11,
                notes_number=3,
                notes_text="",
                notes_master_target=None,
                entries={"ppt/notesSlides/notesSlide2.xml": b"notes"},
            )

    def test_tolerant_missing_picture_is_localized_but_strict_rethrows(self) -> None:
        error = MediaResolutionError("missing embedded image")
        node = SimpleNamespace(xml=object(), xfrm=object())
        tolerant = _PictureContext(strict=False)
        with (
            mock.patch.object(slide_to_svg, "convert_picture", side_effect=error),
            mock.patch.object(
                slide_to_svg,
                "_fallback_node_svg",
                return_value="<g data-placeholder='1'/>",
            ),
        ):
            result = slide_to_svg._convert_picture(
                node,
                tolerant,
                top_level=True,
            )

        self.assertEqual("<g data-placeholder='1'/>", result)
        self.assertEqual("object-replaced", tolerant.diagnostics[0][0])

        strict = _PictureContext(strict=True)
        with mock.patch.object(
            slide_to_svg,
            "convert_picture",
            side_effect=error,
        ):
            with self.assertRaises(MediaResolutionError):
                slide_to_svg._convert_picture(node, strict, top_level=True)

    def test_axis_reflection_is_explicit_and_maps_text_axis(self) -> None:
        self.assertTrue(
            _is_unit_axis_reflection(parse_transform_operations("scale(-1 1)"))
        )
        self.assertFalse(
            _is_unit_axis_reflection(parse_transform_operations("rotate(180)"))
        )
        context = ConvertContext(
            use_transform_matrix=True,
            transform_matrix=(-1.0, 0.0, 0.0, 1.0, 100.0, 0.0),
        )
        self.assertEqual((True, True, False), _text_axis_transform(context))


if __name__ == "__main__":
    unittest.main()
