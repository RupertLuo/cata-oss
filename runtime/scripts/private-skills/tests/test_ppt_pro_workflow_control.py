#!/usr/bin/env python3
"""Boundary: deterministic PPT project workflow-control behavior tests."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import zipfile

from jsonschema import Draft202012Validator


SKILL_ROOT = Path(__file__).resolve().parents[3] / "skills" / "catalyst-ppt-pro"
SCRIPT = SKILL_ROOT / "scripts" / "author" / "workflow_control.py"
SPEC = importlib.util.spec_from_file_location("ppt_workflow_control_tested", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
WORKFLOW = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKFLOW)
PAGE_CONTEXT_SPEC = importlib.util.spec_from_file_location(
    "ppt_page_geometry_context_tested",
    SKILL_ROOT / "scripts" / "plan" / "page_geometry_context.py",
)
assert PAGE_CONTEXT_SPEC is not None and PAGE_CONTEXT_SPEC.loader is not None
PAGE_CONTEXT = importlib.util.module_from_spec(PAGE_CONTEXT_SPEC)
PAGE_CONTEXT_SPEC.loader.exec_module(PAGE_CONTEXT)
TEMPLATE_REGISTRY_SPEC = importlib.util.spec_from_file_location(
    "ppt_template_registry_tested",
    SKILL_ROOT / "scripts" / "template" / "template_registry.py",
)
assert TEMPLATE_REGISTRY_SPEC is not None and TEMPLATE_REGISTRY_SPEC.loader is not None
TEMPLATE_REGISTRY = importlib.util.module_from_spec(TEMPLATE_REGISTRY_SPEC)
TEMPLATE_REGISTRY_SPEC.loader.exec_module(TEMPLATE_REGISTRY)


HOST_LIFECYCLE_KEYS = {
    "controller_contract",
    "controller_tool_name",
    "continue_argv",
    "host_agent_id",
    "on_spawn_failure",
    "on_spawn_success",
    "spawn_args",
    "target_agent_ids",
    "wait",
}


def assert_domain_action(test: unittest.TestCase, value: object, path: str = "action") -> None:
    """Reject host Agent lifecycle protocol from task-local Skill actions."""
    if isinstance(value, dict):
        forbidden = HOST_LIFECYCLE_KEYS.intersection(value)
        test.assertEqual(set(), forbidden, f"{path} contains host lifecycle keys")
        for key, child in value.items():
            assert_domain_action(test, child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            assert_domain_action(test, child, f"{path}[{index}]")
    elif isinstance(value, str):
        test.assertNotEqual("agent-work", value, f"{path} selects a host lifecycle operation")


def candidate_dispatch(item: dict[str, object]) -> dict[str, object]:
    reference = item["work_item"]
    assert isinstance(reference, dict)
    payload = json.loads(Path(str(reference["dispatch_path"])).read_text(encoding="utf-8"))
    assert isinstance(payload, dict)
    return payload


def planning_slide_schema(schema: dict[str, object], page: str) -> dict[str, object]:
    properties = schema["properties"]
    assert isinstance(properties, dict)
    slides = properties["slides"]
    assert isinstance(slides, dict)
    slots = slides["properties"]
    assert isinstance(slots, dict)
    slot = slots[page]
    assert isinstance(slot, dict)
    reference = slot["$ref"]
    assert isinstance(reference, str)
    definitions = schema["$defs"]
    assert isinstance(definitions, dict)
    resolved = definitions[reference.rsplit("/", 1)[-1]]
    assert isinstance(resolved, dict)
    return resolved


def candidate_check_result(
    project: Path,
    output: Path,
    identifier: str,
    *,
    status: str = "passed",
    failures: list[object] | None = None,
    quality: dict[str, object] | None = None,
    geometry: dict[str, object] | None = None,
    financial_text: dict[str, object] | None = None,
) -> tuple[dict[str, object], dict[str, object]]:
    """Build the complete validator contract used by workflow transaction tests."""
    def typed_findings(
        values: list[object] | None,
        *,
        severity: str,
        prefix: str,
    ) -> list[dict[str, object]]:
        result: list[dict[str, object]] = []
        for index, raw in enumerate(values or [], start=1):
            item = dict(raw) if isinstance(raw, dict) else {"message": str(raw)}
            item.setdefault("id", f"{prefix}-{index}")
            item.setdefault("severity", severity)
            result.append(item)
        return result

    def typed_section(
        value: dict[str, object] | None,
    ) -> dict[str, object]:
        section = dict(value or {"status": "passed", "failures": []})
        section["failures"] = typed_findings(
            section.get("failures") if isinstance(section.get("failures"), list) else [],
            severity="Hard",
            prefix="test-hard",
        )
        section["warnings"] = typed_findings(
            section.get("warnings") if isinstance(section.get("warnings"), list) else [],
            severity="Advisory",
            prefix="test-advisory",
        )
        return section

    source_hash = WORKFLOW.sha256(output)
    page = output.stem
    record = {
        "path": output.relative_to(project).as_posix(),
        "sha256": source_hash,
        "candidate_id": identifier,
    }
    return record, {
        "schema": "catalyst.page-candidate-check.v2",
        "status": status,
        "page": page,
        "candidate_id": identifier,
        "candidate_source": record["path"],
        "candidate_source_sha256": source_hash,
        "inputs": WORKFLOW.AUTHORING.candidate_check_inputs(
            project,
            record,
            page=page,
        ),
        "mechanical_repairs": [],
        "quality": typed_section(quality),
        "geometry": typed_section(geometry),
        "financial_text": typed_section(financial_text),
        "failures": typed_findings(
            failures,
            severity="Hard",
            prefix="test-candidate",
        ),
    }


class WorkflowControlTests(unittest.TestCase):
    @staticmethod
    def write_fresh_create_receipt(project: Path) -> None:
        """Write the current hash-bound receipt used by post-Create fixtures."""
        contract_path = project / "analysis/create_contract.json"
        contract = json.loads(contract_path.read_text(encoding="utf-8"))
        spec_path = project / "presentation_spec.json"
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        spec.setdefault("schema_version", 1)
        spec.setdefault("speaker_notes", contract.get("speaker_notes"))
        spec.setdefault("template_adherence", contract.get("template_adherence"))
        spec_path.write_text(json.dumps(spec) + "\n", encoding="utf-8")
        intake_path = project / "intake_assessment.json"
        intake_path.write_text(
            json.dumps({"interaction_mode": contract.get("interaction_mode")}) + "\n",
            encoding="utf-8",
        )
        intake_report = project / "analysis/intake_guidance_report.json"
        preference_report = project / "analysis/preference_confirmation_report.json"
        intake_report.write_text('{"status":"passed"}\n', encoding="utf-8")
        preference_report.write_text('{"status":"passed"}\n', encoding="utf-8")
        length = spec.get("length")
        receipt = {
            "schema": WORKFLOW.PROJECT_MANAGER.CREATE_CONTRACT_RECEIPT_SCHEMA,
            "status": "ready-for-context",
            "workflow_route": spec.get("workflow_route"),
            "slides": length.get("slides") if isinstance(length, dict) else None,
            "speaker_notes": spec.get("speaker_notes"),
            "interaction_mode": contract.get("interaction_mode"),
            "template_adherence": spec.get("template_adherence"),
            "contract_sha256": WORKFLOW.sha256(contract_path),
            "intake_assessment_sha256": WORKFLOW.sha256(intake_path),
            "presentation_spec_sha256": WORKFLOW.sha256(spec_path),
            "intake_report_sha256": WORKFLOW.sha256(intake_report),
            "preference_report_sha256": WORKFLOW.sha256(preference_report),
            "intake_gate_status": "passed",
            "preference_gate_status": "passed",
        }
        WORKFLOW.write_json(project / "analysis/create_contract_receipt.json", receipt)

    def test_closeout_exposes_exactly_five_release_error_families(self) -> None:
        self.assertEqual(
            {
                "pptx-missing-corrupt-or-unopenable",
                "requested-page-missing-or-key-page-blank",
                "severe-layout-disorder-body-unreadable",
                "confirmed-key-fact-number-unit-period-or-source-error",
                "explicit-non-negotiable-requirement-violated",
            },
            set(WORKFLOW.REFINEMENT_CLOSEOUT.RELEASE_ERROR_KINDS),
        )

    def test_closeout_release_report_enforces_status_and_fingerprint_invariants(self) -> None:
        error = WORKFLOW.REFINEMENT_CLOSEOUT._release_error(
            "requested-page-missing-or-key-page-blank",
            "P02 is missing",
        )
        self.assertTrue(
            WORKFLOW.REFINEMENT_CLOSEOUT.release_errors_are_valid(
                {"status": "quality-blocked", "release_errors": [error]}
            )
        )
        self.assertFalse(
            WORKFLOW.REFINEMENT_CLOSEOUT.release_errors_are_valid(
                {"status": "passed", "release_errors": [error]}
            )
        )
        self.assertFalse(
            WORKFLOW.REFINEMENT_CLOSEOUT.release_errors_are_valid(
                {"status": "quality-blocked", "release_errors": []}
            )
        )
        tampered = {**error, "reason": "different reason"}
        self.assertFalse(
            WORKFLOW.REFINEMENT_CLOSEOUT.release_errors_are_valid(
                {"status": "quality-blocked", "release_errors": [tampered]}
            )
        )

    def test_closeout_legacy_review_state_converges_to_one_deterministic_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {"status": "review-ready"},
            )

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("--prepare-review", action["argv"])

    def test_closeout_technical_failure_is_not_reclassified_as_release_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.prepare_closeout_authoring_evidence(project)
            spec = WORKFLOW.read_object(project / "presentation_spec.json")
            assert spec is not None
            spec["workflow_route"] = "revise-existing"
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            receipt_path = project / "analysis/page-authoring/P01.receipt.json"
            receipt = WORKFLOW.read_object(receipt_path)
            assert receipt is not None
            tampered = {**receipt, "svg_sha256": "0" * 64}
            WORKFLOW.write_json(receipt_path, tampered)

            with (
                mock.patch.object(
                    sys,
                    "argv",
                    ["refinement-closeout", str(project)],
                ),
                redirect_stdout(io.StringIO()),
                redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(1, WORKFLOW.REFINEMENT_CLOSEOUT.main())

            report = WORKFLOW.read_object(
                project / "analysis/refinement_closeout_report.json"
            )
            self.assertEqual("failed", report["status"])
            self.assertEqual("input-trust", report["failure_scope"])
            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("release_error", action)
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())

            WORKFLOW.write_json(receipt_path, receipt)
            self.assertEqual(
                "run-closeout",
                WORKFLOW.closeout_main_action(project)["kind"],
            )

    def test_closeout_reruns_instead_of_replaying_a_stale_technical_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "failed",
                    "failure_scope": "input-trust",
                    "failure_reason": "old receipt mismatch",
                    "source_fingerprint": {"digest": "stale"},
                },
            )

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])

    def test_closeout_diagnostic_trust_failure_is_not_replayed_as_terminal(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.prepare_closeout_authoring_evidence(project)
            spec = WORKFLOW.read_object(project / "presentation_spec.json")
            assert spec is not None
            spec["workflow_route"] = "revise-existing"
            WORKFLOW.write_json(project / "presentation_spec.json", spec)

            with (
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "build_steps",
                    return_value=[("final-svg-diagnostics", ["quality-check"])],
                ),
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "run_step",
                    return_value=(0, 0.01, []),
                ),
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "_quality_diagnostics",
                    side_effect=RuntimeError("final SVG quality report is stale"),
                ),
                mock.patch.object(
                    sys,
                    "argv",
                    ["refinement-closeout", str(project)],
                ),
                redirect_stdout(io.StringIO()),
                redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(1, WORKFLOW.REFINEMENT_CLOSEOUT.main())

            action = WORKFLOW.closeout_main_action(project)
            self.assertEqual("run-closeout", action["kind"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())

    def test_closeout_terminal_failure_closes_the_timing_interval(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "presentation_spec.json",
                {"workflow_route": "full-create"},
            )
            now = time.monotonic_ns()
            stages = [
                {
                    "stage": stage,
                    "status": "completed",
                    "duration_ms": 1,
                }
                for stage in ("intake", "context", "planning", "authoring")
            ]
            stages.append(
                {
                    "stage": "closeout",
                    "status": "inProgress",
                    "started_monotonic_ns": now,
                }
            )
            WORKFLOW.write_json(
                WORKFLOW.AUTHORING.WORKFLOW_TIMING.output_path(project, "create"),
                {
                    "schema": "catalyst.ppt-workflow-timing.v3",
                    "route": "create",
                    "status": "running",
                    "stages": stages,
                    "pauses": [],
                    "candidate_waits": [],
                },
            )
            with (
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "authoring_trust_failures",
                    return_value=["P01 receipt is stale"],
                ),
                mock.patch.object(
                    sys,
                    "argv",
                    ["refinement-closeout", str(project)],
                ),
            ):
                self.assertEqual(1, WORKFLOW.REFINEMENT_CLOSEOUT.main())

            timing = WORKFLOW.AUTHORING.WORKFLOW_TIMING.load(project, "create")
            self.assertEqual("completed", timing["stages"][-1]["status"])
            self.assertEqual("completed", timing["status"])

    def test_closeout_export_command_failure_is_technical_not_a_release_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            project.mkdir(parents=True, exist_ok=True)
            outcomes = [
                (0, 0.1, []),
                (17, 0.1, ["converter process exited unexpectedly"]),
            ]
            with (
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "authoring_trust_failures",
                    return_value=[],
                ),
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "authoring_diagnostics",
                    return_value=[],
                ),
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "_quality_diagnostics",
                    return_value=[],
                ),
                mock.patch.object(
                    WORKFLOW.REFINEMENT_CLOSEOUT,
                    "run_step",
                    side_effect=outcomes,
                ),
                mock.patch.object(
                    sys,
                    "argv",
                    ["refinement-closeout", str(project)],
                ),
            ):
                self.assertEqual(17, WORKFLOW.REFINEMENT_CLOSEOUT.main())

            report = WORKFLOW.read_object(
                project / "analysis/refinement_closeout_report.json"
            )
            self.assertEqual("failed", report["status"])
            self.assertEqual("deterministic-command", report["failure_scope"])
            self.assertEqual([], report["release_errors"])

    def test_closeout_detects_a_missing_requested_page_in_the_actual_pptx(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            export = project / "exports/final.pptx"
            self.write_minimal_pptx(project, export, slides=1)
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": export.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(export),
                    },
                },
            )

            errors = WORKFLOW.REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(
                "requested-page-missing-or-key-page-blank",
                errors[0]["kind"],
            )

    def test_closeout_rejects_malformed_presentation_xml(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(export, "w") as package:
                package.writestr("[Content_Types].xml", "<Types/>")
                package.writestr("ppt/presentation.xml", "<p:presentation>")
                package.writestr("ppt/slides/slide1.xml", "<p:sld/>")
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": export.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(export),
                    },
                },
            )

            errors = WORKFLOW.REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(
                "pptx-missing-corrupt-or-unopenable",
                errors[0]["kind"],
            )

    def test_closeout_rejects_a_key_page_with_only_an_empty_shape(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            WORKFLOW.write_json(
                project / "deck_plan.json",
                {
                    "slide_count": 1,
                    "slides": [{"slide_number": 1, "role": "cover"}],
                },
            )
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(export, "w") as package:
                package.writestr("[Content_Types].xml", "<Types/>")
                package.writestr(
                    "ppt/presentation.xml",
                    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"/>',
                )
                package.writestr(
                    "ppt/slides/slide1.xml",
                    '<p:sld xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld><p:spTree><p:sp/>'
                    "</p:spTree></p:cSld></p:sld>",
                )
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": export.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(export),
                    },
                },
            )

            errors = WORKFLOW.REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(
                "requested-page-missing-or-key-page-blank",
                errors[0]["kind"],
            )

    def test_closeout_release_error_delivers_only_a_nonfinal_working_draft(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            export = project / "exports/final.pptx"
            self.write_minimal_pptx(project, export, slides=1)
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": export.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(export),
                    },
                },
            )
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "quality-blocked",
                    "output": str(export),
                    "output_sha256": WORKFLOW.sha256(export),
                    "release_errors": [
                        WORKFLOW.REFINEMENT_CLOSEOUT._release_error(
                            "severe-layout-disorder-body-unreadable",
                            "layout disorder makes the body unreadable",
                        )
                    ],
                },
            )

            with mock.patch.object(
                WORKFLOW.REFINEMENT_CLOSEOUT,
                "report_is_fresh",
                return_value=True,
            ):
                action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("stop-closeout-quality-blocker", action["kind"])
            self.assertEqual(
                "severe-layout-disorder-body-unreadable",
                action["release_error"],
            )
            self.assertEqual(str(export), action["output"])
            self.assertFalse(action["formal_delivery"])
            self.assertEqual("quality-blocked", action["delivery_status"])

    def test_candidate_ready_accepts_current_unassessed_density_without_terminal_failure(self) -> None:
        for attributes in ("", 'data-layout-text-overlap-exempt="true"'):
            with self.subTest(attributes=attributes), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=3)
                candidate = next(item for item in WORKFLOW.advance(project)["dispatches"] if item["page"] == "P02")
                plan = WORKFLOW.read_object(project / "deck_plan.json")
                plan["slides"][0]["role"] = "cover"
                plan["slides"][1].update({"role": "content", "density_budget": {}})
                WORKFLOW.write_json(project / "deck_plan.json", plan)
                spec = WORKFLOW.read_object(project / "presentation_spec.json")
                spec["information_density"] = "finance-dense"
                WORKFLOW.write_json(project / "presentation_spec.json", spec)
                identifier = str(candidate["candidate_id"])
                WORKFLOW.mark_candidate_work_started(project, identifier)
                svg = project / str(candidate["output_path"])
                svg.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                    f'<text x="80" y="180" {attributes}>Readable body content</text></svg>',
                    encoding="utf-8",
                )
                result = WORKFLOW.mark_candidate_ready(project, identifier)
                self.assertEqual("ready", result["status"])
                report = WORKFLOW.read_object(svg.with_name("P02.candidate-check.json"))
                self.assertEqual("passed", report["status"])
                self.assertEqual("blocked", report["density"]["status"])
                self.assertEqual(WORKFLOW.sha256(svg), report["density"]["svg_sha256"])
                self.assertFalse((project / "analysis/workflow-control/deterministic_failure.json").exists())
                gate = WORKFLOW.AUTHORING.CONTENT_DENSITY_GATE
                gate.require_diagnostic_report(report["density"], "P02", svg)
                for mutation in ({"svg_sha256": "wrong"}, {"page": "P03"},
                                 {"blockers": []}, {"blockers": [{"id": "invalid-deck_plan", "message": "bad input"}]},
                                 {"schema": "invalid"}, {"failures": ["not typed"]}):
                    with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                        gate.require_diagnostic_report({**report["density"], **mutation}, "P02", svg)

    def test_first_content_candidate_ignores_legacy_quantitative_budget_fields(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P02"
            )
            plan_path = project / "deck_plan.json"
            plan = WORKFLOW.read_object(plan_path)
            plan["slides"][0]["role"] = "cover"
            plan["slides"][1].update(
                {
                    "role": "content",
                    "density_budget": {
                        "density_profile": "company-industry",
                        "effective_body_chars_hard_min": 1,
                        "effective_body_chars_target_min": 1,
                        "effective_body_chars_target_max": 1000,
                        "quantitative_facts_min": 2,
                        "quantitative_fact_ids": ["F001", "F002"],
                    },
                    "content_surface": {"numeric_anchors": []},
                }
            )
            WORKFLOW.write_json(plan_path, plan)
            spec_path = project / "presentation_spec.json"
            spec = WORKFLOW.read_object(spec_path)
            spec["information_density"] = "finance-dense"
            WORKFLOW.write_json(spec_path, spec)
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, str(candidate["candidate_id"]))
            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="64,128,1152,568" viewBox="0 0 1280 720">'
                '<text x="80" y="180">Only one metric: 1</text></svg>\n',
                encoding="utf-8",
            )
            passed = {"status": "passed", "failures": []}
            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value=passed,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value=passed,
                ),
            ):
                result = WORKFLOW.mark_candidate_ready(
                    project,
                    str(candidate["candidate_id"]),
                )

            self.assertEqual("ready", result["status"])
            report = WORKFLOW.read_object(
                output.with_name("P02.candidate-check.json")
            )
            self.assertEqual("passed", report["status"])
            self.assertEqual([], report["failures"])
            self.assertEqual("passed", report["density"]["status"])
            state = WORKFLOW.load_state(project, create=False)
            stored = state["candidates"][str(candidate["candidate_id"])]
            self.assertNotIn("validation_attempts", stored)

    def test_non_consumable_candidate_is_replaced_without_a_repair_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P02"
            )
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg>\n", encoding="utf-8")
            record, report = candidate_check_result(
                project,
                output,
                identifier,
                status="failed",
                failures=[
                    {
                        "id": "malformed-svg-xml",
                        "severity": "Hard",
                        "message": "candidate SVG XML cannot be parsed",
                    }
                ],
            )
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=(record, report),
            ):
                result = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("failed", result["status"])
            self.assertEqual("candidate-not-consumable", result["reason"])
            self.assertNotEqual(identifier, result["replacement_candidate_id"])
            replacement = result["refill"]["new_dispatch"]
            self.assertEqual("P02", replacement["page"])
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("failed", state["candidates"][identifier]["status"])
            self.assertNotIn("repair", state["candidates"][identifier])
            self.assertNotIn("validation_attempts", state["candidates"][identifier])

    def test_mechanical_starter_only_candidate_refills_the_same_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P02"
            )
            identifier = str(candidate["candidate_id"])
            started = WORKFLOW.mark_candidate_work_started(project, identifier)
            self.assertTrue(started["accepted"])
            output = project / str(candidate["output_path"])
            starter = project / "analysis/layout-geometry/P02.starter.svg"
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                'data-catalyst-mechanical-shell="true" data-pptx-page-role="content">'
                '<rect id="pptx-background-P02" x="0" y="0" width="1280" height="720"/>'
                '<text id="pptx-title-P02" x="64" y="76">正文</text>'
                '<rect id="pptx-title-rule-P02" x="64" y="112" width="1152" height="2"/>'
                '</svg>\n',
                encoding="utf-8",
            )
            WORKFLOW.write_json(
                project / "analysis/layout-geometry/P02.candidate-scaffold.json",
                {
                    "starter_svg": {
                        "path": starter.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(starter),
                    },
                    "contract": {
                        "content_header": {"mode": "flat-main-title-only"}
                    },
                },
            )
            output.write_bytes(starter.read_bytes())
            passed = {"status": "passed", "failures": [], "warnings": []}

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"categories": {"introduced": {"issues": []}}}, []),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value=passed,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value=passed,
                ),
            ):
                result = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("failed", result["status"])
            self.assertEqual("candidate-not-consumable", result["reason"])
            self.assertEqual("P02", result["refill"]["new_dispatch"]["page"])
            check = WORKFLOW.read_object(
                output.with_name("P02.candidate-check.json")
            )
            self.assertEqual("failed", check["status"])
            self.assertEqual(
                "content-page-has-no-authored-body",
                check["failures"][0]["id"],
            )

    def test_candidate_replacements_fall_back_after_three_domain_rejections(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            dispatch = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P02"
            )
            identifiers: list[str] = []
            result: dict[str, object] = {}
            for attempt in range(3):
                identifier = str(dispatch["candidate_id"])
                identifiers.append(identifier)
                output = project / str(dispatch["output_path"])
                WORKFLOW.mark_candidate_work_started(project, identifier)
                output.write_text("<svg>invalid</svg>\n", encoding="utf-8")
                record, report = candidate_check_result(
                    project,
                    output,
                    identifier,
                    status="failed",
                    failures=[
                        {
                            "id": "candidate-hard-failure",
                            "severity": "Hard",
                            "message": f"rejected candidate {attempt + 1}",
                        }
                    ],
                )
                with mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "check_candidate_source",
                    return_value=(record, report),
                ):
                    WORKFLOW.write_json(
                        output.with_name("P02.candidate-check.json"),
                        report,
                    )
                    result = WORKFLOW.mark_candidate_ready(project, identifier)
                if attempt < 2:
                    dispatch = result["refill"]["new_dispatch"]

            self.assertEqual("failed", result["status"])
            self.assertNotIn("refill", result)
            self.assertEqual("workflow-drive", result["resume"])
            self.assertEqual("author-main-page", result["fallback"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            fallback = WORKFLOW.AUTHORING.candidate_fallback_evidence(project, "P02")
            self.assertEqual(3, len(fallback))
            self.assertFalse(WORKFLOW.AUTHORING.requires_page_candidate(project, "P02"))
            state = WORKFLOW.load_state(project, create=False)
            failed = [
                item
                for item in state["candidates"].values()
                if item.get("page") == "P02" and item.get("status") == "failed"
            ]
            self.assertEqual(3, len(failed))
            self.assertEqual(3, len(set(identifiers)))

            previous_receipt = self.write_trusted_page_receipt(project, "P01")
            previous = WORKFLOW.read_object(previous_receipt)
            assert previous is not None
            WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                "P01",
                [
                    ("context", project / "analysis/page-context/P01.usage.json"),
                    ("scaffold", project / "analysis/layout-geometry/P01.scaffold.json"),
                    ("author", project / str(previous["freeze_path"])),
                    ("render", project / str(previous["render_artifact"])),
                    ("review", project / str(previous["review_artifact"])),
                    ("complete", previous_receipt),
                ],
            )
            self.prepare_authoritative_fixture(project, "P02")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "require_precomplete_reports",
                side_effect=self.precomplete_fixture,
            ):
                opened = WORKFLOW.AUTHORING.begin(project, "P02")
                self.assertEqual("opened", opened["status"])
                svg = project / "svg_output/P02.svg"
                svg.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" '
                    'viewBox="0 0 1280 720"><text x="80" y="180">'
                    "P02 fallback</text></svg>\n",
                    encoding="utf-8",
                )
                frozen = WORKFLOW.AUTHORING.freeze(project, "P02")
                self.assertEqual("frozen", frozen["status"])
            render = self.render_fixture(project, "P02", backend="engine")
            WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                "P02",
                [("render", render)],
            )
            WORKFLOW.AUTHORING.review(project, "P02")
            completed = WORKFLOW.AUTHORING.complete(project, "P02")
            self.assertEqual("completed", completed["status"])

            authoring = project / "analysis/page-authoring"
            lease = WORKFLOW.read_object(authoring / "P02.lease.json")
            receipt = WORKFLOW.read_object(authoring / "P02.receipt.json")
            assert lease is not None and receipt is not None
            freeze_path = project / str(receipt["freeze_path"])
            freeze = WORKFLOW.read_object(freeze_path)
            assert freeze is not None
            self.assertEqual("main-agent-direct", receipt["author_mode"])
            self.assertEqual(fallback, lease["candidate_fallback_evidence"])
            self.assertEqual(fallback, freeze["candidate_fallback_evidence"])
            self.assertEqual(fallback, receipt["candidate_fallback_evidence"])
            self.assertEqual(
                [],
                WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.trusted_page_authoring_failures(
                    project,
                    "P02",
                    workflow_route="direct-create",
                    page_count=3,
                    previous_receipt=previous_receipt,
                ),
            )
            self.assertEqual(
                (True, []),
                WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.candidate_fallback_evidence_failures(
                    project,
                    "P02",
                    lease,
                    freeze,
                    receipt,
                ),
            )
            check = project / fallback[0]["check_path"]
            check.write_text(check.read_text(encoding="utf-8") + "\n", encoding="utf-8")
            allowed, failures = (
                WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.candidate_fallback_evidence_failures(
                    project,
                    "P02",
                    lease,
                    freeze,
                    receipt,
                )
            )
            self.assertFalse(allowed)
            self.assertTrue(failures)

            check.write_text(
                json.dumps(
                    candidate_check_result(
                        project,
                        project / fallback[0]["candidate_source"],
                        fallback[0]["candidate_id"],
                        status="failed",
                        failures=[
                            {
                                "id": "candidate-hard-failure",
                                "severity": "Hard",
                                "message": "rejected candidate",
                            }
                        ],
                    )[1]
                )
                + "\n",
                encoding="utf-8",
            )
            rebound = WORKFLOW.read_object(check)
            fallback[0]["check_sha256"] = WORKFLOW.sha256(check)
            self.assertIsNotNone(rebound)
            mixed_receipt = {
                **receipt,
                "author_mode": "main-agent-candidate-integration",
                "candidate_source": fallback[0]["candidate_source"],
                "candidate_source_sha256": fallback[0]["candidate_source_sha256"],
            }
            allowed, failures = (
                WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.candidate_fallback_evidence_failures(
                    project,
                    "P02",
                    lease,
                    freeze,
                    mixed_receipt,
                )
            )
            self.assertFalse(allowed)
            self.assertTrue(any("cannot be combined" in item for item in failures))

    def test_forged_workflow_state_alone_cannot_authorize_candidate_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            state["candidates"] = {
                f"forged-{index}": {
                    "candidate_id": f"forged-{index}",
                    "page": "P02",
                    "status": "failed",
                    "output_path": (
                        f"analysis/page-candidates/P02/forged-{index}/P02.svg"
                    ),
                }
                for index in range(1, 4)
            }
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)

            with self.assertRaisesRegex(RuntimeError, "missing or unsafe"):
                WORKFLOW.AUTHORING.requires_page_candidate(project, "P02")

    def test_closeout_does_not_reread_precomplete_reports_at_delivery(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            authoring_dir = project / "analysis/page-authoring"
            authoring_dir.mkdir(parents=True)
            for page in ("P99", "P100", "P101", "P200"):
                WORKFLOW.write_json(
                    authoring_dir / f"{page}.precomplete-quality.json",
                    {
                        "status": "failed",
                        "page": page,
                        "failures": ["test diagnostic"],
                    },
                )

            warnings = WORKFLOW.closeout_stage().delivery_warnings(project)

            self.assertEqual([], warnings)

    def test_closeout_consumes_only_receipt_bound_authoring_diagnostics(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            self.prepare_closeout_authoring_evidence(project)
            diagnostic = project / "analysis/page-authoring/P01.precomplete-geometry.json"
            WORKFLOW.write_json(
                diagnostic,
                {
                    "status": "failed",
                    "failures": [
                        {
                            "id": "minor-overlap",
                            "severity": "Hard",
                            "message": "small overlap remains visible",
                        }
                    ],
                    "warnings": [],
                },
            )
            receipt_path = project / "analysis/page-authoring/P01.receipt.json"
            receipt = WORKFLOW.read_object(receipt_path)
            receipt.update(
                {
                    "precomplete_geometry_report": diagnostic.relative_to(project).as_posix(),
                    "precomplete_geometry_report_sha256": WORKFLOW.sha256(diagnostic),
                }
            )
            WORKFLOW.write_json(receipt_path, receipt)

            self.assertEqual([], WORKFLOW.REFINEMENT_CLOSEOUT.authoring_trust_failures(project))
            diagnostics = WORKFLOW.REFINEMENT_CLOSEOUT.authoring_diagnostics(project)
            self.assertEqual("P01", diagnostics[0]["page"])
            self.assertEqual("geometry", diagnostics[0]["gate_family"])
            self.assertEqual("minor-overlap", diagnostics[0]["id"])

            diagnostic.write_text('{"status":"passed"}\n', encoding="utf-8")
            failures = WORKFLOW.REFINEMENT_CLOSEOUT.authoring_trust_failures(project)
            self.assertTrue(any("geometry diagnostic" in item for item in failures))

    def test_closeout_discloses_aggregate_diagnostics_without_repair(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "status": "completed-with-warnings",
                    "diagnostics": [
                        {
                            "id": "body-below-target",
                            "message": "body text is below the preferred target",
                        }
                    ],
                },
            )

            warnings = WORKFLOW.closeout_stage().delivery_warnings(project)

            self.assertEqual(1, len(warnings))
            self.assertEqual("closeout-diagnostic", warnings[0]["gate_family"])
            self.assertEqual(
                "body text is below the preferred target",
                warnings[0]["reason"],
            )
            self.assertFalse(warnings[0]["manual_adjustment_recommended"])

    def test_authoring_page_queues_use_numeric_order_beyond_p99(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            missing = project / "missing"
            state = {
                "pages": {
                    "P200": {"status": "pending"},
                    "P101": {"status": "pending"},
                    "P99": {"status": "pending"},
                    "P100": {"status": "pending"},
                },
                "candidates": {},
            }
            expected = ["P99", "P100", "P101", "P200"]

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "page_inputs",
                    return_value=(missing, missing),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "requires_page_candidate",
                    return_value=True,
                ),
            ):
                self.assertEqual(expected, WORKFLOW.missing_input_pages(project, state))
                self.assertEqual(
                    expected,
                    WORKFLOW.AUTHORING_STAGE_RUNTIME.pending_candidate_pages(
                        project, state
                    ),
                )

    def test_candidate_allocation_uses_numeric_order_beyond_p99(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            ready = project / "ready.json"
            ready.write_text("{}\n", encoding="utf-8")
            state = {
                "pages": {
                    "P200": {"status": "pending"},
                    "P101": {"status": "pending"},
                    "P99": {"status": "pending"},
                    "P100": {"status": "pending"},
                },
                "candidates": {},
            }
            identifiers = iter(["cand-99", "cand-100", "cand-101", "cand-200"])

            def dispatch(page_project: Path, page: str, identifier: str) -> dict[str, object]:
                output = (
                    page_project
                    / "analysis/page-candidates"
                    / page
                    / identifier
                    / f"{page}.svg"
                )
                return {
                    "output_path": str(output),
                    "candidate_id": identifier,
                    "page": page,
                }

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "requires_page_candidate",
                    return_value=True,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "page_inputs",
                    return_value=(ready, ready),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "_ensure_candidate_authoring_view",
                    return_value=ready,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "candidate_id",
                    side_effect=lambda: next(identifiers),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "dispatch_payload",
                    side_effect=dispatch,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "start_candidate_timing",
                ),
            ):
                allocated = WORKFLOW.allocate_candidates(project, state)

            self.assertEqual(
                ["P99", "P100", "P101", "P200"],
                [item["page"] for item in allocated],
            )

    def test_candidate_allocation_limit_preserves_numeric_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            WORKFLOW._configure_authoring_runtime()
            project = Path(raw).resolve()
            ready = project / "ready.json"
            ready.write_text("{}\n", encoding="utf-8")
            state = {
                "pages": {
                    "P04": {"status": "pending"},
                    "P02": {"status": "pending"},
                    "P03": {"status": "pending"},
                },
                "candidates": {},
            }
            identifiers = iter(["cand-02", "cand-03", "cand-04"])

            def dispatch(
                page_project: Path,
                page: str,
                identifier: str,
            ) -> dict[str, object]:
                output = (
                    page_project
                    / "analysis/page-candidates"
                    / page
                    / identifier
                    / f"{page}.svg"
                )
                return {
                    "output_path": str(output),
                    "candidate_id": identifier,
                    "page": page,
                }

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "requires_page_candidate",
                    return_value=True,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "page_inputs",
                    return_value=(ready, ready),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "_ensure_candidate_authoring_view",
                    return_value=ready,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "candidate_id",
                    side_effect=lambda: next(identifiers),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "dispatch_payload",
                    side_effect=dispatch,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "start_candidate_timing",
                ),
            ):
                allocated = WORKFLOW.AUTHORING_STAGE_RUNTIME.allocate_candidates(
                    project,
                    state,
                    limit=1,
                )

            self.assertEqual(["P02"], [item["page"] for item in allocated])
            self.assertEqual("pending", state["pages"]["P03"]["status"])
            self.assertEqual("pending", state["pages"]["P04"]["status"])

    def test_sequential_authoring_does_not_run_p100_before_p11(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            pages = {
                f"P{index:02d}": {"status": "completed"}
                for index in range(1, 11)
            }
            pages.update(
                {
                    "P11": {"status": "pending"},
                    "P99": {"status": "candidate-work"},
                    "P100": {"status": "authoring"},
                    "P101": {"status": "candidate-work"},
                    "P200": {"status": "candidate-work"},
                }
            )
            state = {"pages": pages, "candidates": {}}

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "requires_page_candidate",
                return_value=False,
            ):
                action = WORKFLOW.sequential_main_action(project, state)

            self.assertEqual("author-main-page", action["kind"])
            self.assertEqual("P11", action["page"])

    def test_failed_candidate_integration_repairs_live_svg_not_candidate_source(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            live_svg = project / "svg_output/P02.svg"
            candidate_source = project / "analysis/page-candidates/P02/cand-a/P02.svg"
            candidate_source.parent.mkdir(parents=True)
            candidate_source.write_text("<svg/>\n", encoding="utf-8")
            candidate_sha256 = WORKFLOW.sha256(candidate_source)
            state = {
                "pages": {
                    "P01": {"status": "completed"},
                    "P02": {"status": "authoring", "candidate_id": "cand-a"},
                },
                "candidates": {
                    "cand-a": {
                        "status": "ready",
                        "output_path": str(candidate_source.relative_to(project)),
                        "candidate_source_sha256": candidate_sha256,
                    }
                },
            }
            initial = WORKFLOW.sequential_main_action(project, state)
            self.assertEqual("integrate-candidate", initial["kind"])
            self.assertEqual(candidate_sha256, initial["candidate_source_sha256"])

            live_svg.parent.mkdir(parents=True)
            live_svg.write_text("<svg/>\n", encoding="utf-8")
            expected = {
                "kind": "repair-authored-page",
                "page": "P02",
                "input_paths": [str(live_svg)],
            }

            with mock.patch.object(
                WORKFLOW.AUTHORING_STAGE_RUNTIME,
                "active_authoring_action",
                return_value=expected,
            ) as active:
                action = WORKFLOW.sequential_main_action(project, state)

            self.assertEqual(expected, action)
            active.assert_called_once_with(project, "P02")

            state["pages"]["P02"]["status"] = "candidate-ready"
            with mock.patch.object(
                WORKFLOW.AUTHORING_STAGE_RUNTIME,
                "active_authoring_action",
                return_value=expected,
            ) as active_after_regression:
                action = WORKFLOW.sequential_main_action(project, state)

            self.assertEqual(expected, action)
            active_after_regression.assert_called_once_with(project, "P02")

    def test_candidate_revalidation_cannot_regress_an_authored_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate_source = project / "analysis/page-candidates/P02/cand-a/P02.svg"
            candidate_source.parent.mkdir(parents=True)
            candidate_source.write_text("<svg/>\n", encoding="utf-8")
            claim = {
                "candidate_id": "cand-a",
                "page": "P02",
                "output_path": str(candidate_source.relative_to(project)),
                "token": "token-a",
                "generation": 2,
            }
            state = {
                "pages": {
                    "P01": {"status": "completed"},
                    "P02": {"status": "authoring", "candidate_id": "cand-a"},
                },
                "candidates": {
                    "cand-a": {
                        "candidate_id": "cand-a",
                        "page": "P02",
                        "status": "validating",
                        "validation_attempt": {
                            "status": "running",
                            "token": "token-a",
                            "generation": 2,
                        },
                    }
                },
            }
            record = {
                "candidate_id": "cand-a",
                "path": str(candidate_source.relative_to(project)),
                "sha256": WORKFLOW.sha256(candidate_source),
            }

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "load_state",
                    return_value=state,
                ),
                mock.patch.object(WORKFLOW.AUTHORING_STAGE_RUNTIME, "write_json"),
                mock.patch.object(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME,
                    "complete_candidate_timing",
                ),
            ):
                result = WORKFLOW.AUTHORING_STAGE_RUNTIME.commit_candidate_validation(
                    project,
                    claim,
                    record,
                    {"status": "passed"},
                )

            self.assertEqual("ready", result["status"])
            self.assertEqual("authoring", state["pages"]["P02"]["status"])


    def test_structured_frame_pack_is_installed_without_raw_template_prepare(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            workspace = Path(raw) / "w"
            project = workspace / "project"
            (project / "analysis").mkdir(parents=True)
            pack_root = workspace / "ppt-pro-inputs/template/frame-pack"
            pack_root.mkdir(parents=True)
            source_hash = "a" * 64
            (pack_root / "frame-pack.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-template-frame-pack.v1",
                        "compiler_version": "2",
                        "source_pptx": {"sha256": source_hash, "size_bytes": 123},
                    }
                ),
                encoding="utf-8",
            )
            relative = "ppt-pro-inputs/template/frame-pack/frame-pack.json"
            (workspace / "ppt-pro-inputs/manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": relative,
                                "sha256": source_hash,
                                "framePackIdentity": {
                                    "sourceSha256": source_hash,
                                    "compilerVersion": "2",
                                },
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            contract = self.complete_create_contract()
            contract["template_adherence"] = "brand-recompose"
            contract["material_inventory"] = [
                {
                    "display_name": "Customer Frame Pack",
                    "reference": relative,
                    "format": "json",
                    "role_basis": "selected compiled template",
                    "role": "template",
                    "readability": "readable",
                    "supports_topics": ["Theme", "Master", "Layout"],
                }
            ]
            (project / "analysis/create_contract.json").write_text(
                json.dumps(contract), encoding="utf-8"
            )
            (project / "analysis/create_contract_receipt.json").write_text(
                '{"status":"ready-for-context"}\n', encoding="utf-8"
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )
            self.write_fresh_create_receipt(project)

            result = WORKFLOW.advance(project)
            action = result["action"]

        self.assertEqual("install-template-frame-pack", result["next_action"])
        self.assertEqual("deterministic-command", action["boundary"])
        self.assertEqual("template-frame-install", action["argv"][-3])
        self.assertIn(str(pack_root.resolve()), action["argv"])
        self.assertNotIn("template-prepare", action["argv"])
        self.assertNotIn(".pptx", " ".join(action["read_paths"]))

    def test_drive_executes_registered_frame_pack_install_before_planning(self) -> None:
        project = Path("/tmp/frame-pack-project")
        install = {
            "stage": "template",
            "next_action": "install-template-frame-pack",
            "action": {
                "kind": "install-template-frame-pack",
                "argv": [
                    "python",
                    "catalyst_ppt_engine.py",
                    "template-frame-install",
                    "/tmp/frame-pack",
                    str(project),
                ],
                "read_paths": ["/tmp/frame-pack/frame-pack.json"],
                "input_paths": [],
                "output_paths": [
                    str(project / "analysis/template_frame_install_report.json")
                ],
                "boundary": "deterministic-command",
            },
        }
        planning = {
            "stage": "planning",
            "next_action": "complete-planning",
            "action": {
                "kind": "complete-planning",
                "argv": [],
                "read_paths": [
                    str(project / "analysis/template_frame_install_report.json")
                ],
                "input_paths": [str(project / "presentation_plan.json")],
                "output_paths": [],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=0, stdout="frame pack installed")
        with (
            mock.patch.object(WORKFLOW, "advance", side_effect=[install, planning]),
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(project)

        run.assert_called_once()
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])
        self.assertEqual(
            ["install-template-frame-pack"],
            [step["kind"] for step in result["deterministic_drive"]["executed"]],
        )
        self.assertEqual("complete-planning", result["next_action"])

    def test_structured_template_is_prepared_before_context(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            workspace = Path(raw) / "w"
            project = workspace / "project"
            (project / "analysis").mkdir(parents=True)
            inputs = workspace / "ppt-pro-inputs" / "template"
            inputs.mkdir(parents=True)
            template = inputs / "builtin-white-light-v1.pptx"
            template.write_bytes(b"pptx")
            source_hash = WORKFLOW.sha256(template)
            (workspace / "ppt-pro-inputs/manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": (
                                    "ppt-pro-inputs/template/builtin-white-light-v1.pptx"
                                ),
                                "sha256": source_hash,
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            contract = self.complete_create_contract()
            contract["template_adherence"] = "brand-recompose"
            contract["material_inventory"] = [
                {
                    "display_name": template.name,
                    "reference": "ppt-pro-inputs/template/builtin-white-light-v1.pptx",
                    "format": "pptx",
                    "role_basis": "selected template",
                    "role": "template",
                    "readability": "readable",
                    "supports_topics": ["Theme", "Master", "Layout"],
                }
            ]
            (project / "analysis/create_contract.json").write_text(
                json.dumps(contract), encoding="utf-8"
            )
            (project / "analysis/create_contract_receipt.json").write_text(
                '{"status":"ready-for-context"}\n', encoding="utf-8"
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )
            self.write_fresh_create_receipt(project)

            result = WORKFLOW.advance(project)
            action = result["action"]
            boundary = {
                "stage": "context",
                "action": {
                    "kind": "complete-context-plan",
                    "argv": [],
                    "input_paths": [],
                    "output_paths": [],
                    "boundary": "model-input",
                },
            }
            process = mock.Mock(returncode=0, stdout="template capability prepared")
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[result, boundary]),
                mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
            ):
                driven = WORKFLOW.drive(project)

        self.assertEqual("template", result["stage"])
        self.assertEqual("prepare-template-capability", result["next_action"])
        self.assertEqual("prepare-template-capability", action["kind"])
        self.assertEqual("deterministic-command", action["boundary"])
        self.assertEqual([], action["input_paths"])
        self.assertIn(str(template.resolve()), action["read_paths"])
        self.assertEqual("template-prepare", action["argv"][-3])
        self.assertEqual("template", result["resource_policy"]["stage"])
        self.assertEqual([], result["resource_policy"]["read_exactly"])
        run.assert_called_once()
        self.assertEqual("model-input", driven["action"]["boundary"])
        self.assertEqual(
            ["prepare-template-capability"],
            [item["kind"] for item in driven["deterministic_drive"]["executed"]],
        )

    def test_failed_template_preflight_requires_fresh_style_fallback_approval(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw) / "project"
            (project / "analysis").mkdir(parents=True)
            (project / "analysis/create_contract_receipt.json").write_text(
                '{"status":"ready-for-context"}\n', encoding="utf-8"
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )
            report = project / "analysis/template_prepare_report.json"
            report.write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "issues": [
                            "layout layout-1 has duplicate placeholder identity body:2"
                        ],
                    }
                ),
                encoding="utf-8",
            )

            result = WORKFLOW.advance(project)
            action = result["action"]
            with self.assertRaisesRegex(ValueError, "invalid field contract"):
                WORKFLOW.intake_stage().template_fallback_approval(
                    project,
                    {
                        "user_response": "同意 style-only",
                        "presented_at": "2026-08-27T09:01:00+08:00",
                        "user_response_received_at": "2026-08-27T09:01:05+08:00",
                        "approval_fingerprint": action["approval_fingerprint"],
                    },
                )
            legacy = WORKFLOW.intake_stage().template_fallback_approval(
                project,
                {
                    "decision": "approved",
                    "user_response": "同意 style-only",
                    "presented_at": "2020-01-01T00:00:00+08:00",
                    "user_response_received_at": "2020-01-01T00:00:01+08:00",
                    "approval_fingerprint": action["approval_fingerprint"],
                },
                received_at="2026-08-29T10:00:00+08:00",
            )
            self.assertEqual("2026-08-29T10:00:00+08:00", legacy["presented_at"])
            self.assertEqual(
                "2026-08-29T10:00:00+08:00",
                legacy["user_response_received_at"],
            )

        self.assertEqual("template", result["stage"])
        self.assertEqual(
            "await-template-style-fallback-approval",
            result["next_action"],
        )
        self.assertEqual("await-template-style-fallback-approval", action["kind"])
        self.assertEqual("user-approval", action["boundary"])
        self.assertEqual(
            ["layout layout-1 has duplicate placeholder identity body:2"],
            action["semantic_input_issues"],
        )
        self.assertEqual([], action["argv"])
        self.assertEqual("approved", action["completion_schema"]["properties"]["decision"]["const"])
        self.assertEqual(
            ["decision", "user_response", "approval_fingerprint"],
            action["completion_schema"]["required"],
        )
        self.assertEqual(
            "complete-template-style-fallback",
            action["completion_command"][-3],
        )
        self.assertRegex(action["approval_fingerprint"], r"^[0-9a-f]{64}$")
        self.assertIn("user explicitly approves", action["instruction"])
        self.assertIn("style-only", action["instruction"])

    @staticmethod
    def complete_create_contract(route: str = "direct-create", slides: int = 2) -> dict:
        return {
            "schema": "catalyst.ppt-create-contract.v1",
            "workflow_route": route,
            "slides": slides,
            "speaker_notes": "disabled",
            "interaction_mode": "chat-fallback",
            "user_request": "生成决策材料",
            "scenario": "投资决策",
            "core_request": "说明结论、证据和条件",
            "material_policy": {
                "transformation_scope": "restructure",
                "external_research": "allowed",
            },
            "consumption_mode": "balanced",
            "information_density": "standard",
            "template_adherence": "not-applicable",
            "visual_style": "professional-finance",
            "image_policy": "mixed",
            "material_inventory": [],
            "preliminary_context": {
                "audience": "投资委员会",
                "decision_or_action": "形成投资判断",
                "material_richness": "insufficient",
                "recognized_topics": ["公司定位"],
                "gaps": [],
            },
            "open_decisions": [],
            "confirmation": None,
        }

    @staticmethod
    def prepare_template_fallback_project(root: Path) -> Path:
        project = root.resolve()
        analysis = project / "analysis"
        analysis.mkdir(parents=True, exist_ok=True)
        recommendations = {
            "scenario": "公司介绍",
            "core_request": "说明公司定位与核心能力",
            "material_policy": {
                "transformation_scope": "restructure",
                "external_research": "allowed",
            },
            "length": {"mode": "fixed", "slides": 2},
            "consumption_mode": "balanced",
            "information_density": "standard",
            "template_adherence": "brand-recompose",
            "visual_style": "professional-finance",
            "image_policy": "mixed",
        }
        intake = {
            "schema_version": 1,
            "interaction_mode": "chat-fallback",
            "prepared_at": "2026-08-27T09:00:00+08:00",
            "user_request": "使用既有模板生成公司介绍",
            "pre_confirmation_research_performed": False,
            "material_inventory": [],
            "preliminary_context": {
                "inferred_scenario": "公司介绍",
                "inferred_core_request": "说明公司定位与核心能力",
                "audience": "管理层",
                "decision_or_action": "形成统一介绍口径",
                "material_richness": "partial",
                "recognized_topics": ["公司定位"],
                "gaps": [],
            },
            "recommendations": dict(recommendations),
            "blocking_questions": [],
            "status": "ready",
        }
        spec = {
            "schema_version": 1,
            **recommendations,
            "workflow_route": "direct-create",
            "speaker_notes": "disabled",
            "open_decisions": [],
        }
        (project / "intake_assessment.json").write_text(
            json.dumps(intake) + "\n",
            encoding="utf-8",
        )
        (project / "presentation_spec.json").write_text(
            json.dumps(spec) + "\n",
            encoding="utf-8",
        )
        (analysis / "intake_guidance_report.json").write_text(
            '{"status":"passed"}\n',
            encoding="utf-8",
        )
        (analysis / "preference_confirmation_report.json").write_text(
            '{"status":"passed"}\n',
            encoding="utf-8",
        )
        (analysis / "create_contract_receipt.json").write_text(
            json.dumps(
                {
                    "schema": "catalyst.ppt-create-contract-receipt.v1",
                    "status": "ready-for-context",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (analysis / "template_prepare_report.json").write_text(
            json.dumps(
                {
                    "schema": "catalyst.template-prepare-report.v1",
                    "status": "failed",
                    "issues": ["native Layout has no reusable content surface"],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        return project

    @staticmethod
    def template_fallback_completion(project: Path, response: str) -> dict[str, object]:
        action = WORKFLOW.advance(project)["action"]
        return {
            "decision": "approved",
            "user_response": response,
            "approval_fingerprint": action["approval_fingerprint"],
        }

    @staticmethod
    def complete_planning_payload(slides: int = 2) -> dict:
        def slide(index: int) -> dict:
            if slides >= 5 and index == 1:
                return {
                    "role": "cover",
                    "title": "龙旗科技决策材料",
                    "key_message": "建立研究主题与决策问题",
                    "page_necessity": "以封面建立主题",
                    "visual_or_data_plan": "品牌主题视觉",
                    "page_rhythm": "anchor",
                    "transition_to_next": "进入正文",
                }
            if slides >= 5 and index == slides:
                return {
                    "role": "closing",
                    "title": "谢谢",
                    "key_message": "感谢观看，欢迎交流",
                    "page_necessity": "结束演示并致谢",
                    "visual_or_data_plan": "沿用主题视觉的纯结束页",
                    "page_rhythm": "breathing",
                    "transition_to_next": "结束",
                }
            fact_id = f"F{index:03d}"
            supporting_ids = [
                f"F{slides + ((index - 1) * 2) + offset:03d}"
                for offset in (1, 2)
            ]
            return {
                "role": "content",
                "title": f"第{index}页结论",
                "key_message": f"第{index}页核心判断",
                "page_necessity": f"解释第{index}页为什么必须存在",
                "evidence": {
                    "primary": {
                        "carrier": "核心指标与注释",
                        "fact_ids": [fact_id],
                    },
                    "supporting": [
                        {
                            "carrier": f"支持证据{support_index}",
                            "fact_ids": [support_id],
                        }
                        for support_index, support_id in enumerate(
                            supporting_ids,
                            start=1,
                        )
                    ],
                },
                "visual_or_data_plan": "以核心指标为视觉中心，结论与证据形成单向阅读路径",
                "content_surface": {
                    "logic_line": f"事实支持第{index}页判断",
                    "claim": f"第{index}页核心判断",
                    "evidence_blocks": [{"label": "核心证据", "fact_ids": [fact_id]}],
                    "numeric_anchors": [{"label": "核心指标", "fact_ids": [fact_id]}],
                    "so_what": f"第{index}页判断的决策含义",
                    "takeaway": f"记住第{index}页核心判断",
                    "layout_rationale": "证据强弱决定视觉层级",
                    "composition_signature": f"hero-evidence-{index}",
                },
                "page_rhythm": "dense",
                "transition_to_next": "进入下一项判断" if index < slides else "结束",
            }

        return {
            "deck_title": "龙旗科技两页决策材料",
            "deck_purpose": "用两页形成证据支持的判断",
            "audience": "投资团队",
            "communication_intent": "解释公司定位与关键判断",
            "audience_outcome": "形成下一步决策",
            "core_message": "龙旗科技具备明确定位，但判断必须受证据约束",
            "mode": "briefing",
            "visual_style": "professional-finance",
            "colors": {
                "background": "#FFFFFF",
                "primary": "#17324D",
                "accent": "#2E6F95",
                "text": "#17212B",
            },
            "slides": [slide(index) for index in range(1, slides + 1)],
        }

    @staticmethod
    def planning_slot_payload(
        slides: int = 2,
        canonical: dict[str, object] | None = None,
    ) -> dict:
        payload = copy.deepcopy(canonical) if canonical is not None else (
            WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                WorkflowControlTests.complete_planning_payload(slides)
            )
        )
        rows = payload["slides"]
        assert isinstance(rows, list)
        payload["slides"] = {
            f"P{index:02d}": dict(row)
            for index, row in enumerate(rows, start=1)
        }
        if slides >= 5:
            payload["slides"]["P01"].pop("role", None)
            payload["slides"][f"P{slides:02d}"].pop("role", None)
        return payload

    @staticmethod
    def write_usable_planning_facts(project: Path, count: int) -> None:
        (project / "facts.json").write_text(
            json.dumps(
                {
                    "facts": [
                        {
                            "id": f"F{index:03d}",
                            "claim": f"Verified metric {index} is {index}",
                            "value": index,
                            "unit": "count",
                            "period": "current",
                            "status": "verified",
                            "fact_type": "researched",
                        }
                        for index in range(1, (count * 3) + 1)
                    ]
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (project / "evidence_map.json").write_text(
            json.dumps(
                {
                    "mappings": [
                        {"fact_id": f"F{index:03d}", "source_id": "S001"}
                        for index in range(1, (count * 3) + 1)
                    ]
                }
            )
            + "\n",
            encoding="utf-8",
        )

    @staticmethod
    def write_fresh_storyboard_report(
        project: Path,
        report_path: Path,
        *,
        require_approval: bool,
    ) -> None:
        report_path.write_text(
            json.dumps(
                {
                    "schema": WORKFLOW.STORYBOARD.SCHEMA,
                    "status": "passed",
                    "mode": "approval" if require_approval else "draft-readability",
                    "source_fingerprints": WORKFLOW.STORYBOARD.source_fingerprints(
                        project,
                        require_approval=require_approval,
                    ),
                }
            )
            + "\n",
            encoding="utf-8",
        )

    @staticmethod
    def write_fresh_scale_report(
        project: Path,
        report_path: Path,
        *,
        require_storyboard_approval: bool,
    ) -> None:
        spec = json.loads(
            (project / "presentation_spec.json").read_text(encoding="utf-8")
        )
        if spec.get("workflow_route") == "direct-create":
            storyboard_mode = "not-required"
        else:
            storyboard_mode = (
                "approval" if require_storyboard_approval else "draft"
            )
        report_path.write_text(
            json.dumps(
                {
                    "schema": WORKFLOW.SCALE_READINESS.SCHEMA,
                    "status": "passed",
                    "storyboard_mode": storyboard_mode,
                    "source_fingerprints": {
                        key: WORKFLOW.sha256(path) if path.is_file() else None
                        for key, path in WORKFLOW.SCALE_READINESS.scale_fingerprint_paths(
                            project,
                            require_storyboard_approval=require_storyboard_approval,
                        ).items()
                    },
                }
            )
            + "\n",
            encoding="utf-8",
        )

    @staticmethod
    def write_minimal_pptx(project: Path, output: Path, slides: int) -> None:
        """Write the smallest package that exercises real Closeout integrity checks."""
        output.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(output, "w") as package:
            package.writestr("[Content_Types].xml", "<Types/>")
            package.writestr(
                "ppt/presentation.xml",
                '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                'presentationml/2006/main"/>',
            )
            for index in range(1, slides + 1):
                package.writestr(
                    f"ppt/slides/slide{index}.xml",
                    (
                        "<p:sld xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\" "
                        "xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\">"
                        f"<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>P{index:02d}</a:t>"
                        "</a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
                    ),
                )

    @staticmethod
    def prepare_project(root: Path, slides: int = 6) -> Path:
        project = root.resolve()
        (project / "analysis").mkdir(parents=True, exist_ok=True)
        route = "direct-create" if slides <= 4 else "full-create"
        (project / "presentation_spec.json").write_text(
            json.dumps(
                {
                    "workflow_route": route,
                    "length": {"mode": "fixed", "slides": slides},
                    "information_density": "standard",
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (project / "deck_plan.json").write_text(
            json.dumps({"slides": [{"slide_number": index} for index in range(1, slides + 1)]})
            + "\n",
            encoding="utf-8",
        )
        WorkflowControlTests.write_usable_planning_facts(project, max(1, slides))
        (project / "design_spec.md").write_text("# Design spec\n", encoding="utf-8")
        (project / "spec_lock.md").write_text("# Spec lock\n", encoding="utf-8")
        (project / "analysis/context_package_report.json").write_text(
            '{"status":"passed"}\n', encoding="utf-8"
        )
        (project / "context_assessment.json").write_text(
            '{"required_topics":[{"topic_id":"T01","topic":"公司定位"}],"gaps":[]}\n',
            encoding="utf-8",
        )
        (project / "research_plan.json").write_text(
            '{"questions":[{"question_id":"Q01","question":"核验公司定位"}]}\n',
            encoding="utf-8",
        )
        if route == "full-create":
            semantic_payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                WorkflowControlTests.complete_planning_payload(slides)
            )
            semantic = project / "analysis/planning_semantic_input.json"
            semantic.write_text(
                json.dumps(semantic_payload) + "\n",
                encoding="utf-8",
            )
            (project / "deck_storyboard.md").write_text(
                "# 逐页内容方案\n", encoding="utf-8"
            )
            (project / "analysis/strategist_decision.json").write_text(
                '{"status":"selected"}\n', encoding="utf-8"
            )
            (project / "analysis/storyboard_approval_challenge.json").write_text(
                '{"challenge_id":"fixture"}\n', encoding="utf-8"
            )
            (project / "analysis/storyboard_approval.json").write_text(
                '{"status":"approved","approved_by":"user"}\n', encoding="utf-8"
            )
            WorkflowControlTests.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_draft_report.json",
                require_approval=False,
            )
            WorkflowControlTests.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_approval_report.json",
                require_approval=True,
            )
            WorkflowControlTests.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_draft_report.json",
                require_storyboard_approval=False,
            )
        WorkflowControlTests.write_fresh_scale_report(
            project,
            project / "analysis/scale_readiness_report.json",
            require_storyboard_approval=True,
        )
        for index in range(1, slides + 1):
            page = f"P{index:02d}"
            context = project / "analysis/page-context" / f"{page}.usage.json"
            scaffold_name = (
                f"{page}.scaffold.json"
                if page == "P01"
                else f"{page}.candidate-scaffold.json"
            )
            scaffold = project / "analysis/layout-geometry" / scaffold_name
            context.parent.mkdir(parents=True, exist_ok=True)
            scaffold.parent.mkdir(parents=True, exist_ok=True)
            context.write_text("{}\n", encoding="utf-8")
            scaffold.write_text("{}\n", encoding="utf-8")
        return project

    @staticmethod
    def prepare_closeout_authoring_evidence(project: Path) -> None:
        plan = WORKFLOW.read_object(project / "deck_plan.json")
        slides = plan.get("slides") if isinstance(plan, dict) else None
        assert isinstance(slides, list)
        for index in range(1, len(slides) + 1):
            page = f"P{index:02d}"
            candidate = None
            if index > 1:
                candidate = (
                    project
                    / "analysis/page-candidates"
                    / page
                    / f"fixture-{page.lower()}"
                    / f"{page}.svg"
                )
            WorkflowControlTests.write_trusted_page_receipt(
                project,
                page,
                candidate_source=candidate,
            )

    @staticmethod
    def write_trusted_page_receipt(
        project: Path,
        page: str,
        *,
        candidate_source: Path | None = None,
    ) -> Path:
        """Write one production-shaped v2 authoring trust chain for workflow tests."""
        authoring = project / "analysis/page-authoring"
        authoring.mkdir(parents=True, exist_ok=True)
        svg = project / "svg_output" / f"{page}.svg"
        svg.parent.mkdir(parents=True, exist_ok=True)
        if not svg.is_file():
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                f'<text x="80" y="180">{page}</text></svg>\n',
                encoding="utf-8",
            )
        candidate = None
        if candidate_source is not None:
            source = candidate_source.resolve()
            if not source.is_file():
                source.parent.mkdir(parents=True, exist_ok=True)
                source.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                    encoding="utf-8",
                )
            candidate = {
                "path": source.relative_to(project.resolve()).as_posix(),
                "sha256": WORKFLOW.sha256(source),
            }
        number = int(page[1:])
        existing_pages = [f"P{index:02d}.svg" for index in range(1, number)]
        quality = authoring / f"{page}.precomplete-quality.json"
        WORKFLOW.write_json(
            quality,
            {
                "schema": (
                    WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.EVIDENCE.QUALITY_REPORT_SCHEMA
                ),
                "status": "passed",
                "stage": "final",
                "summary": {"errors": 0, "warnings": 0},
                "source_fingerprint": {
                    "algorithm": "sha256",
                    "file_count": 1,
                    "files": [{"file": svg.name, "sha256": WORKFLOW.sha256(svg)}],
                },
            },
        )
        render = project / "analysis/renders" / f"{page}.png"
        review = authoring / f"{page}.review.json"
        render.parent.mkdir(parents=True, exist_ok=True)
        from PIL import Image

        Image.new("RGB", (160, 90), "white").save(render)
        WORKFLOW.write_json(review, {"status": "passed", "page": page})
        freeze = authoring / f"{page}.freeze.r001.json"
        WORKFLOW.write_json(
            freeze,
            {
                "schema": "catalyst.page-authoring-freeze.v1",
                "page": page,
                "status": "frozen",
                "svg_path": f"svg_output/{page}.svg",
                "svg_sha256": WORKFLOW.sha256(svg),
                "candidate_source": candidate["path"] if candidate else None,
                "candidate_source_sha256": candidate["sha256"] if candidate else None,
            },
        )
        lease = authoring / f"{page}.lease.json"
        WORKFLOW.write_json(
            lease,
            {
                "schema": "catalyst.page-authoring-lease.v2",
                "page": page,
                "status": "completed",
                "candidate_sources_at_begin": [candidate] if candidate else [],
                "current_freeze": freeze.relative_to(project).as_posix(),
                "current_freeze_sha256": WORKFLOW.sha256(freeze),
                "existing_svg_pages": existing_pages,
                "created_at_ns": number * 10,
                "completed_at_ns": number * 10 + 2,
            },
        )
        density_gate = project / "analysis/content_density_first_content_report.json"
        if not density_gate.is_file():
            WORKFLOW.write_json(
                density_gate,
                {
                    "schema": "catalyst.content-density-report.v1",
                    "status": "not-applicable",
                    "page": "P01",
                },
            )
        previous = authoring / f"P{number - 1:02d}.receipt.json"
        first_gate = authoring / "P01.precomplete-quality.json"
        receipt = authoring / f"{page}.receipt.json"
        WORKFLOW.write_json(
            receipt,
            {
                "schema": "catalyst.page-authoring-receipt.v2",
                "page": page,
                "author_mode": (
                    "main-agent-candidate-integration"
                    if candidate is not None
                    else "main-agent-direct"
                ),
                "svg_path": f"svg_output/{page}.svg",
                "svg_sha256": WORKFLOW.sha256(svg),
                "lease_sha256": WORKFLOW.sha256(lease),
                "freeze_path": freeze.relative_to(project).as_posix(),
                "freeze_sha256": WORKFLOW.sha256(freeze),
                "candidate_source": candidate["path"] if candidate else None,
                "candidate_source_sha256": candidate["sha256"] if candidate else None,
                "previous_receipt_sha256": (
                    WORKFLOW.sha256(previous) if number > 1 and previous.is_file() else None
                ),
                "existing_svg_pages_at_begin": existing_pages,
                "frozen_at_ns": number * 10 + 1,
                "completed_at_ns": number * 10 + 3,
                "render_artifact": render.relative_to(project).as_posix(),
                "render_artifact_sha256": WORKFLOW.sha256(render),
                "review_artifact": review.relative_to(project).as_posix(),
                "review_artifact_sha256": WORKFLOW.sha256(review),
                "precomplete_quality_report": quality.relative_to(project).as_posix(),
                "precomplete_quality_report_sha256": WORKFLOW.sha256(quality),
                "first_page_gate_sha256": (
                    WORKFLOW.sha256(first_gate) if number > 1 else None
                ),
            },
        )
        return receipt

    @staticmethod
    def prepare_ready_authoring_prefix(
        project: Path,
        pages: tuple[str, ...] = ("P02", "P03", "P04"),
    ) -> dict[str, dict[str, object]]:
        """Land a small real candidate prefix and one completed P01 predecessor."""
        from PIL import Image

        initial = WORKFLOW.advance(project)
        by_page = {
            str(item["page"]): item
            for item in initial["dispatches"]
        }
        for page, item in by_page.items():
            identifier = str(item["candidate_id"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            if page not in pages:
                continue
            output = project / str(item["output_path"])
            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'viewBox="0 0 1280 720"><text x="80" y="180">'
                f"{page} candidate</text></svg>\n",
                encoding="utf-8",
            )
            record, report = candidate_check_result(project, output, identifier)
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=(record, report),
            ):
                ready = WORKFLOW.mark_candidate_ready(project, identifier)
            if ready.get("status") != "ready":
                raise AssertionError(f"candidate did not become ready: {ready}")
            WORKFLOW.write_json(
                output.with_name(f"{page}.candidate-check.json"),
                report,
            )

        authoring = project / "analysis/page-authoring"
        authoring.mkdir(parents=True, exist_ok=True)
        svg = project / "svg_output/P01.svg"
        svg.parent.mkdir(parents=True, exist_ok=True)
        svg.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" '
            'viewBox="0 0 1280 720"><text x="80" y="180">P01</text></svg>\n',
            encoding="utf-8",
        )
        render = project / "analysis/renders/P01.png"
        render.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (160, 90), "white").save(render)
        WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
            project,
            "P01",
            [
                ("context", project / "analysis/page-context/P01.usage.json"),
                ("scaffold", project / "analysis/layout-geometry/P01.scaffold.json"),
                ("author", svg),
                ("render", render),
            ],
        )
        WorkflowControlTests.write_trusted_page_receipt(project, "P01")
        WORKFLOW.write_json(
            project / "analysis/content_density_first_content_report.json",
            {
                "schema": "catalyst.content-density-report.v1",
                "status": "not-applicable",
                "page": "P01",
            },
        )
        return by_page

    @staticmethod
    def prepare_authoritative_fixture(project: Path, page: str) -> dict[str, object]:
        scaffold = project / "analysis/layout-geometry" / f"{page}.scaffold.json"
        scaffold.write_text("{}\n", encoding="utf-8")
        return {
            "page": page,
            "kind": "authoritative",
            "page_context": str(project / "analysis/page-context" / f"{page}.usage.json"),
            "page_scaffold": str(scaffold),
        }

    @staticmethod
    def precomplete_fixture(
        project: Path,
        page: str,
        svg: Path,
        *,
        candidate: dict[str, str] | None = None,
    ) -> dict[str, Path | None]:
        del candidate
        reports: dict[str, Path | None] = {}
        financial = project / "analysis/page-authoring" / f"{page}.precomplete-financial-text.json"
        WORKFLOW.write_json(
            financial,
            {
                "schema": "catalyst.finance-text-integrity.v1",
                "status": "passed",
                "source": str(svg.resolve()),
                "source_fingerprint": {
                    "file_count": 1,
                    "files": [{"file": svg.name, "sha256": WORKFLOW.sha256(svg)}],
                },
                "failures": [],
            },
        )
        quality = project / "analysis/page-authoring" / f"{page}.precomplete-quality.json"
        WORKFLOW.write_json(
            quality,
            {
                "schema": (
                    WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.EVIDENCE.QUALITY_REPORT_SCHEMA
                ),
                "status": "passed",
                "stage": "final",
                "summary": {"errors": 0, "warnings": 0},
                "source_fingerprint": {
                    "algorithm": "sha256",
                    "file_count": 1,
                    "files": [{"file": svg.name, "sha256": WORKFLOW.sha256(svg)}],
                },
            },
        )
        geometry = project / "analysis/page-authoring" / f"{page}.precomplete-geometry.json"
        WORKFLOW.write_json(geometry, {"status": "passed", "page": page})
        reports.update(
            {
                "financial-text": financial,
                "quality": quality,
                "geometry": geometry,
            }
        )
        reports["density"] = None
        return reports

    @staticmethod
    def render_fixture(project: Path, page: str, *, backend: str) -> Path:
        from PIL import Image

        if backend != "engine":
            raise AssertionError(f"unexpected render backend: {backend}")
        svg = project / "svg_output" / f"{page}.svg"
        render = project / "analysis/renders" / f"{page}.png"
        render.parent.mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (160, 90), "white").save(render)
        manifest_path = render.parent / "manifest.json"
        manifest = (
            json.loads(manifest_path.read_text(encoding="utf-8"))
            if manifest_path.is_file()
            else {"pages": {}}
        )
        manifest.setdefault("pages", {})[f"{page}.svg"] = {
            "source": f"svg_output/{page}.svg",
            "source_sha256": WORKFLOW.sha256(svg),
            "render": f"analysis/renders/{page}.png",
            "render_sha256": WORKFLOW.sha256(render),
        }
        WORKFLOW.write_json(manifest_path, manifest)
        return render

    @staticmethod
    def issued_semantic_fingerprint(project: Path, target: str) -> str:
        action = WORKFLOW.advance(project)["action"]
        if target not in action.get("completion_command", []):
            raise AssertionError(f"{target} is not the current completion action")
        fingerprint = action.get("semantic_action_fingerprint")
        if not isinstance(fingerprint, str):
            raise AssertionError(f"{target} did not expose a semantic action fingerprint")
        return fingerprint

    @staticmethod
    def prepare_research_route(
        project: Path,
        work_modes: tuple[str, ...],
    ) -> tuple[Path, dict[str, list[Path]]]:
        """Create route-compiler fixtures using only the domain work contract."""
        route_root = project / "analysis/context-orchestration"
        dispatch_root = route_root / "dispatches"
        dispatch_root.mkdir(parents=True, exist_ok=True)
        route_path = route_root / "context_route_plan.json"
        task_ids = [f"CTX-{index:02d}" for index in range(1, len(work_modes) + 1)]
        route_path.write_text(
            json.dumps(
                {
                    "route": "research-build",
                    "selected_tasks": [{"task_id": task_id} for task_id in task_ids],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        outputs_by_dispatch: dict[str, list[Path]] = {}
        for index, (task_id, work_mode) in enumerate(
            zip(task_ids, work_modes, strict=True), start=1
        ):
            dispatch_id = f"research-{index:02d}"
            output_root = route_root / "member-work" / task_id
            output_root.mkdir(parents=True, exist_ok=True)
            outputs = [
                output_root / name
                for name in ("research.md", "facts.json", "sources.json")
            ]
            outputs_by_dispatch[dispatch_id] = outputs
            payload: dict[str, object] = {
                "schema": "catalyst.ppt-context-dispatch.v1",
                "dispatch_id": dispatch_id,
                "work_mode": work_mode,
                "work_instruction": f"Research only {task_id}.",
                "research_budget": {},
                "tasks": [
                    {
                        "task_id": task_id,
                        "required_outputs": {
                            "research": str(outputs[0]),
                            "facts": str(outputs[1]),
                            "sources": str(outputs[2]),
                        },
                    }
                ],
            }
            (dispatch_root / f"{dispatch_id}.dispatch.json").write_text(
                json.dumps(payload) + "\n",
                encoding="utf-8",
            )
        return route_path, outputs_by_dispatch

    def test_skill_template_registry_rejects_new_global_writes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "template.pptx"
            source.write_bytes(b"historical registry write must be rejected")
            workspace = root / "compiled"
            workspace.mkdir()
            (workspace / "manifest.json").write_text("{}\n", encoding="utf-8")
            library = root / "skill-global-library"

            with self.assertRaisesRegex(
                TEMPLATE_REGISTRY.TemplateRegistryError,
                "read-only",
            ):
                TEMPLATE_REGISTRY.store_template(
                    source,
                    workspace,
                    ["forbidden-new-alias"],
                    library=library,
                )

            self.assertFalse(library.exists())

    def test_intake_action_exposes_create_contract_field_values(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(
                json.dumps(
                    {
                        "field_contract": {
                            "image_policy": [
                                "ai-allowed",
                                "licensed-library",
                                "mixed",
                                "none",
                                "user-only",
                            ]
                        }
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            action = WORKFLOW.action_contract(
                project,
                {"stage": "intake", "next_action": "compile-create-contract"},
            )
            self.assertEqual(
                [
                    "ai-allowed",
                    "licensed-library",
                    "mixed",
                    "none",
                    "user-only",
                ],
                action["field_contract"]["image_policy"],
            )

    def test_ready_intake_contract_becomes_read_only_deterministic_input(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(
                json.dumps(self.complete_create_contract()) + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("compile-create-contract", action["kind"])
            self.assertEqual([], action["input_paths"])
            self.assertEqual([str(contract)], action["read_paths"])
            self.assertEqual("deterministic-command", action["boundary"])

    def test_pending_scope_receipt_still_requires_contract_compilation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            analysis.mkdir(parents=True)
            contract = analysis / "create_contract.json"
            contract.write_text(
                json.dumps(self.complete_create_contract()) + "\n",
                encoding="utf-8",
            )
            (analysis / "create_contract_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-create-contract-receipt.v1",
                        "status": "pending-contract",
                        "workflow_route": "direct-create",
                        "slides": 2,
                        "speaker_notes": "disabled",
                        "interaction_mode": "chat-fallback",
                        "template_adherence": "not-applicable",
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("compile-create-contract", action["kind"])
            self.assertEqual("deterministic-command", action["boundary"])
            self.assertEqual([str(contract)], action["read_paths"])

    def test_schema_less_create_receipt_is_never_current(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis").mkdir(parents=True)
            (project / "analysis/create_contract.json").write_text(
                json.dumps(self.complete_create_contract()) + "\n",
                encoding="utf-8",
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "speaker_notes": "disabled",
                        "template_adherence": "not-applicable",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            self.write_fresh_create_receipt(project)
            receipt = WORKFLOW.read_object(
                project / "analysis/create_contract_receipt.json"
            )
            receipt.pop("schema")
            WORKFLOW.write_json(
                project / "analysis/create_contract_receipt.json", receipt
            )
            spec = WORKFLOW.read_object(project / "presentation_spec.json")
            spec.pop("schema_version")
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            (project / "analysis/intake_guidance_report.json").unlink()
            (project / "analysis/preference_confirmation_report.json").unlink()

            self.assertFalse(
                WORKFLOW.PROJECT_MANAGER.create_contract_receipt_is_current(
                    project,
                    receipt,
                )
            )

    def test_schema_less_context_report_remains_readable_for_a_real_legacy_project(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis").mkdir(parents=True)
            WORKFLOW.write_json(
                project / "presentation_spec.json",
                {
                    "workflow_route": "full-create",
                    "length": {"mode": "fixed", "slides": 12},
                },
            )
            WORKFLOW.write_json(
                project / "analysis/context_package_report.json",
                {"status": "passed"},
            )

            self.assertIsNone(WORKFLOW.context_stage().advance(project))

    def test_full_create_drive_enters_context_without_preference_wait(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            contract.write_text(
                json.dumps(self.complete_create_contract("full-create", 6)) + "\n",
                encoding="utf-8",
            )

            produced = WORKFLOW.advance(project)["action"]
            self.assertEqual("deterministic-command", produced["boundary"])
            self.assertNotIn("wait", produced)

            def compile_once(argv: list[str], **_kwargs: object) -> mock.Mock:
                self.assertEqual("compile-create-contract", argv[-2])
                (project / "analysis/create_contract_receipt.json").write_text(
                    '{"status":"ready-for-context"}\n',
                    encoding="utf-8",
                )
                (project / "presentation_spec.json").write_text(
                    json.dumps(
                        {
                            "schema_version": 1,
                            "workflow_route": "full-create",
                            "length": {"mode": "fixed", "slides": 6},
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                self.write_fresh_create_receipt(project)
                return mock.Mock(returncode=0, stdout="create contract compiled")

            with mock.patch.object(
                WORKFLOW.PROCESS,
                "run",
                side_effect=compile_once,
            ) as run:
                result = WORKFLOW.drive(project)

            run.assert_called_once()
            self.assertEqual("context", result["stage"])
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertEqual(
                ["compile-create-contract"],
                [
                    item["kind"]
                    for item in result["deterministic_drive"]["executed"]
                ],
            )

    def test_incomplete_intake_contract_stays_at_model_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            payload = self.complete_create_contract()
            payload["core_request"] = ""
            contract.write_text(json.dumps(payload) + "\n", encoding="utf-8")

            result = WORKFLOW.advance(project)
            action = result["action"]

            self.assertEqual([str(contract)], action["input_paths"])
            self.assertEqual("model-input", action["boundary"])
            self.assertEqual([], action["argv"])
            self.assertNotIn("command", result)
            self.assertEqual("ready", result["status"])
            self.assertNotIn("fallback_owner", action["continuation"])
            self.assertTrue(
                action["continuation"]["must_continue_without_user_wakeup"]
            )

    def test_intake_single_writer_drive_and_preserving_conflict_recovery(self) -> None:
        templates = SKILL_ROOT / "assets/presentation-engine/templates"
        manager = WORKFLOW.PROJECT_MANAGER.ProjectManager()
        for conflict_name in (None, "intake_assessment.json", "presentation_spec.json"):
            with self.subTest(conflict=conflict_name), tempfile.TemporaryDirectory() as raw:
                with mock.patch.dict(
                    WORKFLOW.PROJECT_MANAGER.scaffold_project_artifact.__globals__,
                    {"SCAFFOLD_DIR": templates / "scaffolds"},
                ), mock.patch.dict(os.environ, {"CATALYST_PPT_ENGINE_TEMPLATES_DIR": str(templates)}):
                    bootstrap = manager.bootstrap_create(
                        "intake ownership", "full-create", 12, base_dir=raw,
                        doctor={"status": "passed", "core_ready": True, "core_qualified": True},
                    )
                    project = Path(bootstrap["project"])
                    initial = WORKFLOW.drive(project)
                    action = initial["action"]
                    contract_path = project / "analysis/create_contract.json"
                    self.assertEqual([str(contract_path)], action["input_paths"])
                    self.assertEqual([], action["argv"])
                    self.assertNotIn("command", initial)
                    self.assertEqual([], initial["deterministic_drive"]["executed"])
                    contract = WORKFLOW.read_object(contract_path)
                    contract.update({
                        "user_request": "制作十页正文的云计算行业研究 PPT",
                        "scenario": "行业研究",
                        "core_request": "说明云计算趋势和风险",
                        "preliminary_context": {
                            "audience": "产业研究团队",
                            "decision_or_action": "确定跟踪方向",
                            "material_richness": "insufficient",
                            "recognized_topics": ["云计算趋势"],
                            "gaps": [],
                        },
                    })
                    WORKFLOW.write_json(contract_path, contract)
                    original_contract = contract_path.read_bytes()
                    if conflict_name:
                        conflict = project / conflict_name
                        original = b'{"unrecognized_owner": "retain this content"}\n'
                        conflict.write_bytes(original)
                        failed = WORKFLOW.drive(project)
                        self.assertEqual("recovery-ready", failed["status"])
                        self.assertEqual(original, conflict.read_bytes())
                        receipt = WORKFLOW.FAILURE_RECEIPT.read_receipt(project)
                        repair = WORKFLOW.recover_deterministic_command(
                            project, receipt["failure_fingerprint"],
                        )
                        self.assertEqual("needs-repair", repair["status"])
                        self.assertEqual("model-input", repair["action"]["boundary"])
                        self.assertEqual(original, conflict.read_bytes())
                        # A diagnosed conflict is archived explicitly, never auto-deleted.
                        archived = project / "analysis" / f"original-{conflict_name}"
                        conflict.rename(archived)
                        WORKFLOW.authorize_deterministic_resume(
                            project, "Archived the identified test conflict; retain its bytes and continue the same task.",
                        )
                        self.assertEqual(original, archived.read_bytes())
                    result = WORKFLOW.drive(project)
                    self.assertEqual("context", result["stage"])
                    self.assertEqual(original_contract, contract_path.read_bytes())
                    receipt = WORKFLOW.FAILURE_RECEIPT.read_receipt(project)
                    self.assertTrue(receipt is None or receipt["status"] == "superseded")
                    create_receipt = WORKFLOW.read_object(project / "analysis/create_contract_receipt.json")
                    self.assertTrue(WORKFLOW.PROJECT_MANAGER.create_contract_receipt_is_current(project, create_receipt))
                    for report in ("intake_guidance_report.json", "preference_confirmation_report.json"):
                        self.assertEqual("passed", WORKFLOW.read_object(project / "analysis" / report)["status"])

    def test_intake_rejects_aliases_boolean_slides_and_malformed_open_decisions(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            payload = self.complete_create_contract()
            payload.update(
                {
                    "slides": True,
                    "image_policy": "AI_ALLOWED",
                    "open_decisions": [
                        {
                            "id": "D1",
                            "question": "是否采用？",
                            "blocking": True,
                            "impact": "阻断生成",
                            "invented": "second authority",
                        }
                    ],
                }
            )
            contract.write_text(json.dumps(payload) + "\n", encoding="utf-8")

            issues = WORKFLOW.create_contract_semantic_input_issues(project)

            self.assertTrue(any("slides" in item and "positive integer" in item for item in issues), issues)
            self.assertTrue(any("image_policy" in item for item in issues), issues)
            self.assertTrue(any("open_decisions[0]" in item and "unexpected" in item for item in issues), issues)
            self.assertTrue(any("open_decisions[0]" in item and "blocking" in item for item in issues), issues)

    def test_model_boundary_action_contains_only_ppt_domain_protocol(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            payload = self.complete_create_contract()
            payload["core_request"] = ""
            contract.write_text(json.dumps(payload) + "\n", encoding="utf-8")

            assert_domain_action(self, WORKFLOW.advance(project)["action"])

    def test_incomplete_intake_contract_names_every_structural_issue(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            payload = self.complete_create_contract()
            payload["core_request"] = ""
            payload["information_density"] = "high"
            payload["preliminary_context"]["gaps"] = ["缺少公开证据"]
            payload["field_contract"] = {
                "information_density": [
                    "finance-dense",
                    "standard",
                    "roadshow-lean",
                    "custom",
                ],
            }
            contract.write_text(json.dumps(payload) + "\n", encoding="utf-8")

            action = WORKFLOW.advance(project)["action"]

            issues = action["semantic_input_issues"]
            self.assertIn(
                "information_density: must be one of custom, finance-dense, roadshow-lean, standard",
                issues,
            )
            self.assertIn(
                "preliminary_context.gaps[0]: must be an object",
                issues,
            )
            self.assertIn(
                "core_request: required model-authored non-empty text",
                issues,
            )
            self.assertEqual(
                payload["field_contract"],
                action["field_contract"],
            )

    def test_gap_only_intake_stays_at_model_boundary_for_topic_ownership(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            contract = project / "analysis/create_contract.json"
            contract.parent.mkdir(parents=True)
            payload = self.complete_create_contract()
            payload["preliminary_context"]["recognized_topics"] = []
            payload["preliminary_context"]["gaps"] = [
                {
                    "gap": "缺少可比口径",
                    "reason": "现有材料没有统一口径",
                    "criticality": "critical",
                    "resolution_owner": "background",
                }
            ]
            contract.write_text(json.dumps(payload) + "\n", encoding="utf-8")

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("model-input", action["boundary"])
            self.assertIn(
                "preliminary_context.recognized_topics: requires at least one topic "
                "when gaps are present",
                action["semantic_input_issues"],
            )

    def test_workflow_prepares_provisional_candidate_inputs_without_manual_commands(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            (project / "analysis/page-context/P02.usage.json").unlink()
            (project / "analysis/layout-geometry/P02.candidate-scaffold.json").unlink()

            def materialize(argv: list[str], *, label: str) -> None:
                self.assertIn("--candidate-provisional", argv)
                self.assertIn("P02", argv)
                context = project / "analysis/page-context/P02.usage.json"
                scaffold = project / "analysis/layout-geometry/P02.candidate-scaffold.json"
                context.write_text("{}\n", encoding="utf-8")
                scaffold.write_text("{}\n", encoding="utf-8")

            with mock.patch.object(WORKFLOW, "run_checked", side_effect=materialize):
                preparation = WORKFLOW.advance(project)
                prepared = WORKFLOW.prepare_candidate_inputs(project, ["P02"])
                result = WORKFLOW.advance(project)

            self.assertEqual("prepare-candidate-inputs", preparation["action"]["kind"])
            self.assertEqual("candidate-provisional", prepared[0]["kind"])
            self.assertEqual([], result["prepared_inputs"])
            self.assertNotIn("commands", result)
            self.assertEqual(3, len(result["dispatches"]))
            p02 = next(item for item in result["dispatches"] if item["page"] == "P02")
            self.assertTrue(
                candidate_dispatch(p02)["inputs"]["page_scaffold"].endswith(
                    "P02.candidate-scaffold.json"
                )
            )

    def test_authoritative_scaffold_reuses_page_context_and_rebuilds_after_tamper(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            context_root = analysis / "page-context"
            scaffold_root = analysis / "layout-geometry"
            context_root.mkdir(parents=True)
            scaffold_root.mkdir(parents=True)
            deck = project / "deck_plan.json"
            design = project / "design_spec.md"
            lock = project / "spec_lock.md"
            deck.write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover"},
                            {"slide_number": 2, "role": "content"},
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            design.write_text("# design\n", encoding="utf-8")
            lock.write_text("# lock\n", encoding="utf-8")
            usage_path = context_root / "P02.usage.json"
            usage_path.write_text(
                json.dumps(
                    {
                        "page": "P02",
                        "output_mode": "bundle",
                        "inputs": [
                            {
                                "path": "deck_plan.json",
                                "exists": True,
                                "sha256": PAGE_CONTEXT.sha256(deck),
                            }
                        ],
                        "controlled_output": {"sha256": "a" * 64},
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            contract = {
                "schema": PAGE_CONTEXT.CONTRACT_SCHEMA,
                "page": "P02",
                "page_role": "content",
                "scaffold_kind": "candidate-provisional",
                "actual_composition_history": {"status": "candidate-provisional"},
            }
            candidate_scaffold = scaffold_root / "P02.candidate-scaffold.json"
            candidate_scaffold.write_text(
                json.dumps(
                    {
                        "schema": PAGE_CONTEXT.EVIDENCE_SCHEMA,
                        "page": "P02",
                        "contract": contract,
                        "contract_sha256": PAGE_CONTEXT.canonical_sha256(contract),
                        "inputs": {
                            "design_spec": {"sha256": PAGE_CONTEXT.sha256(design)},
                            "spec_lock": {"sha256": PAGE_CONTEXT.sha256(lock)},
                            "finance_defaults": {
                                "sha256": PAGE_CONTEXT.sha256(PAGE_CONTEXT.DEFAULTS_PATH)
                            },
                            "upstream_page_context_usage": {
                                "sha256": PAGE_CONTEXT.sha256(usage_path)
                            },
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            history = {"status": "no-prior-content", "recent_pages": []}
            with (
                mock.patch.object(
                    PAGE_CONTEXT.PROCESS,
                    "run",
                    side_effect=AssertionError("fresh page-context must be reused"),
                ) as process,
                mock.patch.object(
                    PAGE_CONTEXT,
                    "load_actual_composition_history",
                    return_value=history,
                ),
                mock.patch.object(
                    PAGE_CONTEXT,
                    "record_scaffold_evidence",
                    return_value=scaffold_root / "P02.scaffold.json",
                ) as record,
            ):
                status = PAGE_CONTEXT.main(
                    [
                        "page_geometry_context.py",
                        str(project),
                        "P02",
                        "--bundle",
                        "--record-usage",
                    ]
                )
            self.assertEqual(0, status)
            process.assert_not_called()
            written_contract = record.call_args.args[2]
            self.assertEqual("authoritative", written_contract["scaffold_kind"])
            self.assertEqual(history, written_contract["actual_composition_history"])
            self.assertEqual(
                {
                    key: value
                    for key, value in contract.items()
                    if key not in {"scaffold_kind", "actual_composition_history"}
                },
                {
                    key: value
                    for key, value in written_contract.items()
                    if key not in {"scaffold_kind", "actual_composition_history"}
                },
            )

            deck.write_text(deck.read_text(encoding="utf-8") + "\n", encoding="utf-8")
            failed_process = mock.Mock(returncode=5, stdout="", stderr="stale")
            with mock.patch.object(
                PAGE_CONTEXT.PROCESS,
                "run",
                return_value=failed_process,
            ) as process:
                status = PAGE_CONTEXT.main(
                    [
                        "page_geometry_context.py",
                        str(project),
                        "P02",
                        "--bundle",
                        "--record-usage",
                    ]
                )
            self.assertEqual(5, status)
            process.assert_called_once()

    def test_concurrent_candidate_transitions_preserve_both_state_updates(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            identifiers = [item["candidate_id"] for item in initial["dispatches"][:2]]
            self.assertEqual(2, len(identifiers))
            for identifier in identifiers:
                started = WORKFLOW.mark_candidate_work_started(project, identifier)
                self.assertTrue(started["accepted"])
            barrier = threading.Barrier(2)
            original_write_json = WORKFLOW.write_json

            def delayed_write(path: Path, payload: dict[str, object]) -> None:
                time.sleep(0.05)
                original_write_json(path, payload)

            for item in initial["dispatches"][:2]:
                output = project / str(item["output_path"])
                output.write_text("<svg/>\n", encoding="utf-8")

            def validate(
                _project: Path, _page: str, output: Path
            ) -> tuple[dict[str, object], dict[str, object]]:
                return candidate_check_result(project, output, output.parent.name)

            def mark(identifier: str) -> dict[str, object]:
                barrier.wait(timeout=1)
                return WORKFLOW.mark_candidate_ready(project, identifier)

            with (
                mock.patch.object(WORKFLOW, "write_json", side_effect=delayed_write),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "check_candidate_source",
                    side_effect=validate,
                ),
                ThreadPoolExecutor(max_workers=2) as pool,
            ):
                results = list(pool.map(mark, identifiers))

            self.assertTrue(all(item["status"] == "ready" for item in results))
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            for identifier in identifiers:
                self.assertEqual("ready", state["candidates"][identifier]["status"])


    def test_closeout_action_has_no_model_completion_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("completion_schema", action)
            self.assertNotIn("completion_file", action)
            self.assertNotIn("read_paths", action)

    def test_closeout_quality_blocker_without_bound_export_reruns_closeout(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.prepare_closeout_authoring_evidence(project)
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "quality-blocked",
                    "project": str(project),
                    "trust": {"status": "passed", "failures": []},
                    "source_fingerprint": WORKFLOW.REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                        WORKFLOW.REFINEMENT_CLOSEOUT.source_inputs(project)
                    ),
                    "release_errors": [
                        WORKFLOW.REFINEMENT_CLOSEOUT._release_error(
                            "explicit-non-negotiable-requirement-violated",
                            "requested notes are incomplete",
                        )
                    ],
                },
            )
            stale = project / "exports/previous.pptx"
            stale.parent.mkdir(parents=True, exist_ok=True)
            stale.write_bytes(b"previous export")
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": stale.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(stale),
                    },
                },
            )

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("output", action)
            self.assertNotEqual("prepare-working-draft", action["kind"])

    def test_closeout_quality_blocker_exposes_current_hash_bound_export_as_draft(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.prepare_closeout_authoring_evidence(project)
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "quality-blocked",
                    "project": str(project),
                    "trust": {"status": "passed", "failures": []},
                    "source_fingerprint": WORKFLOW.REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                        WORKFLOW.REFINEMENT_CLOSEOUT.source_inputs(project)
                    ),
                    "release_errors": [
                        WORKFLOW.REFINEMENT_CLOSEOUT._release_error(
                            "severe-layout-disorder-body-unreadable",
                            "major visible overlap remains",
                            page="P02",
                        )
                    ],
                },
            )
            output = project / "exports/current-editable.pptx"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(b"receipt-bound editable pptx")
            WORKFLOW.write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": str(output.relative_to(project)),
                        "sha256": WORKFLOW.sha256(output),
                    },
                },
            )
            report_path = project / "analysis/refinement_closeout_report.json"
            report = WORKFLOW.read_object(report_path)
            assert report is not None
            report["output"] = str(output)
            report["output_sha256"] = WORKFLOW.sha256(output)
            report["export_receipt_sha256"] = WORKFLOW.sha256(
                project / "exports/current_export_receipt.json"
            )
            WORKFLOW.write_json(report_path, report)

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("stop-closeout-quality-blocker", action["kind"])
            self.assertEqual(str(output), action["output"])
            self.assertEqual(WORKFLOW.sha256(output), action["output_sha256"])
            self.assertFalse(action["formal_delivery"])
            self.assertEqual("quality-blocked", action["delivery_status"])

    @staticmethod
    def prepare_completed_closeout(project: Path) -> tuple[Path, Path, Path]:
        WorkflowControlTests.prepare_closeout_authoring_evidence(project)
        export = project / "exports/final.pptx"
        WorkflowControlTests.write_minimal_pptx(project, export, slides=1)
        receipt = project / "exports/current_export_receipt.json"
        WORKFLOW.write_json(
            receipt,
            {
                "schema": "catalyst.pptx-export-receipt.v1",
                "status": "passed",
                "output": {
                    "path": export.relative_to(project).as_posix(),
                    "sha256": WORKFLOW.sha256(export),
                },
            },
        )
        closeout_report = project / "analysis/refinement_closeout_report.json"
        WORKFLOW.write_json(
            closeout_report,
            {
                "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                "status": "completed-with-warnings",
                "project": str(project),
                "trust": {"status": "passed", "failures": []},
                "source_fingerprint": WORKFLOW.REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                    WORKFLOW.REFINEMENT_CLOSEOUT.source_inputs(project)
                ),
                "diagnostics": [
                    {
                        "id": "body-below-target",
                        "message": "body is below the preferred target",
                    }
                ],
                "release_errors": [],
                "output": str(export),
                "output_sha256": WORKFLOW.sha256(export),
                "export_receipt_sha256": WORKFLOW.sha256(receipt),
            },
        )

        WORKFLOW.write_json(WORKFLOW.REFINEMENT_CLOSEOUT.WORKFLOW_TIMING.output_path(project, "create"), {
            "schema": "catalyst.ppt-workflow-timing.v3", "route": "create",
            "status": "completed", "pauses": [], "candidate_waits": [],
            "stages": [
                {"stage": stage, "status": "completed", "duration_ms": 1}
                for stage in ("intake", "context", "planning", "authoring", "closeout")
            ],
        })
        WORKFLOW.write_json(project / "exports/svg_quality_report.json", {
            "stage": "final", "categories": {},
            "source_fingerprint": {"files": [{
                "file": "P01.svg", "sha256": WORKFLOW.sha256(project / "svg_output/P01.svg"),
            }]},
        })
        return export, receipt, closeout_report

    def test_completed_closeout_is_a_terminal_delivery_contract_with_no_followup_exec(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            export, receipt, closeout_report = self.prepare_completed_closeout(project)

            main_action = WORKFLOW.closeout_main_action(project)
            payload = {
                "status": "completed",
                "stage": "closeout",
                "next_action": "deliver-completed-pptx",
                "main_action": main_action,
            }
            action = WORKFLOW.action_contract(project, payload)

            self.assertEqual("deliver-completed-pptx", action["kind"])
            self.assertEqual("terminal", action["boundary"])
            self.assertEqual([], action["argv"])
            self.assertEqual(str(export), action["output"])
            self.assertEqual(WORKFLOW.sha256(export), action["output_sha256"])
            self.assertEqual("completed-with-warnings", action["delivery_status"])
            self.assertEqual("closeout-diagnostic", action["delivery_warnings"][0]["gate_family"])
            self.assertIn(str(closeout_report), action["read_paths"])
            self.assertEqual([], action["preview_paths"])

            with mock.patch.object(
                WORKFLOW,
                "advance",
                return_value={**payload, "action": action},
            ), mock.patch.object(WORKFLOW.PROCESS, "run") as run:
                result = WORKFLOW.drive(project)
            run.assert_not_called()
            self.assertEqual("completed", result["status"])
            self.assertEqual("deliver-completed-pptx", result["action"]["kind"])

            # The direct command must share the same completed-result semantics.
            for options in ([], ["--output", str(export)], ["--report", str(closeout_report)]):
                with self.subTest(options=options):
                    before = {
                        path.relative_to(project): (path.read_bytes(), path.stat().st_mtime_ns)
                        for path in project.rglob("*") if path.is_file()
                    }
                    with (
                        mock.patch.object(sys, "argv", ["refinement-closeout", str(project), *options]),
                        mock.patch.object(
                            WORKFLOW.REFINEMENT_CLOSEOUT, "run_step",
                            side_effect=AssertionError("completed Closeout must not execute a step"),
                        ) as step,
                        redirect_stdout(io.StringIO()) as stdout,
                    ):
                        self.assertEqual(0, WORKFLOW.REFINEMENT_CLOSEOUT.main())
                    step.assert_not_called()
                    self.assertIn(str(export), stdout.getvalue())
                    self.assertEqual(before, {
                        path.relative_to(project): (path.read_bytes(), path.stat().st_mtime_ns)
                        for path in project.rglob("*") if path.is_file()
                    })

    def test_direct_closeout_revalidates_changed_evidence_and_explicit_options(self) -> None:
        closeout = WORKFLOW.REFINEMENT_CLOSEOUT
        cases = (
            "source", "receipt", "output-bytes", "missing-output", "failed-report",
            "quality-blocked", "different-output", "different-report", "terminal-failure",
        )
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=1)
                export, receipt, report_path = self.prepare_completed_closeout(project)
                report = WORKFLOW.read_object(report_path)
                self.assertTrue(closeout.report_is_fresh(project, report))
                options = []
                if case == "source":
                    (project / "design_spec.md").write_text("# Changed design\n", encoding="utf-8")
                elif case == "receipt":
                    receipt.write_text(receipt.read_text() + "\n", encoding="utf-8")
                elif case == "output-bytes":
                    export.write_bytes(b"damaged PPTX")
                elif case == "missing-output":
                    export.unlink()
                elif case in {"failed-report", "quality-blocked"}:
                    report["status"] = "failed" if case == "failed-report" else "quality-blocked"
                    if case == "quality-blocked":
                        report["release_errors"] = [closeout._release_error(
                            "severe-layout-disorder-body-unreadable", "confirmed unreadable body",
                        )]
                    WORKFLOW.write_json(report_path, report)
                    if case == "quality-blocked":
                        self.assertTrue(closeout.report_is_fresh(project, report))
                elif case == "different-output":
                    options = ["--output", str(project / "exports/new.pptx")]
                elif case == "different-report":
                    report_path = project / "analysis/custom-closeout.json"
                    options = ["--report", str(report_path)]
                else:
                    WORKFLOW.write_json(WORKFLOW.deterministic_failure_path(project), {
                        "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                        "status": "terminal", "stage": "closeout", "action_kind": "run-closeout",
                        "failure_fingerprint": "f" * 64,
                    })
                # A failed export proves invalidated evidence reached the original execution
                # and recovery path, rather than being mislabeled as reusable success.
                with (
                    mock.patch.object(sys, "argv", ["refinement-closeout", str(project), *options]),
                    mock.patch.object(closeout, "run_step", side_effect=[
                        (0, 0.01, []), (17, 0.01, ["export failed"]),
                    ]) as step,
                    redirect_stdout(io.StringIO()) as stdout,
                    redirect_stderr(io.StringIO()),
                ):
                    code = closeout.main()
                    self.assertEqual(1 if case == "terminal-failure" else 17, code, stdout.getvalue())
                self.assertNotIn("(reused)", stdout.getvalue())
                if case == "terminal-failure":
                    step.assert_not_called()
                    self.assertEqual(report, WORKFLOW.read_object(report_path))
                    continue
                self.assertEqual(2, step.call_count)
                if case == "different-output":
                    self.assertIn(options[1], step.call_args_list[-1].args[1])
                failure = WORKFLOW.read_object(report_path)
                self.assertEqual("failed", failure["status"])
                self.assertEqual("deterministic-command", failure["failure_scope"])
                self.assertFalse(closeout.report_is_fresh(project, failure))
                self.assertEqual(
                    "closeout-completed" if case == "different-report" else "run-closeout",
                    WORKFLOW.closeout_main_action(project)["kind"],
                )
                if case == "failed-report":
                    with (
                        mock.patch.object(sys, "argv", ["refinement-closeout", str(project)]),
                        mock.patch.object(closeout, "run_step", return_value=(0, 0.01, [])) as retry,
                        redirect_stdout(io.StringIO()),
                    ):
                        self.assertEqual(0, closeout.main())
                    self.assertEqual(2, retry.call_count)
                    self.assertEqual("passed", WORKFLOW.read_object(report_path)["status"])
                    with (
                        mock.patch.object(sys, "argv", ["refinement-closeout", str(project)]),
                        mock.patch.object(closeout, "run_step") as repeat,
                        redirect_stdout(io.StringIO()),
                    ):
                        self.assertEqual(0, closeout.main())
                    repeat.assert_not_called()

    def test_authoring_action_exposes_bound_closeout_repair_context(self) -> None:
        repair_context = {
            "page": "P04",
            "failed_step": "post-export-typography",
            "reason": "restore the bound title text",
            "targets": [{"id": "title-text-mismatch"}],
        }
        action = WORKFLOW.authoring_stage().action_contract(
            Path("/tmp/authoring-repair-context"),
            {
                "main_action": {
                    "kind": "repair-authored-page",
                    "read_paths": ["repair.json"],
                    "input_paths": ["P04.svg"],
                    "output_paths": ["P04.svg"],
                    "completion_command": ["python", "submit.py"],
                    "repair_context": repair_context,
                },
                "dispatches": [],
                "prepared_inputs": [],
            },
        )

        assert action is not None
        self.assertEqual(repair_context, action["repair_context"])






    def test_closeout_has_no_model_review_completion_entrypoint(self) -> None:
        with self.assertRaises(AttributeError):
            getattr(WORKFLOW, "complete_closeout_review")

    def test_page_scaffold_carries_compact_mechanical_svg_contract(self) -> None:
        contract = PAGE_CONTEXT.build_geometry_contract(
            "P02",
            "dense",
            scaffold_kind="candidate-provisional",
        )

        authoring = contract["svg_authoring_contract"]
        self.assertIn("editable SVG", authoring["output"])
        self.assertTrue(any("tspan" in item for item in authoring["required"]))
        self.assertTrue(any("whole-page bitmap" in item for item in authoring["required"]))
        self.assertTrue(
            any(
                "one editable element" in item and "marker-start/marker-end" in item
                for item in authoring["required"]
            )
        )
        self.assertTrue(
            any(
                "marker-free open" in item and "one supported path" in item
                for item in authoring["required"]
            )
        )
        self.assertTrue(
            any(
                "rotated skinny rectangles" in item and "detached arrowheads" in item
                for item in authoring["required"]
            )
        )
        self.assertTrue(
            any(
                "marker-mid" in item and "detached arrow shafts/heads" in item
                for item in authoring["forbidden"]
            )
        )
        self.assertFalse(
            any("separate filled polygons" in item for item in authoring["required"])
        )
        self.assertTrue(any("universal card grid" in item for item in authoring["forbidden"]))
        self.assertTrue(
            any(
                "vertically stacked" in item and "align-y" in item
                for item in contract["content_page"]["required_relationships"]
            )
        )
        self.assertNotIn("coordinates", authoring)
        section_contract = PAGE_CONTEXT.build_geometry_contract(
            "P03",
            "breathing",
            template_binding={
                "mode": "structured",
                "frame_role": "section",
                "content_safe_area": {"x": 80, "y": 180, "width": 1120, "height": 460},
            },
        )
        self.assertEqual(
            "<x,y,width,height>",
            section_contract["content_page"]["root_attributes"][
                "data-layout-content-box"
            ],
        )

    def test_page_scaffold_exposes_header_and_typography_floors(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "title": "封面"},
                            {"slide_number": 2, "title": "规划锁定标题"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "spec_lock.md").write_text(
                """<!-- catalyst-ppt-pro-schema: spec-lock/v1 -->
## typography
- font_family: Arial, \"Kaiti SC\", STKaiti, KaiTi
- body: 16
- title: 36
- annotation: 13
- small_label: 12
- source: 10

## content_header
- scope: flat-content-pages
- variant: main-title-only
- title_area: 64,40,1152,104
- title_anchor: 64,76
- title_id_prefix: pptx-title-
- title_font_family: Arial, \"Kaiti SC\", STKaiti, KaiTi
- title_font_size: 36
- title_line_height: 43.2
- title_font_weight: 700
- title_color: #17212B
- rule_shape: rect
- rule_id_prefix: pptx-title-rule-
- rule_geometry: 64,112,1152,2
- rule_color: #2E6F95
- max_lines: 1
- subtitle: forbidden
- eyebrow: forbidden
- title_zone_page_number: forbidden
""",
                encoding="utf-8",
            )
            header = PAGE_CONTEXT.load_content_header_contract(
                project,
                "P02",
                "content",
                None,
            )
            typography = PAGE_CONTEXT.load_typography_contract(project)

        self.assertEqual("flat-main-title-only", header["mode"])
        self.assertEqual([64.0, 40.0, 1152.0, 104.0], header["title_area"])
        self.assertEqual([64.0, 112.0, 1152.0, 2.0], header["rule_geometry"])
        self.assertEqual("#2E6F95", header["rule_color"])
        self.assertEqual(1, header["max_lines"])
        self.assertEqual("规划锁定标题", header["expected_text"])
        self.assertEqual(12.8, typography["minimum_body_median_px"])
        self.assertEqual(28.8, typography["minimum_title_px"])
        self.assertEqual(13.0, typography["annotation_px"])
        self.assertEqual(12.0, typography["small_label_px"])
        self.assertEqual(10.0, typography["source_px"])

    def test_structured_body_header_projects_planning_owned_title(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover", "title": "Cover"},
                            {
                                "slide_number": 2,
                                "role": "content",
                                "title": "结构化模板也使用规划锁定标题",
                            },
                        ]
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

            header = PAGE_CONTEXT.load_content_header_contract(
                project,
                "P02",
                "content",
                {
                    "mode": "structured",
                    "frame_role": "body",
                    "title_safe_area": {
                        "x": 64,
                        "y": 40,
                        "width": 1152,
                        "height": 104,
                    },
                },
            )

        self.assertEqual("native-title-placeholder", header["mode"])
        self.assertEqual("结构化模板也使用规划锁定标题", header["expected_text"])

    def test_flat_body_starter_owns_title_shell_and_leaves_body_free(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover", "title": "Cover"},
                            {
                                "slide_number": 2,
                                "role": "content",
                                "title": "Unit economics decides durable value",
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "spec_lock.md").write_text(
                """## colors
- bg: #FFFFFF
- primary: #17324D
- accent: #2E6F95
- text: #17212B
""",
                encoding="utf-8",
            )
            contract = PAGE_CONTEXT.build_geometry_contract(
                "P02",
                "dense",
                page_role="content",
                content_header={
                    "mode": "flat-main-title-only",
                    "require_semantic_title": True,
                    "title_anchor": [64.0, 76.0],
                    "title_id_prefix": "pptx-title-",
                    "font_family": "Arial",
                    "font_size": 36.0,
                    "font_weight": "700",
                    "color": "#17212B",
                    "rule_id_prefix": "pptx-title-rule-",
                    "rule_geometry": [64.0, 112.0, 1152.0, 2.0],
                    "rule_color": "#17212B",
                    "root_attributes": {
                        "data-catalyst-title-safe-area": "64,40,1152,104",
                        "data-catalyst-require-semantic-title": "true",
                    },
                },
            )

            starter = PAGE_CONTEXT.write_mechanical_starter_svg(
                project,
                "P02",
                contract,
                scaffold_kind="candidate-provisional",
            )
            svg = starter.read_text(encoding="utf-8")

        self.assertIn('id="pptx-title-P02"', svg)
        self.assertIn('id="pptx-title-rule-P02"', svg)
        self.assertIn("Unit economics decides durable value", svg)
        self.assertIn('data-catalyst-title-safe-area="64,40,1152,104"', svg)
        self.assertIn('data-pptx-page-role="content"', svg)
        self.assertNotIn("data-layout-occupancy-zone", svg)
        self.assertNotIn("card", svg.casefold())

    def test_page_role_projection_is_complete_and_deterministic(self) -> None:
        expected = {
            "cover": "cover",
            "agenda": "toc",
            "section-divider": "section",
            "section": "section",
            "appendix-divider": "section",
            "closing": "ending",
            "content": "content",
        }
        self.assertEqual(
            expected,
            {role: PAGE_CONTEXT.pptx_page_role(role) for role in expected},
        )

    def test_closing_role_flows_from_deck_plan_into_page_context_and_scaffold(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            slides = [
                {
                    "slide_number": index,
                    "role": "closing" if index == 12 else "content",
                }
                for index in range(1, 13)
            ]
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": slides}) + "\n",
                encoding="utf-8",
            )
            (project / "design_spec.md").write_text(
                "# Design\n\n## IX. Content Outline\n\n"
                "- Page semantics live exclusively in deck_plan.json.\n",
                encoding="utf-8",
            )
            (project / "spec_lock.md").write_text(
                "# Spec Lock\n\n## page_rhythm\n- P12: breathing\n",
                encoding="utf-8",
            )

            result = WORKFLOW.PROJECT_MANAGER.build_page_context(project, "P12")
            bundle, _ = WORKFLOW.PROJECT_MANAGER.render_page_context(
                result,
                bundle=True,
            )
            role = PAGE_CONTEXT.extract_page_role(bundle)
            header = PAGE_CONTEXT.load_content_header_contract(
                project,
                "P12",
                role,
                None,
            )
            contract = PAGE_CONTEXT.build_geometry_contract(
                "P12",
                "breathing",
                page_role=role,
                content_header=header,
            )

        self.assertEqual("closing", result.context["page_context"]["role"])
        self.assertIn((project / "deck_plan.json").resolve(), result.inputs)
        self.assertEqual("closing", role)
        self.assertEqual("not-applicable", header["mode"])
        self.assertEqual("not-applicable", contract["content_page"]["status"])
        self.assertEqual(
            "signoff",
            contract["controlled_exemption"]["current_page_value"],
        )


    def test_export_geometry_accepts_p1000_but_rejects_noncanonical_keys(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            receipt = WORKFLOW.GEOMETRY_COMPATIBILITY.enable_project_page(
                project,
                "P1000",
                "connector repair",
            )
            self.assertEqual("P1000", receipt["page"])
            for invalid in ("P00", "P1", "P010"):
                with self.assertRaises(ValueError):
                    WORKFLOW.GEOMETRY_COMPATIBILITY.enable_project_page(
                        project,
                        invalid,
                        "connector repair",
                    )




    def test_ready_candidate_is_rebound_to_authoritative_scaffold_before_integration(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            p02 = next(item for item in initial["dispatches"] if item["page"] == "P02")
            identifier = str(p02["candidate_id"])
            for item in initial["dispatches"]:
                candidate_output = project / str(item["output_path"])
                candidate_output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=lambda _project, _page, candidate_output: candidate_check_result(
                    project,
                    candidate_output,
                    candidate_output.parent.name,
                ),
            ):
                for item in initial["dispatches"]:
                    WORKFLOW.mark_candidate_work_started(
                        project, str(item["candidate_id"])
                    )
                    WORKFLOW.mark_candidate_ready(
                        project, str(item["candidate_id"])
                    )
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            self.write_trusted_page_receipt(project, "P01")
            (project / "analysis/content_density_first_content_report.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.content-density-report.v1",
                        "status": "not-applicable",
                        "page": "P01",
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            calls: list[str] = []

            def materialize(argv: list[str], *, label: str) -> None:
                calls.append(label)
                if label.startswith("refresh actual composition"):
                    report = project / "analysis/layout-diversity/P01.report.json"
                    report.parent.mkdir(parents=True, exist_ok=True)
                    report.write_text("{}\n", encoding="utf-8")
                elif label == "prepare authoritative inputs for P02":
                    scaffold = project / "analysis/layout-geometry/P02.scaffold.json"
                    scaffold.write_text("{}\n", encoding="utf-8")

            with mock.patch.object(WORKFLOW, "run_checked", side_effect=materialize):
                result = WORKFLOW.advance(project)
                with mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "submit",
                    return_value={"status": "review-ready"},
                ):
                    integrated = WORKFLOW.integrate_candidate(project, identifier)

            self.assertEqual("integrate-candidate", result["action"]["kind"])
            self.assertTrue(
                candidate_dispatch(p02)["inputs"]["page_scaffold"].endswith(
                    "P02.candidate-scaffold.json"
                )
            )
            self.assertIsNone(result["authoritative_input"])
            self.assertEqual("review-ready", integrated["status"])
            self.assertEqual(
                [
                    "refresh actual composition through P01",
                    "prepare authoritative inputs for P02",
                ],
                calls,
            )

    def test_direct_two_page_p02_is_rebound_to_authoritative_scaffold_before_begin(self) -> None:
        """The provisional candidate scaffold cannot satisfy the formal P02 lease."""
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            WORKFLOW.advance(project)
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            self.write_trusted_page_receipt(project, "P01")
            (project / "analysis/content_density_first_content_report.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.content-density-report.v1",
                        "status": "not-applicable",
                        "page": "P01",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            provisional = (
                project / "analysis/layout-geometry/P02.candidate-scaffold.json"
            )
            self.assertTrue(provisional.is_file())
            authoritative = project / "analysis/layout-geometry/P02.scaffold.json"
            self.assertFalse(authoritative.exists())

            def materialize(_project: Path, page: str) -> dict[str, object]:
                self.assertEqual("P02", page)
                authoritative.write_text("{}\n", encoding="utf-8")
                return {
                    "page": page,
                    "kind": "authoritative",
                    "page_context": str(
                        project / "analysis/page-context/P02.usage.json"
                    ),
                    "page_scaffold": str(authoritative),
                }

            with mock.patch.object(
                WORKFLOW,
                "prepare_authoritative_inputs",
                side_effect=materialize,
            ) as prepare:
                preparation = WORKFLOW.advance(project)
                WORKFLOW.prepare_authoritative_inputs(project, "P02")
                result = WORKFLOW.advance(project)

            prepare.assert_called_once_with(project, "P02")
            self.assertEqual(
                "prepare-authoritative-inputs",
                preparation["action"]["kind"],
            )
            self.assertEqual("author-main-page", result["action"]["kind"])
            self.assertEqual("P02", result["action"]["page"])
            self.assertIsNone(result["authoritative_input"])

    def test_each_project_gets_its_own_six_candidate_slots(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            first = self.prepare_project(root / "first", slides=7)
            second = self.prepare_project(root / "second", slides=7)

            first_result = WORKFLOW.advance(first)
            second_result = WORKFLOW.advance(second)

            self.assertEqual(6, len(first_result["dispatches"]))
            self.assertEqual(6, len(second_result["dispatches"]))
            self.assertTrue(
                all(
                    item["work_mode"] == "delegated"
                    for item in first_result["dispatches"]
                )
            )
            self.assertEqual(0, first_result["available_candidate_slots"])
            self.assertEqual(0, second_result["available_candidate_slots"])
            first_ids = {item["candidate_id"] for item in first_result["dispatches"]}
            second_ids = {item["candidate_id"] for item in second_result["dispatches"]}
            self.assertTrue(first_ids.isdisjoint(second_ids))

    def test_advance_returns_complete_hash_bound_dispatch_payloads(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)

            result = WORKFLOW.advance(project)

            self.assertEqual(3, len(result["dispatches"]))
            self.assertNotIn("resource_policy", result)
            self.assertNotIn("engine_argv_prefix", result)
            self.assertIn("spawn_agent", result["action"]["instruction"])
            self.assertIn(
                "Do not read work_item.dispatch_path in the current Agent",
                result["action"]["instruction"],
            )
            self.assertIn(
                "Execute the already-prepared bounded work item at <dispatch_path>",
                result["action"]["instruction"],
            )
            self.assertIn(
                "not a new presentation request",
                result["action"]["instruction"],
            )
            self.assertIn(
                "Do not discover, select, or read any additional Skill",
                result["action"]["instruction"],
            )
            self.assertIn(
                "or copy full history",
                result["action"]["instruction"],
            )
            self.assertIn(
                "unchanged controller JSON and close only that completed worker",
                result["action"]["instruction"],
            )
            self.assertIn(
                "spawn the same in-flight candidate twice",
                result["action"]["instruction"],
            )
            self.assertIn(
                "without intervening commands or quality-contract reads",
                result["action"]["instruction"],
            )
            self.assertIn(
                "Only a successful spawn counts as offered",
                result["action"]["instruction"],
            )
            self.assertIn(
                "retry it before newer refill offers",
                result["action"]["instruction"],
            )
            self.assertIn(
                "accepted=false: idempotent=true",
                result["action"]["instruction"],
            )
            self.assertIn("candidate-capacity-full", result["action"]["instruction"])
            self.assertIn(
                "candidate-capacity-full means close and retain the same item for retry",
                result["action"]["instruction"],
            )
            self.assertIn(
                "short launcher.resume_command once",
                result["action"]["instruction"],
            )
            self.assertLess(
                result["action"]["instruction"].index(
                    "launcher.resume_command once"
                ),
                result["action"]["instruction"].index(
                    "before unrelated offers"
                ),
            )
            self.assertIn(
                "quality-contract reads",
                result["action"]["instruction"],
            )
            self.assertIn(
                "Never inspect or edit a delegated candidate SVG",
                result["action"]["instruction"],
            )
            self.assertIn(
                "main-agent-candidate-svg-edit",
                result["action"]["forbidden"],
            )
            self.assertIn(
                "return the final controller JSON unchanged",
                result["action"]["instruction"],
            )
            for item in result["dispatches"]:
                reference = item["work_item"]
                self.assertEqual(
                    {"dispatch_path", "dispatch_sha256"},
                    set(reference),
                )
                payload = candidate_dispatch(item)
                self.assertEqual(WORKFLOW.DISPATCH_SCHEMA, payload["schema"])
                self.assertEqual(item["candidate_id"], payload["candidate_id"])
                self.assertEqual("delegated", payload["work_mode"])
                self.assertIsInstance(payload["instruction"], str)
                self.assertEqual(
                    ["candidate_authoring_view", "page_scaffold"],
                    list(payload["inputs"]),
                )
                self.assertNotIn("required_files", payload["work_policy"])
                self.assertIn(
                    "create_goal", payload["work_policy"]["forbidden_actions"]
                )
                self.assertIn("inputs", payload["instruction"])
                self.assertIn("output_path", payload["instruction"])
                self.assertIn("launcher.ready_command", payload["instruction"])
                self.assertNotIn(str(project), payload["instruction"])
                for input_path in payload["inputs"].values():
                    self.assertNotIn(input_path, payload["instruction"])
                self.assertNotIn(payload["output_path"], payload["instruction"])
                self.assertIn("one uninterrupted final step", payload["instruction"])
                self.assertIn(
                    "execute launcher.start_command",
                    payload["instruction"],
                )
                self.assertIn("Continue only when", payload["instruction"])
                self.assertIn(
                    "execute launcher.ready_command exactly",
                    payload["instruction"],
                )
                self.assertIn(
                    "complete JSON object unchanged",
                    payload["instruction"],
                )
                self.assertIn("refill.new_dispatch", payload["instruction"])
                self.assertEqual(
                    ["controller returns a typed final result"],
                    payload["work_policy"]["stop_conditions"],
                )
                self.assertNotIn("start_argv", payload)
                self.assertNotIn("resume_argv", payload)
                launcher = payload["launcher"]
                self.assertEqual(
                    WORKFLOW.AUTHORING_STAGE_RUNTIME.CANDIDATE_LAUNCHER_SCHEMA,
                    launcher["schema"],
                )
                self.assertEqual("cwd-independent", launcher["cwd_contract"])
                for key in ("start_command", "ready_command", "resume_command"):
                    self.assertIsInstance(launcher[key], str)
                    self.assertNotIn(str(project), launcher[key])
                    self.assertNotIn(str(WORKFLOW.ENGINE_ENTRY), launcher[key])
                launcher_path = project.parent / launcher["start_command"].rsplit(" ", 1)[0]
                self.assertTrue(launcher_path.is_file())
                self.assertEqual(launcher["sha256"], WORKFLOW.sha256(launcher_path))
                self.assertEqual(
                    [payload["output_path"]],
                    payload["completion"]["author_write_only"],
                )
                self.assertNotIn("command", payload["completion"])
                self.assertNotIn("argv", payload["completion"])
                assert_domain_action(self, item)
                self.assertEqual(
                    {
                        "candidate_id",
                        "page",
                        "output_path",
                        "work_mode",
                        "work_item",
                    },
                    set(item),
                )
                dispatch_path = Path(str(reference["dispatch_path"]))
                self.assertEqual(
                    reference["dispatch_sha256"],
                    WORKFLOW.sha256(dispatch_path),
                )

    def test_candidate_dispatch_preserves_non_p01_concurrent_main_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            action = WORKFLOW.authoring_stage().action_contract(
                project,
                {
                    "dispatches": [{"output_path": "candidate.svg"}],
                    "main_action": {
                        "kind": "author-page-content",
                        "page": "P02",
                        "read_paths": ["page-view.json"],
                    },
                },
            )

            self.assertEqual("P02", action["concurrent_main_action"]["page"])

    def test_candidate_launcher_executes_bound_start_and_resume_without_long_argv(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(
                Path(raw) / "nested project workspace" / "project",
                slides=3,
            )
            worker_cwd = Path(raw) / "unrelated worker cwd"
            worker_cwd.mkdir()
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            payload = candidate_dispatch(candidate)
            launcher = payload["launcher"]

            started = subprocess.run(
                launcher["start_command"],
                cwd=worker_cwd,
                shell=True,
                check=False,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )

            self.assertEqual(0, started.returncode, started.stderr)
            self.assertTrue(json.loads(started.stdout)["accepted"])

            resumed = subprocess.run(
                launcher["resume_command"],
                cwd=worker_cwd,
                shell=True,
                check=False,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )

            self.assertEqual(0, resumed.returncode, resumed.stderr)
            self.assertEqual("work-ready", json.loads(resumed.stdout)["status"])
            idempotent = subprocess.run(
                launcher["resume_command"],
                cwd=worker_cwd,
                shell=True,
                check=False,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            self.assertEqual(0, idempotent.returncode, idempotent.stderr)
            self.assertTrue(json.loads(idempotent.stdout)["idempotent"])

    def test_candidate_timing_starts_only_after_launcher_accepts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            timing = WORKFLOW.AUTHORING.WORKFLOW_TIMING
            for stage in ("intake", "context", "planning"):
                timing.ensure_started(project, "create", stage)
                timing.ensure_completed(project, "create", stage)
            timing.ensure_started(project, "create", "authoring")
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            timing_path = timing.output_path(project, "create")

            before = json.loads(timing_path.read_text(encoding="utf-8"))
            self.assertEqual([], before["candidate_waits"])

            identifier = str(candidate["candidate_id"])
            accepted = WORKFLOW.mark_candidate_work_started(project, identifier)
            duplicate = WORKFLOW.mark_candidate_work_started(project, identifier)

            self.assertTrue(accepted["accepted"])
            self.assertFalse(duplicate["accepted"])
            after = json.loads(timing_path.read_text(encoding="utf-8"))
            self.assertEqual(1, len(after["candidate_waits"]))
            self.assertEqual(identifier, after["candidate_waits"][0]["candidate_id"])
            self.assertEqual("inProgress", after["candidate_waits"][0]["status"])

    def test_candidate_dispatch_preserves_page_order_and_uses_read_only_view(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## colors
- bg: #FFFFFF
- primary: #123456
- accent: #3366FF
- text: #111111
- surface_soft: #F2F4F7
- surface_accent: #EBF0FF
- border: #D6DBE3
- muted_text: #5F6673

## typography
- font_family: Arial
- body: 16
- title: 36
- annotation: 13
- small_label: 12
- source: 10
""",
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "cover",
                                "title": "P01 private title",
                            },
                            {
                                "slide_number": 2,
                                "role": "section",
                                "title": "P02 private title",
                            },
                            {
                                "slide_number": 3,
                                "role": "evidence",
                                "title": "P03 target title",
                                "key_message": "P03 target conclusion",
                                "visual_representation": "comparison matrix and chart",
                                "evidence_requirements": [
                                    {"fact": index, "source": f"S{index:02d}"}
                                    for index in range(1, 9)
                                ],
                            },
                            {
                                "slide_number": 4,
                                "role": "content",
                                "title": "P04 private title",
                            },
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            planning_contract = project / "analysis/planning_contract.json"
            planning_contract.write_text(
                json.dumps({"core_message": "P03 global authoring thesis"}) + "\n",
                encoding="utf-8",
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_report.json",
                require_storyboard_approval=True,
            )

            result = WORKFLOW.advance(project)

            state = json.loads(
                (project / "analysis/workflow_state.json").read_text(encoding="utf-8")
            )
            scheduled = sorted(
                state["candidates"].values(),
                key=lambda item: item["created_at_ns"],
            )
            self.assertEqual(["P02", "P03", "P04"], [item["page"] for item in scheduled])
            p03 = next(item for item in result["dispatches"] if item["page"] == "P03")
            payload = candidate_dispatch(p03)
            view_path = Path(payload["inputs"]["candidate_authoring_view"])
            view = json.loads(view_path.read_text(encoding="utf-8"))
            self.assertEqual("derived-read-only", view["authority"])
            self.assertTrue(view["rebuildable"])
            self.assertEqual(3, view["page_task"]["slide_number"])
            self.assertEqual(
                WORKFLOW.sha256(planning_contract),
                view["source_bindings"]["planning_contract"]["sha256"],
            )
            candidate_inputs = WORKFLOW.AUTHORING.candidate_check_inputs(
                project,
                {
                    "path": "analysis/page-candidates/P03/agent/P03.svg",
                    "sha256": "candidate-source-hash",
                },
                page="P03",
            )
            self.assertEqual(
                WORKFLOW.sha256(planning_contract),
                candidate_inputs["planning_contract_sha256"],
            )
            self.assertEqual(
                WORKFLOW.sha256(view_path),
                candidate_inputs["candidate_authoring_view_sha256"],
            )
            serialized = json.dumps(view, ensure_ascii=False)
            self.assertIn("P03 target title", serialized)
            self.assertNotIn("P02 private title", serialized)
            self.assertNotIn("P04 private title", serialized)
            self.assertNotIn("design_contract", view)
            self.assertNotIn("spec_lock", view)
            self.assertEqual(
                "#F2F4F7",
                view["global_authoring_contract"]["colors"]["surface_soft"],
            )
            self.assertEqual(
                "13",
                view["global_authoring_contract"]["typography"]["annotation"],
            )
            self.assertEqual(
                "10",
                view["global_authoring_contract"]["typography"]["source"],
            )
            self.assertLess(len(serialized.encode("utf-8")), 12_000)
            self.assertNotIn("schedule_hint", view)
            self.assertEqual(
                WORKFLOW.sha256(project / "deck_plan.json"),
                view["source_bindings"]["deck_plan"]["sha256"],
            )

    def test_candidate_allocation_preseeds_hash_bound_mechanical_shell(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            starter = project / "analysis/layout-geometry/P03.candidate-starter.svg"
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-catalyst-mechanical-shell="true"/>\n',
                encoding="utf-8",
            )
            scaffold = project / "analysis/layout-geometry/P03.candidate-scaffold.json"
            scaffold.write_text(
                json.dumps(
                    {
                        "starter_svg": {
                            "path": "analysis/layout-geometry/P03.candidate-starter.svg",
                            "sha256": WORKFLOW.sha256(starter),
                        }
                    }
                ),
                encoding="utf-8",
            )

            result = WORKFLOW.advance(project)

            p03 = next(item for item in result["dispatches"] if item["page"] == "P03")
            output = project / str(p03["output_path"])
            self.assertEqual(starter.read_bytes(), output.read_bytes())
            payload = candidate_dispatch(p03)
            view = json.loads(
                Path(payload["inputs"]["candidate_authoring_view"]).read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                "analysis/layout-geometry/P03.candidate-starter.svg",
                view["mechanical_shell"]["path"],
            )
            self.assertIn("preserve", payload["instruction"].casefold())

    def test_missing_first_content_density_does_not_preempt_candidate_integration(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            candidate = next(item for item in initial["dispatches"] if item["page"] == "P02")
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(project, output, identifier),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            self.write_trusted_page_receipt(project, "P01")
            (project / "analysis/content_density_first_content_report.json").unlink()

            result = WORKFLOW.advance(project)

            self.assertEqual("complete-authoring-candidates", result["action"]["kind"])


    def test_drive_executes_only_zero_judgment_commands_then_stops(self) -> None:
        safe = {
            "main_action": {"kind": "complete-reviewed-page"},
            "action": {
                "argv": ["python", "complete.py"],
                "input_paths": [],
                "boundary": "deterministic-command",
            },
        }
        boundary = {
            "main_action": {"kind": "await-model-input"},
            "action": {
                "argv": [],
                "input_paths": ["review.json"],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=0, stdout="page completed")
        with (
            mock.patch.object(WORKFLOW, "advance", side_effect=[safe, boundary]),
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project"))

        run.assert_called_once()
        self.assertEqual(
            "agent-boundary", result["deterministic_drive"]["status"]
        )
        self.assertEqual(
            ["complete-reviewed-page"],
            [item["kind"] for item in result["deterministic_drive"]["executed"]],
        )

    def test_drive_stops_before_reexecuting_an_unchanged_successful_action(self) -> None:
        repeated = {
            "stage": "authoring",
            "main_action": {"kind": "integrate-candidate", "page": "P02"},
            "action": {
                "kind": "integrate-candidate",
                "argv": ["python", "author.py", "P02"],
                "input_paths": [],
                "boundary": "deterministic-command",
            },
        }
        process = mock.Mock(returncode=0, stdout="completed without advancing state")
        with (
            mock.patch.object(WORKFLOW, "advance", side_effect=[repeated, repeated]) as advance,
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project-without-plan"))

        self.assertEqual(2, advance.call_count)
        run.assert_called_once()
        self.assertEqual("failed", result["status"])
        self.assertEqual("stop-no-progress", result["next_action"])
        self.assertEqual("terminal", result["action"]["boundary"])
        self.assertEqual("no-progress", result["deterministic_drive"]["status"])
        self.assertEqual(1, len(result["deterministic_drive"]["executed"]))

    def test_drive_same_kind_on_different_pages_is_progress(self) -> None:
        def integrate(page: str) -> dict[str, object]:
            return {
                "stage": "authoring",
                "main_action": {"kind": "integrate-candidate", "page": page},
                "action": {
                    "kind": "integrate-candidate",
                    "argv": ["python", "author.py", page],
                    "input_paths": [],
                    "boundary": "deterministic-command",
                },
            }

        boundary = {
            "stage": "closeout",
            "action": {
                "kind": "await-model-input",
                "argv": [],
                "input_paths": [],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=0, stdout="completed")
        with (
            mock.patch.object(
                WORKFLOW,
                "advance",
                side_effect=[integrate("P02"), integrate("P03"), boundary],
            ),
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project-without-plan"))

        self.assertEqual(2, run.call_count)
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])
        self.assertEqual(
            ["integrate-candidate", "integrate-candidate"],
            [step["kind"] for step in result["deterministic_drive"]["executed"]],
        )
        self.assertTrue(
            all(
                set(step) == {"kind", "returncode"}
                for step in result["deterministic_drive"]["executed"]
            )
        )

    def test_twelve_page_drive_budget_reaches_boundary_after_twenty_five_steps(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)

            def integrate(page: str) -> dict[str, object]:
                return {
                    "stage": "authoring",
                    "main_action": {"kind": "integrate-candidate", "page": page},
                    "action": {
                        "kind": "integrate-candidate",
                        "argv": ["python", "author.py", page],
                        "input_paths": [],
                        "boundary": "deterministic-command",
                    },
                }

            boundary = {
                "stage": "closeout",
                "action": {
                    "kind": "await-model-input",
                    "argv": [],
                    "input_paths": [],
                    "boundary": "model-input",
                },
            }
            actions = [
                {
                    **integrate(f"P{page:02d}"),
                    "action": {
                        **integrate(f"P{page:02d}")["action"],
                        "argv": ["python", "author.py", f"P{page:02d}", phase],
                    },
                }
                for page in range(1, 13)
                for phase in ("integrate", "complete")
            ]
            actions.append(
                {
                    **integrate("P12"),
                    "action": {
                        **integrate("P12")["action"],
                        "argv": ["python", "author.py", "finalize"],
                    },
                }
            )
            process = mock.Mock(returncode=0, stdout="completed")
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[*actions, boundary]),
                mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
            ):
                result = WORKFLOW.drive(project)

        self.assertEqual(25, run.call_count)
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])
        self.assertEqual(25, len(result["deterministic_drive"]["executed"]))

    def test_twelve_page_drive_still_stops_before_the_twenty_seventh_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)

            def action(index: int) -> dict[str, object]:
                return {
                    "stage": "authoring",
                    "main_action": {"kind": "integrate-candidate", "page": f"P{index:02d}"},
                    "action": {
                        "kind": "integrate-candidate",
                        "argv": ["python", "author.py", f"step-{index}"],
                        "input_paths": [],
                        "boundary": "deterministic-command",
                    },
                }

            process = mock.Mock(returncode=0, stdout="completed")
            with (
                mock.patch.object(
                    WORKFLOW,
                    "advance",
                    side_effect=[action(index) for index in range(1, 28)],
                ),
                mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
            ):
                result = WORKFLOW.drive(project)

        self.assertEqual(26, run.call_count)
        self.assertEqual("step-limit", result["deterministic_drive"]["status"])
        self.assertEqual(26, len(result["deterministic_drive"]["executed"]))

    def test_drive_budget_remains_finite_and_missing_plan_uses_eight_steps(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()

            def action(index: int) -> dict[str, object]:
                return {
                    "stage": "authoring",
                    "main_action": {"kind": "integrate-candidate", "page": f"P{index:02d}"},
                    "action": {
                        "kind": "integrate-candidate",
                        "argv": ["python", "author.py", f"P{index:02d}"],
                        "input_paths": [],
                        "boundary": "deterministic-command",
                    },
                }

            actions = [action(index) for index in range(1, 10)]
            process = mock.Mock(returncode=0, stdout="completed")
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=actions),
                mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
            ):
                result = WORKFLOW.drive(project)

        self.assertEqual(8, run.call_count)
        self.assertEqual("step-limit", result["deterministic_drive"]["status"])
        self.assertEqual(8, len(result["deterministic_drive"]["executed"]))

    def test_drive_fails_closed_when_existing_page_contracts_disagree(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            WORKFLOW.write_json(
                project / "deck_plan.json",
                {"slides": [{"slide_number": index} for index in range(1, 12)]},
            )

            with self.assertRaisesRegex(RuntimeError, "locked page count mismatch"):
                WORKFLOW.drive(project)

    def test_failed_recovery_transition_breaks_no_progress_adjacency(self) -> None:
        def deterministic(token: str) -> dict[str, object]:
            return {
                "action": {
                    "kind": "integrate-candidate",
                    "argv": ["python", "author.py", token],
                    "input_paths": [],
                    "boundary": "deterministic-command",
                }
            }

        boundary = {
            "action": {
                "kind": "await-model-input",
                "argv": [],
                "input_paths": [],
                "boundary": "model-input",
            }
        }
        executor = mock.Mock()
        executor.run.side_effect = [
            mock.Mock(returncode=0, output_tail="A passed"),
            mock.Mock(returncode=1, output_tail="B failed"),
            mock.Mock(returncode=0, output_tail="A recovered"),
        ]
        driver = WORKFLOW.WorkflowDriver(
            executor=executor,
            max_steps=8,
            allowed_kinds=frozenset({"integrate-candidate"}),
            category=lambda _kind: "render",
        )
        advances = iter([deterministic("A"), deterministic("B"), deterministic("A"), boundary])

        result = driver.run(
            Path("/tmp/project-without-plan"),
            advance=lambda _project: next(advances),
            command_failed=lambda *_args: (None, True),
        )

        self.assertEqual(3, executor.run.call_count)
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])

    def test_drive_executes_template_profile_input_preparation(self) -> None:
        prepare_profile = {
            "stage": "template",
            "action": {
                "kind": "prepare-template-profile-input",
                "argv": ["python", "engine.py", "template-profile", "project", "prepare"],
                "input_paths": [],
                "output_paths": ["analysis/template_profile_input.json"],
                "boundary": "deterministic-command",
            },
        }
        completion_boundary = {
            "stage": "template",
            "action": {
                "kind": "complete-template-profile",
                "argv": [],
                "input_paths": [],
                "output_paths": ["analysis/template_brand_profile.json"],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=0, stdout="template profile input prepared")
        with (
            mock.patch.object(
                WORKFLOW,
                "advance",
                side_effect=[prepare_profile, completion_boundary],
            ),
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project"))

        run.assert_called_once_with(
            prepare_profile["action"]["argv"],
            stdout=WORKFLOW.subprocess.PIPE,
            stderr=WORKFLOW.subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            category=WORKFLOW.deterministic_process_category(
                "prepare-template-profile-input"
            ),
            label="workflow-prepare-template-profile-input",
            receipt_dir=Path("/tmp/project").resolve() / "analysis/process-timeouts",
        )
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])
        self.assertEqual(
            ["prepare-template-profile-input"],
            [item["kind"] for item in result["deterministic_drive"]["executed"]],
        )

    def test_drive_returns_the_post_failure_authoring_repair_boundary(self) -> None:
        safe = {
            "main_action": {"kind": "submit-authored-page"},
            "action": {
                "argv": ["python", "submit.py"],
                "input_paths": [],
                "boundary": "deterministic-command",
            },
        }
        repair = {
            "main_action": {"kind": "repair-authored-page"},
            "action": {
                "kind": "repair-authored-page",
                "argv": [],
                "input_paths": ["P01.svg"],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=1, stdout="geometry report contains Hard targets")
        with (
            mock.patch.object(WORKFLOW, "advance", side_effect=[safe, repair]) as advance,
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process),
        ):
            result = WORKFLOW.drive(Path("/tmp/project"))

        self.assertEqual(2, advance.call_count)
        self.assertEqual("repair-authored-page", result["action"]["kind"])
        self.assertIn("failure_fingerprint", result["action"])
        self.assertEqual("command-failed", result["deterministic_drive"]["status"])

    def test_scale_gate_failure_returns_typed_planning_repair_not_retry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            WORKFLOW.write_json(
                project / "analysis/planning_semantic_input.json",
                self.complete_planning_payload(),
            )
            failed = {
                "stage": "planning",
                "action": {
                    "kind": "complete-scale-readiness",
                    "argv": ["python", "scale-gate.py"],
                    "read_paths": [str(project / "deck_plan.json")],
                    "input_paths": [],
                    "output_paths": [
                        str(project / "analysis/scale_readiness_report.json")
                    ],
                    "boundary": "deterministic-command",
                },
            }
            canonical_action = json.loads(json.dumps(failed["action"]))
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(
                        returncode=1,
                        stdout="scale readiness gate failed: Hard evidence gap",
                    ),
                ),
            ):
                result = WORKFLOW.drive(project)

            action = result["action"]
            self.assertEqual("repair-complete-scale-readiness-input", action["kind"])
            self.assertEqual("model-input", action["boundary"])
            self.assertIn("completion_schema", action)
            self.assertEqual("complete-planning", action["completion_command"][-5])
            self.assertEqual(
                [
                    "--action-fingerprint",
                    action["semantic_action_fingerprint"],
                    "--completion-file",
                    action["completion_file"],
                ],
                action["completion_command"][-4:],
            )
            self.assertEqual([action["completion_file"]], action["input_paths"])
            self.assertIn("failure_fingerprint", action)
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())

            current = {"stage": "planning", "action": canonical_action}
            stage = WORKFLOW.planning_stage()
            with (
                mock.patch.object(WORKFLOW, "_advance_stages", return_value=current),
                mock.patch.object(WORKFLOW, "planning_stage", return_value=stage),
                mock.patch.object(
                    stage,
                    "complete",
                    return_value=WORKFLOW.Transition.continue_with("drive"),
                ) as complete,
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
            ):
                completed = WORKFLOW.complete_planning(
                    project,
                    self.complete_planning_payload(),
                    action_fingerprint=action["semantic_action_fingerprint"],
                )

            self.assertEqual("ready", completed["status"])
            complete.assert_called_once()

    def test_context_repair_completion_reconstructs_schema_after_process_boundary(
        self,
    ) -> None:
        cases = (
            (
                "compile-context-plan",
                "complete-context-plan",
                "complete-context-package",
                "context plan compilation failed: rejected",
                "complete_plan",
                WORKFLOW.complete_context_plan,
                WORKFLOW.complete_context_package,
            ),
            (
                "compile-context-package",
                "complete-context-package",
                "complete-context-plan",
                "context package gate failed: rejected",
                "complete_package",
                WORKFLOW.complete_context_package,
                WORKFLOW.complete_context_plan,
            ),
        )
        for (
            compile_kind,
            target,
            sibling_target,
            failure_output,
            commit_method,
            submit,
            submit_sibling,
        ) in cases:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=2)
                source = project / "presentation_spec.json"
                failed = {
                    "stage": "context",
                    "action": {
                        "kind": compile_kind,
                        "argv": ["python", f"{compile_kind}.py"],
                        "read_paths": [str(source)],
                        "input_paths": [],
                        "output_paths": [],
                        "boundary": "deterministic-command",
                    },
                }
                current_compile = copy.deepcopy(failed)
                with (
                    mock.patch.object(
                        WORKFLOW,
                        "advance",
                        side_effect=[failed, failed],
                    ),
                    mock.patch.object(
                        WORKFLOW.PROCESS,
                        "run",
                        return_value=mock.Mock(
                            returncode=1,
                            stdout=failure_output,
                        ),
                    ),
                ):
                    issued = WORKFLOW.drive(project)

                repair = issued["action"]
                self.assertEqual(target, repair["completion_command"][-5])
                fingerprint = repair["semantic_action_fingerprint"]
                self.assertIsInstance(repair["completion_schema"], dict)

                stage = WORKFLOW.context_stage()
                with (
                    mock.patch.object(
                        WORKFLOW,
                        "_advance_stages",
                        return_value=current_compile,
                    ),
                    mock.patch.object(
                        stage,
                        commit_method,
                        return_value=WORKFLOW.Transition.continue_with("drive"),
                    ) as commit,
                    mock.patch.object(
                        WORKFLOW,
                        "drive",
                        return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                    ),
                ):
                    with self.assertRaisesRegex(
                        ValueError,
                        f"stale semantic action for {sibling_target}",
                    ):
                        submit_sibling(
                            project,
                            {},
                            action_fingerprint=fingerprint,
                        )
                    completed = submit(
                        project,
                        {},
                        action_fingerprint=fingerprint,
                    )

                self.assertEqual("ready", completed["status"])
                commit.assert_called_once()

    def test_every_semantic_deterministic_action_routes_to_model_issues(self) -> None:
        cases = {
            "compile-create-contract": (
                "intake",
                "intake guidance gate failed: rejected",
            ),
            "compile-context-plan": (
                "context",
                "context plan compilation failed: rejected",
            ),
            "compile-context-package": (
                "context",
                "context package gate failed: rejected",
            ),
            "compile-planning-contract": (
                "planning",
                "planning semantic input issues: rejected",
            ),
            "complete-storyboard-draft": (
                "planning",
                "storyboard draft gate failed: rejected",
            ),
            "complete-scale-readiness": (
                "planning",
                "scale readiness gate failed: rejected",
            ),
        }
        for kind, (stage, failure_output) in cases.items():
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=2)
                WORKFLOW.write_json(
                    project / "analysis/planning_semantic_input.json",
                    self.complete_planning_payload(),
                )
                if kind == "complete-storyboard-draft":
                    (project / "deck_storyboard.md").write_text(
                        "# 逐页内容方案\n", encoding="utf-8"
                    )
                    (project / "analysis/strategist_decision.json").write_text(
                        '{"status":"selected"}\n', encoding="utf-8"
                    )
                    (project / "analysis/storyboard_draft_report.json").write_text(
                        '{"status":"failed"}\n', encoding="utf-8"
                    )
                    (project / "analysis/scale_readiness_draft_report.json").write_text(
                        '{"status":"failed"}\n', encoding="utf-8"
                    )
                failed = {
                    "stage": stage,
                    "action": {
                        "kind": kind,
                        "argv": ["python", f"{kind}.py"],
                        "read_paths": [],
                        "input_paths": [],
                        "output_paths": [],
                        "boundary": "deterministic-command",
                    },
                }
                with (
                    mock.patch.object(
                        WORKFLOW, "advance", side_effect=[failed, failed]
                    ),
                    mock.patch.object(
                        WORKFLOW.PROCESS,
                        "run",
                        return_value=mock.Mock(
                            returncode=1,
                            stdout=failure_output,
                        ),
                    ),
                ):
                    result = WORKFLOW.drive(project)

                self.assertEqual("model-input", result["action"]["boundary"])
                self.assertIn("semantic_input_issues", result["action"])
                self.assertIn("failure_fingerprint", result["action"])
                self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())

    def test_context_member_receipt_rejection_returns_model_input_not_mechanical_retry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=10)
            action = {
                "kind": "compile-context-receipts",
                "argv": ["python", "compile-context-receipts.py"],
                "read_paths": [str(project / "analysis/context-orchestration/member-work/CTX-01/facts.json")],
                "input_paths": [],
                "output_paths": [],
                "boundary": "deterministic-command",
            }
            failed = {"stage": "context", "action": action}
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(
                        returncode=1,
                        stdout=(
                            "Context member fact F003 has invalid source references "
                            "for CTX-01"
                        ),
                    ),
                ),
            ):
                result = WORKFLOW.drive(project)

            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertEqual(
                "repair-compile-context-receipts-input", result["action"]["kind"]
            )
            self.assertEqual(action["read_paths"], result["action"]["input_paths"])
            self.assertIn("exact question IDs", result["action"]["instruction"])
            self.assertIn("do not broaden", result["action"]["instruction"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())

    def test_context_receipt_repair_authorizes_one_output_hash_rebind(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)

            def prepare(name: str) -> tuple[Path, Path, Path]:
                project = (root / name).resolve()
                route_root = project / "analysis/context-orchestration"
                dispatch_root = route_root / "dispatches"
                output_root = route_root / "member-work/CTX-01"
                dispatch_root.mkdir(parents=True)
                output_root.mkdir(parents=True)
                route_path = route_root / "context_route_plan.json"
                route_path.write_text(
                    '{"route":"research-build","selected_tasks":[{"task_id":"CTX-01"}]}\n',
                    encoding="utf-8",
                )
                outputs = [
                    output_root / "research.md",
                    output_root / "facts.json",
                    output_root / "sources.json",
                ]
                (dispatch_root / "research-01.dispatch.json").write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.ppt-context-dispatch.v1",
                            "dispatch_id": "research-01",
                            "work_mode": "delegated",
                            "work_instruction": "Research only CTX-01",
                            "research_budget": {},
                            "tasks": [
                                {
                                    "task_id": "CTX-01",
                                    "required_outputs": {
                                        "research": str(outputs[0]),
                                        "facts": str(outputs[1]),
                                        "sources": str(outputs[2]),
                                    },
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                for output in outputs:
                    output.write_text(f"{output.name} v1\n", encoding="utf-8")
                WORKFLOW.sync_research_wave_state(project, route_path)
                return project, route_path, outputs[1]

            unauthorized, unauthorized_route, unauthorized_output = prepare(
                "unauthorized"
            )
            unauthorized_output.write_text("facts v2\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "outputs are missing or stale"):
                WORKFLOW.sync_research_wave_state(
                    unauthorized,
                    unauthorized_route,
                )

            authorized, authorized_route, authorized_output = prepare("authorized")
            action = {
                "kind": "compile-context-receipts",
                "read_paths": [str(authorized_output)],
                "input_paths": [],
                "output_paths": [],
                "boundary": "deterministic-command",
            }
            repaired = WORKFLOW.context_stage().repair_failed_input(
                authorized,
                "compile-context-receipts",
                action,
                "f" * 64,
                "Context member fact F003 has invalid source references for CTX-01",
                WORKFLOW.ENGINE_ENTRY,
            )
            assert repaired is not None
            authorized_output.write_text("facts v2\n", encoding="utf-8")
            state = WORKFLOW.sync_research_wave_state(
                authorized,
                authorized_route,
            )
            item = state["dispatches"]["research-01"]
            self.assertEqual(
                WORKFLOW.sha256(authorized_output),
                item["output_sha256"][str(authorized_output)],
            )
            self.assertTrue(item["receipt_recompile_required"])
            next_action = WORKFLOW.CONTEXT_STAGE_RUNTIME.research_wave_action(
                authorized,
                authorized_route,
            )
            assert next_action is not None
            self.assertEqual("compile-context-receipts", next_action["kind"])

    def test_context_receipt_repair_authorizes_only_rejected_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            wave_path = WORKFLOW.research_wave_state_path(project)
            wave_path.parent.mkdir(parents=True)
            WORKFLOW.write_json(
                wave_path,
                {
                    "schema": WORKFLOW.RESEARCH_WAVE_SCHEMA,
                    "dispatches": {
                        "research-01": {
                            "status": "delivered",
                            "task_ids": ["CTX-01"],
                            "expected_outputs": ["/tmp/CTX-01/facts.json"],
                        },
                        "research-02": {
                            "status": "delivered",
                            "task_ids": ["CTX-02"],
                            "expected_outputs": ["/tmp/CTX-02/facts.json"],
                        },
                    },
                },
            )

            repaired = WORKFLOW.context_stage().repair_failed_input(
                project,
                "compile-context-receipts",
                {
                    "kind": "compile-context-receipts",
                    "read_paths": [],
                    "input_paths": [],
                    "output_paths": [],
                },
                "f" * 64,
                "Context member fact F003 has invalid source references for CTX-01",
                WORKFLOW.ENGINE_ENTRY,
            )
            assert repaired is not None

            state = WORKFLOW.read_object(wave_path)
            assert state is not None
            dispatches = state["dispatches"]
            self.assertTrue(dispatches["research-01"]["receipt_recompile_required"])
            self.assertNotIn(
                "receipt_recompile_required",
                dispatches["research-02"],
            )
            self.assertEqual(
                ["/tmp/CTX-01/facts.json"],
                repaired["input_paths"],
            )

    def test_authoring_and_closeout_mechanical_actions_share_recovery(self) -> None:
        cases = (
            ("author-main-page", "authoring", True),
            ("run-closeout", "closeout", True),
        )
        for kind, stage, is_main in cases:
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=2)
                action = {
                    "kind": kind,
                    "argv": ["python", f"{kind}.py"],
                    "read_paths": [],
                    "input_paths": [],
                    "output_paths": [],
                    "boundary": "deterministic-command",
                }
                failed = {"stage": stage, "action": action}
                if is_main:
                    failed["main_action"] = {"kind": kind}
                with (
                    mock.patch.object(
                        WORKFLOW, "advance", side_effect=[failed, failed]
                    ),
                    mock.patch.object(
                        WORKFLOW.PROCESS,
                        "run",
                        return_value=mock.Mock(returncode=1, stdout="mechanical failure"),
                    ),
                ):
                    result = WORKFLOW.drive(project)

                self.assertEqual(
                    "recover-deterministic-command", result["action"]["kind"]
                )
                receipt = WORKFLOW.read_object(
                    WORKFLOW.deterministic_failure_path(project)
                )
                self.assertEqual(kind, receipt["action_kind"])
                self.assertEqual("recovery-ready", receipt["status"])


    def test_terminal_mechanical_blocker_exposes_existing_unverified_draft(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            draft = project / "svg_output/P01.svg"
            draft.parent.mkdir(parents=True)
            draft.write_text("<svg>draft</svg>\n", encoding="utf-8")
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "terminal",
                    "stage": "authoring",
                    "action_kind": "submit-authored-page",
                    "failure_fingerprint": "d" * 64,
                    "output_paths": [str(draft)],
                    "last_output": "canonical render remained incomplete",
                },
            )

            result = WORKFLOW.pending_deterministic_failure_action(project)

            self.assertEqual([str(draft)], result["action"]["draft_paths"])
            self.assertEqual("unverified-draft", result["action"]["delivery_status"])
            self.assertEqual("model-input", result["action"]["boundary"])



    def test_terminal_failure_blocks_candidate_page_and_closeout_mutations_until_cleared(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / candidate["output_path"]
            output.write_text("<svg/>\n", encoding="utf-8")
            failure_path = WORKFLOW.deterministic_failure_path(project)
            terminal = {
                "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                "status": "terminal",
                "stage": "authoring",
                "action_kind": "candidate-ready",
                "failure_fingerprint": "e" * 64,
                "output_paths": [str(output)],
                "last_output": "candidate check is stale",
            }
            WORKFLOW.write_json(failure_path, terminal)

            operations = (
                lambda: WORKFLOW.mark_candidate_ready(project, identifier),
                lambda: WORKFLOW.AUTHORING.begin(project, "P01"),
                lambda: WORKFLOW.AUTHORING.submit(project, "P01"),
                lambda: WORKFLOW.AUTHORING.review_decision(
                    project, "P01", decision="pass"
                ),
                lambda: WORKFLOW.closeout_main_action(project),
            )
            for operation in operations:
                with self.assertRaisesRegex(
                    RuntimeError,
                    "deterministic failure status terminal",
                ):
                    operation()
            with mock.patch.object(
                sys,
                "argv",
                ["refinement-closeout", str(project), "--plan"],
            ):
                self.assertEqual(0, WORKFLOW.REFINEMENT_CLOSEOUT.main())
            self.assertEqual(
                1,
                PAGE_CONTEXT.main(
                    ["page-geometry-context", str(project), "P01", "--record-usage"]
                ),
            )

            terminal["status"] = "recovered"
            WORKFLOW.write_json(failure_path, terminal)
            with self.assertRaisesRegex(
                RuntimeError,
                "recovered state has no controller proof",
            ):
                WORKFLOW.AUTHORING.begin(project, "P01")

            recovery_input = project / "analysis/workflow-control/recovery-input.json"
            WORKFLOW.write_json(recovery_input, {"status": "stable"})
            recovery_action = {
                "kind": "candidate-ready",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "candidate-ready",
                    "fixture-candidate",
                ],
                "read_paths": [str(recovery_input)],
                "input_paths": [],
            }
            terminal.update(
                {
                    "status": "recovery-ready",
                    "argv": recovery_action["argv"],
                    "read_paths": recovery_action["read_paths"],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(
                        recovery_action
                    ),
                    "recovery_attempts": 0,
                }
            )
            WORKFLOW.write_json(failure_path, terminal)
            with (
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=0, stdout="recovered"),
                ),
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"status": "ready", "action": {}},
                ),
            ):
                WORKFLOW.recover_deterministic_command(
                    project,
                    str(terminal["failure_fingerprint"]),
                )

            recovered = WORKFLOW.read_object(failure_path)
            assert recovered is not None
            self.assertEqual("terminal", recovered["status"])
            self.assertIn("action contract changed", recovered["last_output"])
            with self.assertRaisesRegex(
                RuntimeError,
                "deterministic failure status terminal",
            ):
                WORKFLOW.AUTHORING.begin(project, "P01")

    def test_user_authorized_resume_preserves_verified_pages_and_ready_candidates(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            state_path = WORKFLOW.state_path(project)
            state = WORKFLOW.read_object(state_path)
            assert state is not None
            pages = state["pages"]
            candidates = state["candidates"]
            assert isinstance(pages, dict) and isinstance(candidates, dict)

            def evidence(page: str, stage: str) -> Path:
                if stage == "render":
                    path = project / "analysis" / "renders" / f"{page}.png"
                elif stage == "complete":
                    return self.write_trusted_page_receipt(project, page)
                else:
                    path = project / "analysis" / "resume-evidence" / f"{page}-{stage}.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"{page}-{stage}\n", encoding="utf-8")
                return path

            WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                "P01",
                [
                    (stage, evidence("P01", stage))
                    for stage in WORKFLOW.AUTHORING.EXECUTION_JOURNAL.ORDER
                ],
            )
            WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                "P02",
                [
                    (stage, evidence("P02", stage))
                    for stage in WORKFLOW.AUTHORING.EXECUTION_JOURNAL.ORDER[:4]
                ],
            )
            pages["P01"]["status"] = "completed"
            pages["P02"]["status"] = "review-ready"
            ready_candidate = next(
                item
                for item in initial["dispatches"]
                if item["page"] == "P03"
            )
            candidate = candidates[str(ready_candidate["candidate_id"])]
            candidate["status"] = "ready"
            output = project / str(candidate["output_path"])
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text("<svg/>\n", encoding="utf-8")
            WORKFLOW.write_json(state_path, state)
            pages_before = json.dumps(pages, sort_keys=True)
            candidates_before = json.dumps(candidates, sort_keys=True)

            failure = {
                "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                "status": "terminal",
                "stage": "authoring",
                "action_kind": "resume-submit",
                "failure_fingerprint": "a" * 64,
                "last_output": "expected P02 review, received P03 context",
            }
            failure_path = WORKFLOW.deterministic_failure_path(project)
            WORKFLOW.write_json(failure_path, failure)
            result = WORKFLOW.authorize_deterministic_resume(
                project,
                "user explicitly requested same-project continuation",
            )

            self.assertEqual("resume-authorized", result["status"])
            self.assertEqual("workflow-drive", result["next_action"])
            resumed_state = WORKFLOW.read_object(state_path)
            assert resumed_state is not None
            self.assertEqual(pages_before, json.dumps(resumed_state["pages"], sort_keys=True))
            self.assertEqual(
                candidates_before,
                json.dumps(resumed_state["candidates"], sort_keys=True),
            )
            self.assertNotIn("recovery_review_barrier", resumed_state)
            superseded = WORKFLOW.read_object(failure_path)
            assert superseded is not None
            self.assertEqual("superseded", superseded["status"])
            archive = project / str(superseded["superseded_archive"])
            self.assertTrue(archive.is_file())
            self.assertEqual(
                superseded["superseded_archive_sha256"],
                WORKFLOW.sha256(archive),
            )
            WORKFLOW.FAILURE_RECEIPT.require_mutation_allowed(
                project,
                "continue verified authoring",
            )
            first_content_page = (
                f"P{WORKFLOW.AUTHORING.first_content_page_number(project):02d}"
            )
            first_content_svg = project / "svg_output" / f"{first_content_page}.svg"
            first_content_svg.parent.mkdir(parents=True, exist_ok=True)
            first_content_svg.write_text("<svg/>\n", encoding="utf-8")
            self.write_trusted_page_receipt(project, first_content_page)
            WORKFLOW.write_json(
                project / "analysis" / "content_density_first_content_report.json",
                {
                    "schema": "catalyst.content-density-report.v1",
                    "status": "passed",
                    "page": first_content_page,
                    "svg_sha256": WORKFLOW.sha256(first_content_svg),
                },
            )
            continued = WORKFLOW.advance(project)
            self.assertNotEqual("failed", continued["status"])
            self.assertNotEqual("terminal", continued["action"]["boundary"])
            self.assertEqual("complete-authoring-candidates", continued["action"]["kind"])
            self.assertEqual("P02", continued["action"]["concurrent_main_action"]["page"])
            for item in continued["dispatches"]:
                WORKFLOW.mark_candidate_work_started(
                    project,
                    str(item["candidate_id"]),
                )
            resumed_main = WORKFLOW.advance(project)
            self.assertEqual([], resumed_main["dispatches"])
            self.assertEqual("review-authored-page", resumed_main["action"]["kind"])
            self.assertEqual("P02", resumed_main["action"]["page"])

    def test_drive_never_returns_a_deterministic_command_to_model_execution(self) -> None:
        invalid = {
            "action": {
                "kind": "unknown-project-command",
                "argv": ["python", "unknown.py"],
                "input_paths": [],
                "boundary": "deterministic-command",
            },
        }
        with (
            mock.patch.object(WORKFLOW, "advance", return_value=invalid),
            mock.patch.object(WORKFLOW.PROCESS, "run") as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project"))

        run.assert_not_called()
        self.assertEqual("failed", result["status"])
        self.assertEqual("terminal", result["action"]["boundary"])
        self.assertEqual(
            "invalid-action-contract",
            result["deterministic_drive"]["status"],
        )
        self.assertEqual(
            "deterministic action kind is not registered for workflow drive: "
            "unknown-project-command",
            result["action"]["reason"],
        )
        self.assertNotIn("project command allowlist", result["action"]["reason"])

    def test_nonzero_command_cannot_return_the_same_deterministic_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            failed_action = {
                "stage": "context",
                "action": {
                    "kind": "compile-context-plan",
                    "argv": ["python", "compile-context-plan.py"],
                    "read_paths": [],
                    "input_paths": [],
                    "output_paths": ["context_route_plan.json"],
                    "boundary": "deterministic-command",
                },
            }
            process = mock.Mock(returncode=1, stdout="semantic input rejected")
            with (
                mock.patch.object(
                    WORKFLOW,
                    "advance",
                    side_effect=[failed_action, failed_action],
                ),
                mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process),
            ):
                result = WORKFLOW.drive(project)

        self.assertNotEqual("deterministic-command", result["action"]["boundary"])
        self.assertIn(
            result["action"]["boundary"],
            {"model-input", "terminal"},
        )
        self.assertIn("failure_fingerprint", result["action"])

    def test_mechanical_failure_exposes_one_fingerprint_bound_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            artifact = project / "analysis/input.json"
            artifact.parent.mkdir(parents=True)
            artifact.write_text('{"stable":true}\n', encoding="utf-8")
            (project / "presentation_spec.json").write_text(
                '{"workflow_route":"direct-create","length":{"slides":2}}\n',
                encoding="utf-8",
            )
            failed = {
                "stage": "closeout",
                "main_action": {"kind": "run-closeout"},
                "action": {
                    "kind": "run-closeout",
                    "argv": ["python", "closeout.py"],
                    "read_paths": [str(artifact)],
                    "input_paths": [],
                    "output_paths": [str(project / "final.pptx")],
                    "boundary": "deterministic-command",
                },
            }
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=1, stdout="office failed"),
                ),
            ):
                result = WORKFLOW.drive(project)

            self.assertEqual("recover-deterministic-command", result["action"]["kind"])
            self.assertEqual("deterministic-command", result["action"]["boundary"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovery-ready", receipt["status"])
            self.assertEqual(0, receipt["recovery_attempts"])

    def test_authoring_failure_fingerprint_includes_page_prerequisite_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            pages = state["pages"]
            assert isinstance(pages, dict)
            pages["P01"]["status"] = "render-pending"
            journal = project / "analysis" / "execution_journal.json"
            WORKFLOW.write_json(
                journal,
                {
                    "schema": "catalyst.serial-execution-journal.v2",
                    "recording_mode": "live",
                    "events": [],
                },
            )

            action = WORKFLOW.sequential_main_action(project, state)
            assert action is not None
            self.assertIn(str(journal), action["read_paths"])
            before = WORKFLOW.deterministic_input_fingerprint(action)
            WORKFLOW.write_json(
                journal,
                {
                    "schema": "catalyst.serial-execution-journal.v2",
                    "recording_mode": "live",
                    "events": [
                        {
                            "page": "P01",
                            "stage": "review",
                            "artifact": "analysis/page-authoring/P01.review.json",
                        }
                    ],
                },
            )
            after = WORKFLOW.deterministic_input_fingerprint(action)

            self.assertNotEqual(before, after)

    def test_mechanical_recovery_fails_terminally_after_one_attempt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            artifact = project / "input.json"
            artifact.write_text("stable\n", encoding="utf-8")
            action = {
                "kind": "run-closeout",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "refinement-closeout",
                    str(project),
                ],
                "read_paths": [str(artifact)],
                "input_paths": [],
            }
            input_fingerprint = WORKFLOW.deterministic_input_fingerprint(action)
            failure_fingerprint = "f" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "closeout",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": action["read_paths"],
                    "input_paths": [],
                    "input_fingerprint": input_fingerprint,
                    "failure_fingerprint": failure_fingerprint,
                    "recovery_attempts": 0,
                },
            )
            with mock.patch.object(
                WORKFLOW.PROCESS,
                "run",
                return_value=mock.Mock(returncode=1, stdout="office failed again"),
            ) as run:
                result = WORKFLOW.recover_deterministic_command(
                    project, failure_fingerprint
                )

            run.assert_called_once()
            self.assertEqual("model-input", result["action"]["boundary"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("terminal", receipt["status"])
            self.assertEqual(1, receipt["recovery_attempts"])

    def test_stopped_attempt_can_resume_across_stage_owners(self) -> None:
        for stage, kind, args in (
            ("intake", "compile-create-contract", ["project", "compile-create-contract"]),
            ("context", "compile-context-plan", ["project", "compile-context-plan"]),
            ("planning", "compile-planning-contract", ["project", "compile-planning-contract"]),
            ("closeout", "run-closeout", ["refinement-closeout"]),
        ):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as raw:
                project = Path(raw).resolve()
                evidence = project / "preserved.json"
                evidence.write_text("verified work")
                receipt_path = WORKFLOW.deterministic_failure_path(project)
                failure = {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "terminal", "stage": stage, "action_kind": kind,
                    "argv": ["/old/python", "/old/materialization/catalyst_ppt_engine.py", *args, str(project)],
                    "failure_fingerprint": "f" * 64,
                }
                WORKFLOW.write_json(receipt_path, failure)
                result = WORKFLOW.authorize_deterministic_resume(project, "tool corrected; user requested continuation")
                self.assertEqual("workflow-drive", result["next_action"])
                self.assertEqual("verified work", evidence.read_text())
                restored = WORKFLOW.FAILURE_RECEIPT.read_receipt(project)
                self.assertEqual("superseded", restored["status"])
                self.assertEqual(failure, WORKFLOW.read_object(project / restored["superseded_archive"]))
                WORKFLOW.FAILURE_RECEIPT.require_mutation_allowed(project, "continue")
                # A new authorized attempt gets its own bounded retry, not a permanent fingerprint ban.
                action = {"argv": failure["argv"], "kind": kind}
                step = {"argv": failure["argv"], "returncode": 1, "output_tail": "tool failure"}
                first = WORKFLOW.deterministic_recovery().record_failure(
                    receipt_path=receipt_path, stage=stage, kind=kind,
                    action=action, step=step, idempotent=True,
                )
                first["status"] = "superseded"
                WORKFLOW.write_json(receipt_path, first)
                second = WORKFLOW.deterministic_recovery().record_failure(
                    receipt_path=receipt_path, stage=stage, kind=kind,
                    action=action, step=step, idempotent=True,
                )
                self.assertEqual("recovery-ready", second["status"])

    def test_interrupted_recovery_never_infers_descendants_stopped_from_pids(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            path = WORKFLOW.deterministic_failure_path(project)
            receipt = {
                "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                "status": "recovery-running", "stage": "closeout",
                "action_kind": "run-closeout", "failure_fingerprint": "f" * 64,
                "argv": [sys.executable, str(WORKFLOW.ENGINE_ENTRY), "refinement-closeout", str(project)],
                "recovery_owner_pid": 12345, "recovery_child_pid": 12346,
            }
            WORKFLOW.write_json(path, receipt)
            with mock.patch("os.kill", side_effect=AssertionError("PID existence is not execution ownership")):
                pending = WORKFLOW.pending_deterministic_failure_action(project)
            self.assertEqual("inspect-interrupted-recovery", pending["next_action"])
            self.assertEqual("model-input", pending["action"]["boundary"])
            self.assertEqual(receipt, WORKFLOW.read_object(path))
            with self.assertRaisesRegex(RuntimeError, "live recovery"):
                WORKFLOW.authorize_deterministic_resume(project, "continue")
            result = WORKFLOW.authorize_deterministic_resume(
                project, "Original execution and descendants stopped; corrected tool; continue",
                execution_stopped=True,
            )
            self.assertEqual("resume-authorized", result["status"])

    def test_candidate_validator_can_resume_after_retry_exhaustion(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(WORKFLOW.AUTHORING, "check_candidate_source", side_effect=RuntimeError("validator unavailable")):
                WORKFLOW.mark_candidate_ready(project, identifier)
            path = WORKFLOW.deterministic_failure_path(project)
            receipt = WORKFLOW.read_object(path)
            with mock.patch.object(WORKFLOW.PROCESS, "run", return_value=mock.Mock(returncode=1, stdout="validator still unavailable")):
                WORKFLOW.recover_deterministic_command(project, receipt["failure_fingerprint"])
            self.assertEqual("terminal", WORKFLOW.read_object(path)["status"])
            resumed = WORKFLOW.authorize_deterministic_resume(project, "validator corrected; continue original project")
            self.assertEqual("candidate-ready", resumed["next_action"])
            self.assertEqual(identifier, resumed["argv"][-1])
            with mock.patch.object(WORKFLOW.AUTHORING, "check_candidate_source", return_value=candidate_check_result(project, output, identifier)):
                WORKFLOW.mark_candidate_ready(project, identifier)
            self.assertEqual("ready", WORKFLOW.load_state(project, create=False)["candidates"][identifier]["status"])

    def test_mechanical_recovery_rejects_changed_inputs_without_execution(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            artifact = project / "input.json"
            artifact.write_text("before\n", encoding="utf-8")
            action = {
                "kind": "run-closeout",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "refinement-closeout",
                    str(project),
                ],
                "read_paths": [str(artifact)],
                "input_paths": [],
            }
            failure_fingerprint = "a" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "closeout",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": action["read_paths"],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(action),
                    "failure_fingerprint": failure_fingerprint,
                    "recovery_attempts": 0,
                },
            )
            artifact.write_text("after\n", encoding="utf-8")
            with mock.patch.object(WORKFLOW.PROCESS, "run") as run:
                result = WORKFLOW.recover_deterministic_command(
                    project, failure_fingerprint
                )

            run.assert_not_called()
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertIn("fingerprint changed", result["action"]["reason"])

    def test_mechanical_recovery_rejects_action_argv_substitution(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            action = {
                "kind": "run-closeout",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "project",
                    "compile-context-plan",
                    str(project),
                ],
                "read_paths": [],
                "input_paths": [],
            }
            failure_fingerprint = "d" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "closeout",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": [],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(
                        action
                    ),
                    "failure_fingerprint": failure_fingerprint,
                    "recovery_attempts": 0,
                },
            )

            with mock.patch.object(WORKFLOW.PROCESS, "run") as run:
                result = WORKFLOW.recover_deterministic_command(
                    project,
                    failure_fingerprint,
                )
            run.assert_not_called()
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertIn("action contract changed", result["action"]["reason"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("terminal", receipt["status"])
            self.assertEqual(
                "repair-deterministic-command",
                WORKFLOW.pending_deterministic_failure_action(project)["action"]["kind"],
            )

    def test_template_stage_failure_recovers_through_its_intake_owner(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "presentation_spec.json",
                {
                    "workflow_route": "full-create",
                    "length": {"mode": "fixed", "slides": 12},
                },
            )
            action = {
                "kind": "prepare-template-profile-input",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "template-profile",
                    str(project),
                    "prepare",
                ],
                "read_paths": [],
                "input_paths": [],
                "output_paths": [
                    str(project / "analysis/template_profile_input.json")
                ],
                "boundary": "deterministic-command",
            }
            failed = {
                "stage": "template",
                "main_action": action,
                "action": action,
            }
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=1, stdout="template prepare failed"),
                ),
            ):
                failure = WORKFLOW.drive(project)

            self.assertEqual("recover-deterministic-command", failure["action"]["kind"])
            failed_receipt = WORKFLOW.read_object(
                WORKFLOW.deterministic_failure_path(project)
            )
            assert failed_receipt is not None
            fingerprint = failed_receipt["failure_fingerprint"]
            del WORKFLOW.INTAKE_STAGE_RUNTIME._task_template_input
            with (
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=0, stdout="template prepared"),
                ) as run,
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ) as resume,
            ):
                recovered = WORKFLOW.recover_deterministic_command(
                    project,
                    fingerprint,
                )

            run.assert_called_once()
            resume.assert_called_once_with(project)
            self.assertEqual("ready", recovered["status"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovered", receipt["status"])
            self.assertEqual("template", receipt["stage"])

    def test_unknown_recovery_stage_terminalizes_without_execution(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            action = {
                "kind": "prepare-template-profile-input",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "template-profile",
                    str(project),
                    "prepare",
                ],
                "read_paths": [],
                "input_paths": [],
            }
            fingerprint = "e" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "unknown",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": [],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(action),
                    "failure_fingerprint": fingerprint,
                    "recovery_attempts": 0,
                },
            )

            with mock.patch.object(WORKFLOW.PROCESS, "run") as run:
                result = WORKFLOW.recover_deterministic_command(project, fingerprint)

            run.assert_not_called()
            self.assertEqual("model-input", result["action"]["boundary"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("terminal", receipt["status"])
            self.assertIn("action contract changed", receipt["last_output"])

    def test_schema_less_context_report_cannot_downgrade_a_current_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            WORKFLOW.write_json(
                project / "analysis/context_contract.json",
                {"schema": "catalyst.ppt-context-contract.v1"},
            )

            self.assertFalse(
                WORKFLOW.CONTEXT_PACKAGE_GATE.report_is_current(
                    project,
                    {"status": "passed"},
                )
            )

    def test_schema_less_context_report_cannot_downgrade_versioned_spec_without_contracts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            spec = WORKFLOW.read_object(project / "presentation_spec.json") or {}
            spec["schema_version"] = 1
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            for path in (
                project / "analysis/context_contract.json",
                project / "analysis/context_package_contract.json",
                project / "analysis/create_contract.json",
            ):
                path.unlink(missing_ok=True)

            self.assertFalse(
                WORKFLOW.CONTEXT_PACKAGE_GATE.report_is_current(
                    project,
                    {"status": "passed"},
                )
            )

    def test_successful_mechanical_recovery_signs_receipt_then_continues_drive(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            artifact = project / "input.json"
            artifact.write_text("stable\n", encoding="utf-8")
            action = {
                "kind": "run-closeout",
                "argv": [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "refinement-closeout",
                    str(project),
                ],
                "read_paths": [str(artifact)],
                "input_paths": [],
            }
            failure_fingerprint = "b" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "closeout",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": action["read_paths"],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(action),
                    "failure_fingerprint": failure_fingerprint,
                    "recovery_attempts": 0,
                },
            )
            expected = {"status": "waiting", "action": {"boundary": "model-input"}}
            with (
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=0, stdout="recovered"),
                ),
                mock.patch.object(WORKFLOW, "drive", return_value=expected) as drive,
            ):
                result = WORKFLOW.recover_deterministic_command(
                    project, failure_fingerprint
                )

            self.assertEqual(expected, result)
            drive.assert_called_once_with(project)
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovered", receipt["status"])
            self.assertEqual(1, receipt["recovery_attempts"])

    def test_recovery_child_is_authorized_to_repeat_the_guarded_mutation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            state["pages"]["P01"]["status"] = "render-pending"
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True, exist_ok=True)
            svg.write_text("<svg/>\n", encoding="utf-8")
            action = WORKFLOW.sequential_main_action(project, state)
            assert isinstance(action, dict)
            self.assertEqual("resume-submit", action["kind"])
            failure_fingerprint = "c" * 64
            WORKFLOW.write_json(
                WORKFLOW.deterministic_failure_path(project),
                {
                    "schema": WORKFLOW.DETERMINISTIC_FAILURE_SCHEMA,
                    "status": "recovery-ready",
                    "stage": "authoring",
                    "action_kind": action["kind"],
                    "argv": action["argv"],
                    "read_paths": action["read_paths"],
                    "input_paths": [],
                    "input_fingerprint": WORKFLOW.deterministic_input_fingerprint(action),
                    "failure_fingerprint": failure_fingerprint,
                    "recovery_attempts": 0,
                },
            )

            def guarded_child(_argv: list[str], **kwargs: object) -> mock.Mock:
                child_env = kwargs.get("env")
                with mock.patch.dict(
                    os.environ,
                    child_env if isinstance(child_env, dict) else {},
                    clear=True,
                ):
                    try:
                        WORKFLOW.AUTHORING.require_no_terminal_deterministic_failure(
                            project, "submit P01"
                        )
                    except RuntimeError as exc:
                        return mock.Mock(returncode=1, stdout=str(exc))
                return mock.Mock(returncode=0, stdout="recovered")

            expected = {"status": "waiting", "action": {"boundary": "model-input"}}
            with (
                mock.patch.object(WORKFLOW.PROCESS, "run", side_effect=guarded_child),
                mock.patch.object(WORKFLOW, "drive", return_value=expected),
            ):
                result = WORKFLOW.recover_deterministic_command(
                    project, failure_fingerprint
                )

            self.assertEqual(expected, result)
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovered", receipt["status"])
            self.assertEqual(0, receipt["recovery_returncode"])

    def test_active_page_exposes_model_write_then_deterministic_submit(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=1)
            WORKFLOW.AUTHORING.begin(project, "P01")

            with mock.patch.object(WORKFLOW, "sync_create_timing"):
                author = WORKFLOW.advance(project)["action"]

            svg = project / "svg_output/P01.svg"
            self.assertEqual("author-page-content", author["kind"])
            self.assertEqual([str(svg)], author["input_paths"])
            self.assertEqual([], author["argv"])
            self.assertEqual("model-input", author["boundary"])
            self.assertEqual(2, len(author["read_paths"]))
            page_view = Path(author["read_paths"][0])
            self.assertTrue(page_view.name.endswith("candidate-authoring-view.json"))
            view = json.loads(page_view.read_text(encoding="utf-8"))
            self.assertEqual("P01", view["page"])
            self.assertEqual(
                WORKFLOW.AUTHORING_STAGE_RUNTIME.CANDIDATE_AUTHORING_VIEW_SCHEMA,
                view["schema"],
            )
            self.assertNotIn(str(project / "deck_plan.json"), author["read_paths"])
            self.assertNotIn(str(project / "design_spec.md"), author["read_paths"])
            self.assertNotIn(str(project / "spec_lock.md"), author["read_paths"])

            svg.parent.mkdir(parents=True, exist_ok=True)
            svg.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(WORKFLOW, "sync_create_timing"):
                submit = WORKFLOW.advance(project)["action"]

            self.assertEqual("submit-authored-page", submit["kind"])
            self.assertEqual([], submit["input_paths"])
            self.assertEqual("submit", submit["argv"][-1])
            self.assertEqual("deterministic-command", submit["boundary"])

    def test_unreachable_serial_fallback_does_not_expose_model_edit(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            state = WORKFLOW.initialize_state(project)
            state["pages"]["P01"]["status"] = "completed"
            state["pages"]["P02"].update(
                {"status": "candidate-work", "candidate_id": "cand-fallback"}
            )
            state["candidates"]["cand-fallback"] = {
                "candidate_id": "cand-fallback",
                "page": "P02",
                "status": "fallback-ready",
                "output_path": "analysis/page-candidates/P02/cand-fallback/P02.svg",
                "last_error": "native delegation unavailable",
            }

            action = WORKFLOW.sequential_main_action(project, state)

            self.assertIsNone(action)









    def test_drive_stops_at_quality_blocker_without_exporting_a_draft(self) -> None:
        project = Path("/tmp/quality-blocked-project")
        blocked = {
            "stage": "authoring",
            "action": {
                "kind": "stop-page-hard-blocker",
                "argv": [],
                "input_paths": [],
                "output_paths": [],
                "boundary": "terminal",
            },
        }
        with (
            mock.patch.object(WORKFLOW, "advance", return_value=blocked),
            mock.patch.object(
                WORKFLOW.PROCESS,
                "run",
                return_value=mock.Mock(returncode=0, stdout="must not run"),
            ) as run,
        ):
            result = WORKFLOW.drive(project)

        run.assert_not_called()
        self.assertEqual("terminal", result["action"]["boundary"])
        self.assertEqual([], result["deterministic_drive"]["executed"])

    def test_drive_executes_context_receipt_compilation_before_model_synthesis(self) -> None:
        safe = {
            "stage": "context",
            "action": {
                "kind": "compile-context-receipts",
                "argv": ["python", "compile-context-receipts.py"],
                "input_paths": [],
                "boundary": "deterministic-command",
            },
        }
        boundary = {
            "stage": "context",
            "action": {
                "kind": "synthesize-context-package",
                "argv": [],
                "input_paths": ["context_package_contract.json"],
                "boundary": "model-input",
            },
        }
        process = mock.Mock(returncode=0, stdout="receipts compiled")
        with (
            mock.patch.object(WORKFLOW, "advance", side_effect=[safe, boundary]),
            mock.patch.object(WORKFLOW.PROCESS, "run", return_value=process) as run,
        ):
            result = WORKFLOW.drive(Path("/tmp/project"))

        run.assert_called_once()
        self.assertEqual("agent-boundary", result["deterministic_drive"]["status"])
        self.assertEqual(
            ["compile-context-receipts"],
            [item["kind"] for item in result["deterministic_drive"]["executed"]],
        )

    def test_export_format_redundancy_is_not_unconditionally_hard(self) -> None:
        contract = (
            WORKFLOW.SKILL_ROOT / "references/evidence-status-contract.md"
        ).read_text(encoding="utf-8")
        self.assertIn("用户不可见或不影响交付", contract)
        self.assertIn("等价格式属性", contract)
        self.assertIn("Advisory", contract)
        self.assertIn("禁止触发页面 reopen", contract)

    def test_workflow_returns_stage_minimal_resource_policy(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()

            context = WORKFLOW.advance(project)

            self.assertEqual("context", context["stage"])
            policy = context["resource_policy"]
            self.assertEqual("direct-create", policy["route"])
            self.assertEqual("context", policy["stage"])
            self.assertNotIn("project_inputs", policy)
            self.assertEqual(2, len(policy["read_exactly"]))
            self.assertTrue(
                all("context-" in path or "evidence-status" in path for path in policy["read_exactly"])
            )
            self.assertNotIn(
                str(WORKFLOW.SKILL_ROOT / "references/strategist-contract.md"),
                policy["read_exactly"],
            )
            self.assertNotIn(
                str(WORKFLOW.SKILL_ROOT / "references/presentation-engine/executor-base.md"),
                policy["read_exactly"],
            )
            self.assertNotIn("engine_argv_prefix", context)

    def test_workflow_publishes_action_owned_fields_only_inside_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()

            result = WORKFLOW.advance(project)

            self.assertTrue(
                {
                    "argv",
                    "boundary",
                    "completion_command",
                    "completion_file",
                    "completion_schema",
                    "input_paths",
                    "output_paths",
                    "read_paths",
                }.issubset(result["action"])
            )
            self.assertTrue(WORKFLOW.ACTION_OWNED_RESPONSE_FIELDS.isdisjoint(result))
            self.assertEqual("context", result["stage"])
            self.assertEqual("ready", result["status"])

    def test_every_stage_policy_covers_both_create_routes(self) -> None:
        self.assertEqual(
            {"direct-create", "full-create"},
            {
                route
                for policy in WORKFLOW.STAGE_POLICIES.values()
                for route in policy["resources"]
            },
        )
        for stage, policy in WORKFLOW.STAGE_POLICIES.items():
            with self.subTest(stage=stage):
                self.assertEqual(
                    {"direct-create", "full-create"},
                    set(policy["resources"]),
                )

    def test_direct_planning_policy_excludes_full_storyboard_and_executor_resources(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()

            result = WORKFLOW.advance(project)

            self.assertEqual("planning", result["stage"])
            self.assertEqual("complete-planning", result["next_action"])
            self.assertEqual(
                [result["action"]["completion_file"]],
                result["action"]["input_paths"],
            )
            self.assertEqual([], result["action"]["argv"])
            self.assertEqual(
                "complete-planning",
                result["action"]["completion_command"][-5],
            )
            self.assertEqual(
                [
                    "--action-fingerprint",
                    result["action"]["semantic_action_fingerprint"],
                    "--completion-file",
                    result["action"]["completion_file"],
                ],
                result["action"]["completion_command"][-4:],
            )
            self.assertIn(
                "completion_schema",
                result["action"]["instruction"],
            )
            self.assertEqual("model-input", result["action"]["boundary"])
            resources = result["resource_policy"]["read_exactly"]
            self.assertEqual([], resources)
            self.assertNotIn("project_inputs", result["resource_policy"])
            self.assertIn(
                str(project / "analysis/planning_execution_contract.json"),
                result["action"]["read_paths"],
            )

    def test_context_and_planning_actions_publish_fingerprint_bound_completion_files(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            context_project = self.prepare_project(root / "context", slides=2)
            (context_project / "analysis/context_package_report.json").unlink()
            context_action = WORKFLOW.advance(context_project)["action"]

            package_project = self.prepare_project(root / "package", slides=2)
            (package_project / "analysis/context_package_report.json").unlink()
            route_root = package_project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            package_action = WORKFLOW.advance(package_project)["action"]

            planning_project = self.prepare_project(root / "planning", slides=2)
            (planning_project / "analysis/scale_readiness_report.json").unlink()
            planning_action = WORKFLOW.advance(planning_project)["action"]

            for project, action, target in (
                (context_project, context_action, "complete-context-plan"),
                (package_project, package_action, "complete-context-package"),
                (planning_project, planning_action, "complete-planning"),
            ):
                with self.subTest(target=target):
                    command = action["completion_command"]
                    fingerprint = action["semantic_action_fingerprint"]
                    completion_file = Path(action["completion_file"])
                    self.assertEqual(target, action["kind"])
                    self.assertIn("--completion-file", command)
                    self.assertNotIn("--completion-json", command)
                    self.assertEqual(
                        str(completion_file),
                        command[command.index("--completion-file") + 1],
                    )
                    self.assertEqual([str(completion_file)], action["input_paths"])
                    self.assertEqual(project / "analysis", completion_file.parent)
                    self.assertTrue(
                        completion_file.parent.is_dir(),
                        "the host must be able to write the first completion file "
                        "without creating a workflow-private directory",
                    )
                    self.assertEqual(
                        f"semantic-completion.{target}.{fingerprint}.json",
                        completion_file.name,
                    )
                    self.assertFalse(completion_file.exists())

    def test_context_completion_file_round_trips_shell_sensitive_unicode(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            action = WORKFLOW.advance(project)["action"]
            completion_file = Path(action["completion_file"])
            audit_artifact = project / "analysis/keep-audit.json"
            audit_artifact.write_text('{"keep":true}\n', encoding="utf-8")
            completion = {
                "topics": [
                    {
                        "topic": "China's \"AI\"：模型\n竞争格局",
                        "criticality": "critical",
                        "gaps": [],
                    }
                ]
            }
            completion_file.write_text(
                json.dumps(completion, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

            stdout = io.StringIO()
            stderr = io.StringIO()
            with (
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
                redirect_stdout(stdout),
                redirect_stderr(stderr),
            ):
                returncode = WORKFLOW.main(
                    [
                        str(project),
                        "complete-context-plan",
                        "--action-fingerprint",
                        action["semantic_action_fingerprint"],
                        "--completion-file",
                        str(completion_file),
                    ]
                )

            self.assertEqual(0, returncode, stdout.getvalue())
            contract = json.loads(
                (project / "analysis/context_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(completion["topics"][0]["topic"], contract["topics"][0]["topic"])
            self.assertEqual(
                hashlib.sha256(
                    json.dumps(
                        completion,
                        ensure_ascii=False,
                        sort_keys=True,
                        separators=(",", ":"),
                    ).encode("utf-8")
                ).hexdigest(),
                contract["semantic_completion_sha256"],
            )
            self.assertTrue(completion_file.is_file())
            self.assertEqual(
                '{"keep":true}\n',
                audit_artifact.read_text(encoding="utf-8"),
            )

    def test_semantic_completion_file_rejects_wrong_path_symlink_and_fingerprint(self) -> None:
        cases = ("wrong-path", "symlink", "parent-symlink", "fingerprint")
        for case in cases:
            with self.subTest(case=case), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=2)
                (project / "analysis/context_package_report.json").unlink()
                action = WORKFLOW.advance(project)["action"]
                completion_file = Path(action["completion_file"])
                audit_artifact = project / "analysis/keep-audit.json"
                audit_artifact.write_text('{"keep":true}\n', encoding="utf-8")
                payload = {
                    "topics": [
                        {"topic": "竞争格局", "criticality": "critical", "gaps": []}
                    ]
                }
                submitted = completion_file
                fingerprint = action["semantic_action_fingerprint"]
                if case == "wrong-path":
                    submitted = project / "analysis/wrong.json"
                    submitted.write_text(json.dumps(payload), encoding="utf-8")
                elif case == "symlink":
                    outside = project.parent / "outside.json"
                    outside.write_text(json.dumps(payload), encoding="utf-8")
                    completion_file.symlink_to(outside)
                elif case == "parent-symlink":
                    outside = project.parent / "outside-analysis"
                    completion_file.parent.rename(outside)
                    completion_file.parent.symlink_to(
                        outside,
                        target_is_directory=True,
                    )
                    completion_file.write_text(json.dumps(payload), encoding="utf-8")
                else:
                    completion_file.write_text(json.dumps(payload), encoding="utf-8")
                    fingerprint = "f" * 64

                stdout = io.StringIO()
                stderr = io.StringIO()
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    returncode = WORKFLOW.main(
                        [
                            str(project),
                            "complete-context-plan",
                            "--action-fingerprint",
                            fingerprint,
                            "--completion-file",
                            str(submitted),
                        ]
                    )

                self.assertEqual(1, returncode)
                failure = json.loads(stdout.getvalue())
                if case == "fingerprint":
                    self.assertEqual("ready", failure["status"])
                    self.assertIn("action", failure)
                    self.assertNotEqual(
                        fingerprint,
                        failure["action"]["semantic_action_fingerprint"],
                    )
                else:
                    self.assertEqual("failed", failure["status"])
                    self.assertNotIn("action", failure)
                contract = WORKFLOW.read_object(project / "analysis/context_contract.json")
                self.assertFalse(
                    isinstance(contract, dict)
                    and "semantic_completion_sha256" in contract
                )
                self.assertTrue(submitted.exists())
                self.assertEqual(
                    '{"keep":true}\n',
                    audit_artifact.read_text(encoding="utf-8"),
                )

    def test_fingerprint_bound_inline_transport_succeeds_but_unbound_and_dual_sources_fail(self) -> None:
        completion = {
            "topics": [
                {"topic": "公司定位", "criticality": "critical", "gaps": []}
            ]
        }
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            inline_project = self.prepare_project(root / "inline", slides=2)
            (inline_project / "analysis/context_package_report.json").unlink()
            inline_action = WORKFLOW.advance(inline_project)["action"]
            with (
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
                redirect_stdout(io.StringIO()),
                redirect_stderr(io.StringIO()),
            ):
                inline_returncode = WORKFLOW.main(
                    [
                        str(inline_project),
                        "complete-context-plan",
                        "--action-fingerprint",
                        inline_action["semantic_action_fingerprint"],
                        "--completion-json",
                        json.dumps(completion, ensure_ascii=False),
                    ]
                )
            self.assertEqual(0, inline_returncode)

            unbound_project = self.prepare_project(root / "unbound", slides=2)
            (unbound_project / "analysis/context_package_report.json").unlink()
            unbound_stdout = io.StringIO()
            with (
                mock.patch.object(WORKFLOW, "drive") as unbound_drive,
                redirect_stdout(unbound_stdout),
                redirect_stderr(io.StringIO()),
            ):
                unbound_returncode = WORKFLOW.main(
                    [
                        str(unbound_project),
                        "complete-context-plan",
                        "--completion-json",
                        json.dumps(completion),
                    ]
                )
            self.assertEqual(1, unbound_returncode)
            self.assertIn(
                "action fingerprint is required",
                json.loads(unbound_stdout.getvalue())["submission_error"]["error"],
            )
            self.assertIn("action", json.loads(unbound_stdout.getvalue()))
            unbound_drive.assert_not_called()
            unbound_contract = WORKFLOW.read_object(
                unbound_project / "analysis/context_contract.json"
            )
            self.assertFalse(
                isinstance(unbound_contract, dict)
                and "semantic_completion_sha256" in unbound_contract
            )

            dual_project = self.prepare_project(root / "dual", slides=2)
            (dual_project / "analysis/context_package_report.json").unlink()
            dual_action = WORKFLOW.advance(dual_project)["action"]
            dual_file = Path(dual_action["completion_file"])
            dual_file.write_text(json.dumps(completion), encoding="utf-8")
            stdout = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
                dual_returncode = WORKFLOW.main(
                    [
                        str(dual_project),
                        "complete-context-plan",
                        "--action-fingerprint",
                        dual_action["semantic_action_fingerprint"],
                        "--completion-json",
                        json.dumps(completion),
                        "--completion-file",
                        str(dual_file),
                    ]
                )
            self.assertEqual(1, dual_returncode)
            self.assertIn(
                "exactly one",
                json.loads(stdout.getvalue())["submission_error"]["error"],
            )

    def test_planning_completion_schema_exposes_only_page_semantics(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)

            schema = WORKFLOW.PLANNING.planning_completion_schema(project)
            slides_schema = schema["properties"]["slides"]
            self.assertEqual(["P01", "P02"], slides_schema["required"])
            self.assertFalse(slides_schema["additionalProperties"])
            slide_schema = planning_slide_schema(schema, "P01")

            self.assertEqual(
                {"title", "key_message", "fact_ids", "visual_intent"},
                set(slide_schema["required"]),
            )
            self.assertEqual(
                {"title", "key_message", "fact_ids", "visual_intent"},
                set(slide_schema["properties"]),
            )
            self.assertFalse(slide_schema["additionalProperties"])
            self.assertNotIn("strategist", schema["properties"])
            self.assertNotIn("content_surface", slide_schema["properties"])

    def test_planning_completion_schema_matches_compact_semantic_requirements(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.write_usable_planning_facts(project, 2)
            schema = WORKFLOW.PLANNING.planning_completion_schema(project)
            Draft202012Validator.check_schema(schema)
            validator = Draft202012Validator(schema)
            payload = self.planning_slot_payload(slides=2)
            self.assertEqual([], list(validator.iter_errors(payload)))

            whitespace = copy.deepcopy(payload)
            whitespace["slides"]["P01"]["title"] = "   "
            self.assertTrue(list(validator.iter_errors(whitespace)))

            too_few_facts = copy.deepcopy(payload)
            too_few_facts["slides"]["P01"]["fact_ids"] = ["F001", "F002"]
            self.assertTrue(list(validator.iter_errors(too_few_facts)))

            duplicate_facts = copy.deepcopy(payload)
            duplicate_facts["slides"]["P01"]["fact_ids"] = ["F001", "F002", "F001"]
            self.assertTrue(list(validator.iter_errors(duplicate_facts)))

            compiler_owned = copy.deepcopy(payload)
            compiler_owned["deck_title"] = "不应由模型填写"
            self.assertTrue(list(validator.iter_errors(compiler_owned)))

            fact_ids = planning_slide_schema(schema, "P01")["properties"]["fact_ids"]
            self.assertIn("planning_execution_contract.fact_index", fact_ids["items"]["description"])

    def test_fresh_planning_completion_rejects_compiler_owned_fields(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            payload = self.planning_slot_payload(slides=2)
            payload["slides"]["P01"]["content_surface"] = {"claim": "重复机械结构"}

            with self.assertRaisesRegex(ValueError, "unexpected content_surface"):
                WORKFLOW.planning_stage().complete(project, payload)
            self.assertFalse(
                (project / "analysis/planning_semantic_input.json").exists()
            )

    def test_planning_schema_reuses_local_defs_without_changing_fixed_roster(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)

            schema = WORKFLOW.PLANNING.planning_completion_schema(project)

            Draft202012Validator.check_schema(schema)
            slides = schema["properties"]["slides"]
            expected_pages = [f"P{index:02d}" for index in range(1, 13)]
            self.assertEqual(expected_pages, slides["required"])
            self.assertEqual(expected_pages, list(slides["properties"]))
            self.assertFalse(slides["additionalProperties"])
            self.assertEqual(
                {"content_slide", "structural_slide"},
                set(schema["$defs"]),
            )
            self.assertTrue(
                all(
                    set(slot) == {"$ref"}
                    for slot in slides["properties"].values()
                )
            )
            self.assertLess(
                len(json.dumps(schema, ensure_ascii=False, indent=2)),
                30_000,
            )

            patch_schema = WORKFLOW.PLANNING.planning_slide_patch_schema(project, 8)
            Draft202012Validator.check_schema(patch_schema)
            self.assertNotIn('"$ref"', json.dumps(patch_schema))

    def test_full_create_schema_does_not_ask_model_for_strategist_fields(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=5)
            schema = WORKFLOW.PLANNING.planning_completion_schema(project)
            self.assertEqual({"slides"}, set(schema["properties"]))

    def test_invalid_planning_slots_do_not_replace_semantic_input_and_reproject_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            semantic_path = project / "analysis/planning_semantic_input.json"
            self.assertFalse(semantic_path.exists())
            action = WORKFLOW.advance(project)["action"]
            payload = self.planning_slot_payload(slides=2)
            payload["slides"]["P13"] = payload["slides"].pop("P02")

            with self.assertRaisesRegex(
                ValueError,
                "missing P02; unexpected P13",
            ):
                WORKFLOW.complete_planning(
                    project,
                    payload,
                    action_fingerprint=action["semantic_action_fingerprint"],
                )
            self.assertFalse(semantic_path.exists())

            completion_file = Path(action["completion_file"])
            completion_file.write_text(json.dumps(payload), encoding="utf-8")
            stdout = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
                returncode = WORKFLOW.main(
                    [
                        str(project),
                        "complete-planning",
                        "--action-fingerprint",
                        action["semantic_action_fingerprint"],
                        "--completion-file",
                        str(completion_file),
                    ]
                )
            self.assertEqual(1, returncode)
            failure = json.loads(stdout.getvalue())
            self.assertEqual("failed", failure["status"])
            self.assertEqual("complete-planning", failure["action_kind"])
            self.assertNotIn("action", failure)
            self.assertNotIn("completion_schema", failure)
            self.assertIn("missing P02; unexpected P13", failure["submission_error"]["error"])
            self.assertFalse(semantic_path.exists())

    def test_valid_full_create_slots_compile_exact_page_roster_and_roles(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=10)
            self.write_usable_planning_facts(project, 10)
            payload = self.planning_slot_payload(slides=10)

            model_owned_role = copy.deepcopy(payload)
            model_owned_role["slides"]["P01"]["role"] = "cover"
            with self.assertRaisesRegex(ValueError, "unexpected role"):
                WORKFLOW.PLANNING.normalize_planning_completion(
                    project,
                    model_owned_role,
                )

            normalized = WORKFLOW.PLANNING.normalize_planning_completion(
                project,
                payload,
            )
            self.assertEqual(10, len(normalized["slides"]))
            self.assertEqual(
                {"title", "key_message", "fact_ids", "visual_intent"},
                set(normalized["slides"][0]),
            )
            contract = WORKFLOW.PLANNING.canonical_planning_contract(
                project,
                normalized,
            )
            self.assertEqual("cover", contract["slides"][0]["role"])
            self.assertEqual("closing", contract["slides"][-1]["role"])
            self.assertTrue(
                all(
                    slide["role"] == "content"
                    for slide in contract["slides"][1:-1]
                )
            )
            self.assertEqual(
                [f"P{index:02d}" for index in range(1, 11)],
                WORKFLOW.PLANNING.planning_completion_schema(project)["properties"][
                    "slides"
                ]["required"],
            )
            with self.assertRaisesRegex(ValueError, "exactly the slides object"):
                WORKFLOW.PLANNING.normalize_planning_completion(
                    project,
                    self.complete_planning_payload(slides=10),
                )
            legacy = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload(slides=10)
            )
            self.assertEqual({"slides"}, set(legacy))
            self.assertEqual(10, len(legacy["slides"]))

    def test_planning_p08_failure_returns_only_p08_patch_and_preserves_other_page_hashes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            for name in (
                "planning_semantic_input.json",
                "storyboard_draft_report.json",
                "storyboard_approval_report.json",
                "scale_readiness_draft_report.json",
                "scale_readiness_report.json",
            ):
                (project / "analysis" / name).unlink(missing_ok=True)
            self.write_usable_planning_facts(project, 12)
            payload = self.planning_slot_payload(slides=12)
            canonical = WORKFLOW.PLANNING.normalize_planning_completion(project, payload)
            del canonical["slides"][7]["title"]
            WORKFLOW.write_json(
                project / "analysis/planning_semantic_input.json",
                canonical,
            )

            result = WORKFLOW.advance(project)
            action = result["action"]
            self.assertEqual("patch-planning-slide", action["kind"])
            self.assertEqual([8], action["invalid_slide_indices"])
            self.assertEqual("P08", action["page"])
            self.assertEqual(
                {
                    project / "presentation_spec.json",
                    project / "analysis/planning_execution_contract.json",
                    project / "analysis/planning_semantic_input.json",
                },
                {Path(path) for path in action["read_paths"]},
            )
            self.assertTrue(
                all(item["field_path"].startswith("slides[7].") for item in action["field_errors"])
            )
            stored_path = project / "analysis/planning_semantic_input.json"
            before = json.loads(stored_path.read_text(encoding="utf-8"))
            before_hashes = [
                hashlib.sha256(
                    json.dumps(slide, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                for slide in before["slides"]
            ]
            replacement = json.loads(json.dumps(before["slides"][7]))
            replacement["title"] = "P08 修复后的结论"
            completion = {
                "slide_index": 8,
                "base_slide_sha256": action["base_slide_sha256"],
                "slide": replacement,
            }
            with mock.patch.object(
                WORKFLOW,
                "drive",
                return_value={"stage": "planning", "status": "ready"},
            ):
                patched = WORKFLOW.complete_planning_patch(project, completion)

            self.assertEqual("planning", patched["stage"])
            after = json.loads(stored_path.read_text(encoding="utf-8"))
            after_hashes = [
                hashlib.sha256(
                    json.dumps(slide, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
                ).hexdigest()
                for slide in after["slides"]
            ]
            self.assertNotEqual(before_hashes[7], after_hashes[7])
            self.assertEqual(before_hashes[:7], after_hashes[:7])
            self.assertEqual(before_hashes[8:], after_hashes[8:])

    def test_planning_reads_one_short_execution_projection_not_five_full_references(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            (project / "analysis/planning_semantic_input.json").write_text(
                "{}\n", encoding="utf-8"
            )

            result = WORKFLOW.advance(project)

            policy = result["resource_policy"]
            self.assertEqual([], policy["read_exactly"])
            self.assertNotIn("project_inputs", policy)
            execution = project / "analysis/planning_execution_contract.json"
            self.assertIn(str(execution), result["action"]["read_paths"])
            payload = json.loads(execution.read_text(encoding="utf-8"))
            self.assertEqual(
                "catalyst.ppt-pro-planning-execution-contract.v1",
                payload["schema"],
            )
            self.assertEqual(
                {
                    "strategist-contract.md",
                    "deck-storyboard-contract.md",
                    "scale-readiness-contract.md",
                    "financial-density-contract.md",
                    "financial-layout-grammar.md",
                },
                set(payload["source_bindings"]),
            )
            self.assertEqual(6, len(payload["fact_index"]["facts"]))
            self.assertTrue(payload["fact_index"]["facts_sha256"])
            self.assertTrue(payload["fact_index"]["evidence_map_sha256"])
            self.assertNotIn(str(project / "facts.json"), result["action"]["read_paths"])
            self.assertNotIn(
                str(project / "analysis/context_package_report.json"),
                result["action"]["read_paths"],
            )
            self.assertLess(len(execution.read_bytes()), 12_000)

            copied_root = Path(raw) / "copied-skill"
            copied_refs = copied_root / "references"
            copied_refs.mkdir(parents=True)
            for name in payload["source_bindings"]:
                source = SKILL_ROOT / "references" / name
                (copied_refs / name).write_bytes(source.read_bytes())
            before = WORKFLOW.PLANNING.planning_execution_contract_payload(copied_root)
            changed_source = copied_refs / "strategist-contract.md"
            changed_source.write_text(
                changed_source.read_text(encoding="utf-8").replace(
                    "- full-create 形成一套",
                    "- full-create 必须形成一套",
                    1,
                ),
                encoding="utf-8",
            )
            after = WORKFLOW.PLANNING.planning_execution_contract_payload(copied_root)
            self.assertNotEqual(
                before["source_bindings"]["strategist-contract.md"]["sha256"],
                after["source_bindings"]["strategist-contract.md"]["sha256"],
            )
            self.assertNotEqual(
                before["rules"]["strategist-contract.md"],
                after["rules"]["strategist-contract.md"],
            )

    def test_planning_artifact_copies_have_distinct_live_consumers(self) -> None:
        consumers = {
            "analysis/planning_semantic_input.json": [
                (SKILL_ROOT / "scripts/author/workflow/stages/planning.py", "planning_semantic_input.json"),
                (SKILL_ROOT / "scripts/presentation_engine/project_manager.py", "PLANNING_SEMANTIC_INPUT_PATH"),
            ],
            "analysis/planning_contract.json": [
                (SKILL_ROOT / "scripts/author/workflow/stages/authoring.py", "planning_contract.json"),
                (SKILL_ROOT / "scripts/presentation_engine/project_manager.py", "planning_contract.json"),
            ],
            "deck_plan.json": [
                (SKILL_ROOT / "scripts/author/workflow/stages/authoring.py", "deck_plan.json"),
                (SKILL_ROOT / "scripts/validate/scale_readiness_gate.py", "deck_plan.json"),
            ],
        }
        for artifact, paths in consumers.items():
            for path, token in paths:
                self.assertIn(
                    token,
                    path.read_text(encoding="utf-8"),
                )

    def test_fresh_planning_rejects_legacy_duplicate_evidence_before_persist(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            legacy = self.complete_planning_payload()

            fingerprint = self.issued_semantic_fingerprint(
                project, "complete-planning"
            )
            with self.assertRaisesRegex(ValueError, "exactly the slides object"):
                WORKFLOW.complete_planning(
                    project,
                    legacy,
                    action_fingerprint=fingerprint,
                )

            self.assertFalse(
                (project / "analysis/planning_semantic_input.json").exists()
            )

    def test_planning_rejects_nested_compiler_owned_page_structure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload()
            )
            payload["slides"][0]["content_surface"] = {
                "rogue_evidence": {"fact_ids": ["F001"]},
            }

            issues = WORKFLOW.PLANNING.planning_semantic_input_issues(project, payload)

            self.assertTrue(
                any(
                    "slides[0].content_surface" in issue
                    and "compiler-owned or unexpected" in issue
                    for issue in issues
                ),
                issues,
            )
            with self.assertRaisesRegex(ValueError, "content_surface"):
                WORKFLOW.PLANNING.canonical_planning_contract(project, payload)

    def test_planning_rejects_an_infeasible_one_line_content_title(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.write_usable_planning_facts(project, 2)
            (project / "spec_lock.md").write_text(
                """# Spec lock

## content_header
- scope: flat-content-pages
- variant: main-title-only
- title_area: 64,40,1152,104
- title_font_size: 36
- max_lines: 1
""",
                encoding="utf-8",
            )
            payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload()
            )
            payload["slides"][1]["title"] = "这是一个明显无法在规划标题栏中保持单行的超长标题" * 4

            issues = WORKFLOW.PLANNING.planning_semantic_input_issues(
                project,
                payload,
            )

            self.assertTrue(
                any(
                    "slides[1].title" in issue
                    and "exceeds the Planning title area" in issue
                    for issue in issues
                ),
                issues,
            )

    def test_planning_compiler_binds_structured_prototypes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            spec = json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )
            spec["template_adherence"] = "strict"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec) + "\n",
                encoding="utf-8",
            )
            manifest = project / "template_source/template_manifest.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(
                json.dumps(
                    {
                        "prototypes": [
                            {"id": "cover", "source_slide": 1},
                            {"id": "body", "source_slide": 2},
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload()
            )

            schema = WORKFLOW.PLANNING.planning_completion_schema(project)
            self.assertNotIn(
                "prototype_choice",
                planning_slide_schema(schema, "P01")["properties"],
            )
            contract = WORKFLOW.PLANNING.canonical_planning_contract(project, payload)

            self.assertEqual("cover", contract["slides"][0]["template_layout_binding"])
            self.assertEqual("body", contract["slides"][1]["template_layout_binding"])
            self.assertEqual(
                ["cover", "body"],
                [
                    item["prototype_id"]
                    for item in contract["strategist"]["prototype_mapping"]
                ],
            )

    def test_planning_rejects_page_extensions_outside_the_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.write_usable_planning_facts(project, 2)
            payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload()
            )
            payload["slides"][0]["visual_recipe"] = {
                "structure": "asymmetric comparison",
            }

            schema = WORKFLOW.PLANNING.planning_completion_schema(project)
            errors = list(Draft202012Validator(schema).iter_errors(payload))
            self.assertTrue(errors)

    def test_planning_page_patch_rejects_stale_target_hash(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            for name in (
                "planning_semantic_input.json",
                "storyboard_draft_report.json",
                "storyboard_approval_report.json",
                "scale_readiness_draft_report.json",
                "scale_readiness_report.json",
            ):
                (project / "analysis" / name).unlink(missing_ok=True)
            self.write_usable_planning_facts(project, 12)
            payload = self.planning_slot_payload(slides=12)
            canonical = WORKFLOW.PLANNING.normalize_planning_completion(project, payload)
            del canonical["slides"][7]["title"]
            WORKFLOW.write_json(
                project / "analysis/planning_semantic_input.json",
                canonical,
            )
            action = WORKFLOW.advance(project)["action"]

            path = project / "analysis/planning_semantic_input.json"
            stored = json.loads(path.read_text(encoding="utf-8"))
            stored["slides"][7]["key_message"] = "并发更新后的判断"
            path.write_text(json.dumps(stored) + "\n", encoding="utf-8")
            replacement = dict(stored["slides"][7])
            replacement["title"] = "过期补丁标题"

            with self.assertRaisesRegex(ValueError, "stale; base hash changed"):
                WORKFLOW.complete_planning_patch(
                    project,
                    {
                        "slide_index": 8,
                        "base_slide_sha256": action["base_slide_sha256"],
                        "slide": replacement,
                    },
                )

    def test_planning_rejects_duplicate_fact_selection_on_one_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.write_usable_planning_facts(project, 6)
            payload = self.planning_slot_payload()
            payload["slides"]["P01"]["fact_ids"] = ["F001", "F002", "F001"]

            canonical = WORKFLOW.PLANNING.normalize_planning_completion(
                project,
                payload,
            )
            issues = WORKFLOW.PLANNING.planning_semantic_input_issues(
                project,
                canonical,
            )

            self.assertTrue(any("duplicate Fact IDs" in issue for issue in issues))

    def test_ready_planning_semantic_input_becomes_read_only_deterministic_input(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            semantic_input = project / "analysis/planning_semantic_input.json"
            semantic_input.write_text(
                json.dumps(
                    WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                        self.complete_planning_payload()
                    )
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertTrue(WORKFLOW.planning_semantic_inputs_ready(project))
            self.assertEqual("compile-planning-contract", action["kind"])
            self.assertEqual([], action["input_paths"])
            self.assertEqual([str(semantic_input)], action["read_paths"])
            self.assertEqual("deterministic-command", action["boundary"])
            self.assertNotIn("wait", action)

    def test_valid_planning_completion_compiles_once_and_returns_authoring(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            process = mock.Mock(returncode=0, stdout="planning compiled")

            compile_calls = 0

            def execute_deterministic(argv: list[str], **_kwargs: object) -> mock.Mock:
                nonlocal compile_calls
                if "compile-planning-contract" in argv:
                    compile_calls += 1
                    self.write_fresh_scale_report(
                        project,
                        project / "analysis/scale_readiness_report.json",
                        require_storyboard_approval=True,
                    )
                elif argv[-1] == "begin":
                    WORKFLOW.AUTHORING.begin(project, "P01")
                else:
                    self.fail(f"unexpected deterministic command: {argv}")
                return process

            fingerprint = self.issued_semantic_fingerprint(
                project, "complete-planning"
            )
            with (
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    side_effect=execute_deterministic,
                ) as run,
                mock.patch.object(WORKFLOW, "sync_create_timing"),
            ):
                result = WORKFLOW.complete_planning(
                    project,
                    self.planning_slot_payload(),
                    action_fingerprint=fingerprint,
                )

            self.assertEqual(1, compile_calls)
            self.assertEqual(2, run.call_count)
            self.assertEqual("authoring", result["stage"])
            self.assertEqual(
                ["compile-planning-contract", "author-main-page"],
                [
                    item["kind"]
                    for item in result["deterministic_drive"]["executed"]
                ],
            )
            self.assertEqual(
                WORKFLOW.PLANNING.normalize_planning_completion(
                    project,
                    self.planning_slot_payload(),
                ),
                json.loads(
                    (project / "analysis/planning_semantic_input.json").read_text(
                        encoding="utf-8"
                    )
                ),
            )

    def test_ready_context_plan_becomes_read_only_deterministic_input(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            contract = project / "analysis/context_contract.json"
            contract.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "criticality": "critical",
                                "gaps": [
                                    {
                                        "gap_type": "company-profile",
                                        "objective": "核验公司定位与核心产品",
                                        "source_scope": "public-research",
                                    }
                                ],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("compile-context-plan", action["kind"])
            self.assertEqual([], action["input_paths"])
            self.assertEqual(
                [str(project / "presentation_spec.json"), str(contract)],
                action["read_paths"],
            )
            self.assertEqual("deterministic-command", action["boundary"])

    def test_losslessly_redundant_context_gap_is_ready_for_compilation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            contract = project / "analysis/context_contract.json"
            contract.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "criticality": "critical",
                                "gap_type": "company-profile",
                                "objective": "核验公司定位与核心产品",
                                "gaps": [
                                    {
                                        "gap_type": "company_profile",
                                        "objective": "核验公司定位与核心产品",
                                    }
                                ],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual([], action["input_paths"])
            self.assertEqual(
                [str(project / "presentation_spec.json"), str(contract)],
                action["read_paths"],
            )
            self.assertEqual("deterministic-command", action["boundary"])

    def test_incomplete_context_plan_stays_at_model_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            contract = project / "analysis/context_contract.json"
            contract.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "criticality": "urgent",
                                "gaps": [],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("complete-context-plan", action["kind"])
            self.assertEqual([action["completion_file"]], action["input_paths"])
            self.assertIn("semantic_input_issues", action)
            self.assertIn("completion_command", action)
            self.assertEqual("model-input", action["boundary"])

    def test_seeded_context_plan_requests_only_indexed_refinements(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            WORKFLOW.write_json(
                project / "analysis/context_contract.json",
                WORKFLOW.CONTEXT.initial_context_plan_contract(
                    {
                        "preliminary_context": {
                            "recognized_topics": ["行业规模"],
                            "gaps": [
                                {
                                    "gap": "缺少市场规模口径",
                                    "reason": "需要统一年份与币种",
                                }
                            ],
                        }
                    }
                ),
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("complete-context-plan", action["kind"])
            self.assertIn("indexed topic_refinements", action["instruction"])
            self.assertIn("do not restate Intake topic or gap text", action["instruction"])
            self.assertNotIn("Submit topics, criticality", action["instruction"])

    def test_context_plan_first_response_lists_all_semantic_input_issues(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            contract = project / "analysis/context_contract.json"
            contract.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "",
                                "criticality": "urgent",
                                "gaps": "not-an-array",
                            },
                            {
                                "topic": "财务质量",
                                "criticality": "critical",
                                "gap_type": "not-a-real-gap",
                                "objective": "",
                            },
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]
            issues = "\n".join(action["semantic_input_issues"])

            self.assertEqual("complete-context-plan", action["kind"])
            self.assertEqual("model-input", action["boundary"])
            self.assertIn("completion_schema", action)
            self.assertIn("completion_command", action)
            for path in (
                "topics[0].topic",
                "topics[0].criticality",
                "topics[0].gaps",
                "topics[1].gap_type",
                "topics[1].objective",
            ):
                self.assertIn(path, issues)

    def test_context_package_first_response_lists_all_semantic_input_issues(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            (project / "analysis/scale_readiness_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"direct-transform","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [
                            {"topic_id": "T01", "topic": "公司定位"},
                            {"topic_id": "T02", "topic": "财务质量"},
                        ],
                        "gaps": [
                            {"gap_id": "G01", "topic_id": "T01"},
                            {"gap_id": "G02", "topic_id": "T02"},
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text("\n", encoding="utf-8")
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [
                            {"source_key": "dup", "title": "", "url_or_file": ""},
                            {
                                "source_key": "dup",
                                "title": "有效来源",
                                "url_or_file": "source.pdf",
                            },
                        ],
                        "facts": [
                            {
                                "fact_key": "same",
                                "claim": "",
                                "status": "bad",
                                "fact_type": "researched",
                                "evidence": [
                                    {
                                        "source_key": "missing",
                                        "locator": "",
                                        "supports": "",
                                    }
                                ],
                            },
                            {
                                "fact_key": "same",
                                "claim": "派生事实",
                                "status": "verified",
                                "fact_type": "derived",
                                "input_fact_keys": ["missing"],
                            },
                        ],
                        "topics": [
                            {
                                "topic_id": "T99",
                                "status": "unknown",
                                "supporting_fact_keys": ["missing"],
                                "resolved_gap_ids": ["G99"],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]
            issues = "\n".join(action["semantic_input_issues"])

            self.assertEqual("complete-context-package", action["kind"])
            self.assertEqual("model-input", action["boundary"])
            self.assertIn("completion_schema", action)
            self.assertIn("completion_command", action)
            for path in (
                "research_manuscript",
                "sources[0].title",
                "sources[0].url_or_file",
                "sources[1].source_key",
                "facts[0].claim",
                "facts[0].status",
                "facts[0].evidence[0].source_key",
                "facts[1].fact_key",
                "facts[1].input_fact_keys[0]",
                "topics[0].topic_id",
                "topics[0].status",
                "topics[0].supporting_fact_keys[0]",
                "topics[0].resolved_gap_ids",
                "topics",
            ):
                self.assertIn(path, issues)

    def test_valid_context_plan_completion_compiles_once_and_enters_package_work(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            (project / "intake_assessment.json").write_text(
                '{"material_inventory":[]}\n', encoding="utf-8"
            )
            completion = {
                "topics": [
                    {
                        "topic": "公司定位",
                        "criticality": "critical",
                        "gaps": [
                            {
                                "gap_type": "company_profile",
                                "objective": "核验公司定位",
                                "source_scope": "public-research",
                            }
                        ],
                    }
                ]
            }

            def compile_once(argv: list[str], **_kwargs: object) -> mock.Mock:
                self.assertEqual("compile-context-plan", argv[-2])
                root = project / "analysis/context-orchestration"
                root.mkdir(parents=True, exist_ok=True)
                (root / "context_route_plan.json").write_text(
                    '{"route":"bounded-research","selected_tasks":[]}\n',
                    encoding="utf-8",
                )
                (project / "context_assessment.json").write_text(
                    '{"required_topics":[{"topic_id":"T01","topic":"公司定位"}],"gaps":[{"gap_id":"G01","topic_id":"T01"}]}\n',
                    encoding="utf-8",
                )
                (project / "research_plan.json").write_text(
                    '{"questions":[{"question_id":"Q01","gap_id":"G01"}]}\n',
                    encoding="utf-8",
                )
                return mock.Mock(returncode=0, stdout="context plan compiled")

            fingerprint = self.issued_semantic_fingerprint(
                project, "complete-context-plan"
            )
            with mock.patch.object(
                WORKFLOW.PROCESS, "run", side_effect=compile_once
            ) as run:
                result = WORKFLOW.complete_context_plan(
                    project,
                    completion,
                    action_fingerprint=fingerprint,
                )

            run.assert_called_once()
            self.assertEqual("complete-context-package", result["action"]["kind"])
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertIn("semantic_action_fingerprint", result["action"])
            self.assertNotIn("work_items", result["action"])
            formal = json.loads(
                (project / "analysis/context_contract.json").read_text(encoding="utf-8")
            )
            self.assertEqual("catalyst.ppt-context-contract.v1", formal["schema"])
            self.assertNotIn("schema", completion)
            self.assertNotIn("field_contract", formal)

    def test_context_metric_repair_preserves_siblings_and_enters_planning(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            (project / "analysis/scale_readiness_report.json").unlink()
            (project / "research_plan.json").unlink()
            spec = WORKFLOW.read_object(project / "presentation_spec.json")
            assert spec is not None
            spec["material_policy"] = {"external_research": "allowed"}
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            WORKFLOW.write_json(
                project / "intake_assessment.json",
                {"schema_version": 1, "user_request": "制作公司定位简报"},
            )
            WORKFLOW.write_json(
                project / "analysis/preference_confirmation_report.json",
                {
                    "status": "passed",
                    "presentation_spec_sha256": WORKFLOW.sha256(
                        project / "presentation_spec.json"
                    ),
                },
            )
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            assessment = {
                "schema_version": 1,
                "material_inventory": [],
                "required_topics": [
                    {
                        "topic_id": "T01",
                        "topic": "公司定位",
                        "criticality": "critical",
                    }
                ],
                "gaps": [],
            }
            WORKFLOW.write_json(project / "context_assessment.json", assessment)
            catalog = WORKFLOW.CONTEXT_PACKAGE_GATE.CATALOG
            WORKFLOW.write_json(
                route_root / "context_route_plan.json",
                WORKFLOW.CONTEXT_PACKAGE_GATE.ROUTE_SELECTOR.build_route_plan(
                    spec,
                    assessment,
                    None,
                    WORKFLOW.read_object(catalog),
                    {
                        "presentation_spec_sha256": WORKFLOW.sha256(
                            project / "presentation_spec.json"
                        ),
                        "intake_assessment_sha256": WORKFLOW.sha256(
                            project / "intake_assessment.json"
                        ),
                        "context_assessment_sha256": WORKFLOW.sha256(
                            project / "context_assessment.json"
                        ),
                        "research_plan_sha256": None,
                        "route_catalog_sha256": WORKFLOW.sha256(catalog),
                    },
                    "制作公司定位简报",
                ),
            )
            completion = {
                "sources": [
                    {
                        "source_key": "official",
                        "title": "公司官网",
                        "url_or_file": "https://example.com",
                    }
                ],
                "facts": [
                    {
                        "fact_key": "F01",
                        "claim": "WSTS预计2025年全球半导体市场增长11.2%，达到700.9十亿美元。",
                        "value": 11.2,
                        "unit": "%",
                        "period": "2025",
                        "status": "verified",
                        "fact_type": "researched",
                        "evidence": [
                            {
                                "source_key": "official",
                                "locator": "市场展望",
                                "supports": "2025年市场增长11.2%，规模达到700.9十亿美元。",
                            }
                        ],
                    }
                ],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_keys": ["F01"],
                    }
                ],
            }

            def compile_once(argv: list[str], **_kwargs: object) -> mock.Mock:
                self.assertEqual("compile-context-package", argv[-2])
                WORKFLOW.PROJECT_MANAGER.ProjectManager().compile_context_package(
                    project
                )
                return mock.Mock(returncode=0, stdout="context package compiled")

            action = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-context-package", action["kind"])
            fingerprint = action["semantic_action_fingerprint"]
            completion_file = Path(action["completion_file"])
            command = [
                str(project), "complete-context-package",
                "--action-fingerprint", fingerprint,
                "--completion-file", str(completion_file),
            ]
            protected_paths = [project / relative for relative in (
                "research_manuscript.md", "analysis/context_package_contract.json",
                "facts.json", "evidence_map.json", "coverage_report.json",
            )]
            before = {path: path.read_bytes() if path.exists() else None for path in protected_paths}
            WORKFLOW.write_json(completion_file, completion)
            stdout = io.StringIO()
            with mock.patch.object(WORKFLOW.PROCESS, "run") as run, redirect_stdout(stdout):
                returncode = WORKFLOW.main(command)
            self.assertEqual(1, returncode, stdout.getvalue())
            run.assert_not_called()
            failure = json.loads(stdout.getvalue())
            error = failure["submission_error"]["error"]
            for detail in ("facts[0].claim", "fact_key='F01'", "[700.9]", "sharing evidence", "Do not delete"):
                self.assertIn(detail, error)
            self.assertEqual(fingerprint, failure["semantic_action_fingerprint"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            for path, content in before.items():
                self.assertEqual(content, path.read_bytes() if path.exists() else None)

            growth = completion["facts"][0]
            growth["claim"] = "WSTS预计2025年全球半导体市场增长11.2%。"
            completion["facts"].append({
                **growth, "fact_key": "F02",
                "claim": "WSTS预计2025年全球半导体市场规模达到700.9十亿美元。",
                "value": 700.9, "unit": "十亿美元",
            })
            completion["topics"][0]["supporting_fact_keys"] = ["F01", "F02"]
            Draft202012Validator(action["completion_schema"]).validate(completion)
            WORKFLOW.write_json(completion_file, completion)
            stdout = io.StringIO()
            with mock.patch.object(
                WORKFLOW.PROCESS, "run", side_effect=compile_once
            ) as run, redirect_stdout(stdout):
                returncode = WORKFLOW.main(command)

            self.assertEqual(0, returncode, stdout.getvalue())
            result = json.loads(stdout.getvalue())
            run.assert_called_once()
            self.assertEqual("planning", result["stage"])
            self.assertEqual("model-input", result["action"]["boundary"])
            formal = json.loads(
                (project / "analysis/context_package_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                "catalyst.ppt-context-package-contract.v1", formal["schema"]
            )
            self.assertNotIn("research_manuscript", formal)
            self.assertEqual([11.2, 700.9], [fact["value"] for fact in formal["facts"]])
            self.assertEqual(formal["facts"][0]["evidence"], formal["facts"][1]["evidence"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            self.assertTrue(
                (project / "research_manuscript.md")
                .read_text(encoding="utf-8")
                .startswith("# Context audit summary")
            )

    def test_blocked_context_package_stops_before_compiler_and_remains_stable(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"direct-transform","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [
                            {
                                "topic_id": "T01",
                                "topic": "公司定位",
                                "criticality": "critical",
                            }
                        ],
                        "gaps": [{"gap_id": "G01", "topic_id": "T01"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            completion = {
                "sources": [],
                "facts": [],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "blocked",
                        "supporting_fact_keys": [],
                        "gap": "缺少完成该主题所需的公开证据",
                        "resolution": None,
                    }
                ],
            }

            fingerprint = self.issued_semantic_fingerprint(
                project, "complete-context-package"
            )
            with mock.patch.object(WORKFLOW.PROCESS, "run") as run:
                result = WORKFLOW.complete_context_package(
                    project,
                    completion,
                    action_fingerprint=fingerprint,
                )

            run.assert_not_called()
            action = result["action"]
            self.assertEqual("context", result["stage"])
            self.assertEqual("stop-context-blocked", action["kind"])
            self.assertEqual("terminal", action["boundary"])
            self.assertEqual(["G01"], action["blocked_topics"][0]["gap_ids"])
            self.assertEqual("critical", action["blocked_topics"][0]["criticality"])
            self.assertEqual(3, len(action["source_bindings"]))
            self.assertEqual(
                "analysis/context-orchestration/context_route_plan.json",
                action["source_bindings"][0]["path"],
            )
            self.assertFalse(
                (project / "analysis/context_package_report.json").exists()
            )

            repeated = WORKFLOW.advance(project)["action"]
            self.assertEqual("stop-context-blocked", repeated["kind"])
            self.assertEqual(action["source_fingerprint"], repeated["source_fingerprint"])
            self.assertEqual(action["blocked_topics"], repeated["blocked_topics"])

    def test_fresh_research_route_dispatches_before_requiring_member_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            spec = WORKFLOW.read_object(project / "presentation_spec.json") or {}
            spec["material_policy"] = {"external_research": "allowed"}
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            WORKFLOW.write_json(project / "intake_assessment.json", {
                "schema_version": 1,
                "user_request": "用 company-research-report 研究美团商业模式，制作公司研究PPT",
                "material_inventory": [],
            })
            WORKFLOW.write_json(project / "analysis/context_contract.json", {
                "schema": "catalyst.ppt-context-contract.v1",
                "topics": [{"topic": "公司商业模式", "criticality": "critical", "gaps": [{
                    "gap_type": "business_model", "objective": "核验业务与收入来源",
                    "source_scope": "public-research",
                }]}],
            })
            compiled = WORKFLOW.PROJECT_MANAGER.ProjectManager().compile_context_plan(project)
            self.assertEqual("research-build", compiled["route"])
            action = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", action["kind"])
            self.assertTrue(action["work_items"])
            self.assertNotIn("route_rebuild_reasons", action)
            # Planning readiness and completed-evidence acceptance are separate gates.
            failures = WORKFLOW.CONTEXT_PACKAGE_GATE.route_plan_failures(project)
            self.assertTrue(any("missing member receipt" in failure for failure in failures))

    def test_blocked_context_rebuilds_a_stale_current_route_before_reuse(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            spec = WORKFLOW.read_object(project / "presentation_spec.json") or {}
            spec["material_policy"] = {"external_research": "allowed"}
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            WORKFLOW.write_json(
                project / "intake_assessment.json",
                {
                    "schema_version": 1,
                    "user_request": "制作公司定位简报",
                    "material_inventory": [],
                },
            )
            WORKFLOW.write_json(
                project / "analysis/context_contract.json",
                {
                    "schema": "catalyst.ppt-context-contract.v1",
                    "topics": [
                        {
                            "topic": "公司定位",
                            "criticality": "critical",
                            "gaps": [
                                {
                                    "gap_type": "company_profile",
                                    "objective": "核验公司定位",
                                    "source_scope": "public-research",
                                }
                            ],
                        }
                    ],
                },
            )
            assessment = {
                "schema_version": 1,
                "material_inventory": [],
                "required_topics": [
                    {
                        "topic_id": "T01",
                        "topic": "公司定位",
                        "criticality": "critical",
                    }
                ],
                "gaps": [
                    {
                        "gap_id": "G01",
                        "topic_id": "T01",
                        "gap_type": "company_profile",
                        "criticality": "critical",
                        "status": "open",
                        "source_scope": "public-research",
                        "objective": "核验公司定位",
                    }
                ],
            }
            research_plan = {
                "schema_version": 1,
                "questions": [
                    {
                        "question_id": "Q01",
                        "gap_id": "G01",
                        "question": "公司定位是什么？",
                        "completion_criteria": ["找到公司正式披露"],
                        "requested_outputs": ["facts", "evidence"],
                    }
                ],
            }
            WORKFLOW.write_json(project / "context_assessment.json", assessment)
            WORKFLOW.write_json(project / "research_plan.json", research_plan)
            route_path = (
                project
                / "analysis"
                / "context-orchestration"
                / "context_route_plan.json"
            )
            route_path.parent.mkdir(parents=True, exist_ok=True)
            catalog = WORKFLOW.CONTEXT_PACKAGE_GATE.CATALOG
            WORKFLOW.write_json(
                route_path,
                WORKFLOW.CONTEXT_PACKAGE_GATE.ROUTE_SELECTOR.build_route_plan(
                    spec,
                    assessment,
                    research_plan,
                    WORKFLOW.read_object(catalog),
                    {
                        "presentation_spec_sha256": WORKFLOW.sha256(
                            project / "presentation_spec.json"
                        ),
                        "intake_assessment_sha256": WORKFLOW.sha256(
                            project / "intake_assessment.json"
                        ),
                        "context_assessment_sha256": WORKFLOW.sha256(
                            project / "context_assessment.json"
                        ),
                        "research_plan_sha256": WORKFLOW.sha256(
                            project / "research_plan.json"
                        ),
                        "route_catalog_sha256": WORKFLOW.sha256(catalog),
                    },
                    "制作公司定位简报",
                ),
            )
            completion = {
                "sources": [],
                "facts": [],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "blocked",
                        "supporting_fact_keys": [],
                        "gap": "公开来源无法核验",
                        "resolution": None,
                    }
                ],
            }
            fingerprint = self.issued_semantic_fingerprint(
                project,
                "complete-context-package",
            )
            result = WORKFLOW.complete_context_package(
                project,
                completion,
                action_fingerprint=fingerprint,
            )
            self.assertEqual("stop-context-blocked", result["action"]["kind"])

            research_plan = project / "research_plan.json"
            payload = WORKFLOW.read_object(research_plan) or {}
            payload["questions"][0]["question"] = "已改变的当前问题"
            WORKFLOW.write_json(research_plan, payload)

            action = WORKFLOW.advance(project)["action"]
            self.assertEqual("compile-context-plan", action["kind"])
            self.assertEqual("deterministic-command", action["boundary"])
            self.assertTrue(action["route_rebuild_reasons"])

    def test_current_failed_context_route_is_terminal_until_an_input_changes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            spec = WORKFLOW.read_object(project / "presentation_spec.json") or {}
            spec["material_policy"] = {"external_research": "prohibited"}
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            WORKFLOW.write_json(
                project / "intake_assessment.json",
                {
                    "schema_version": 1,
                    "user_request": "制作公司定位简报",
                    "material_inventory": [],
                },
            )
            WORKFLOW.write_json(
                project / "analysis/context_contract.json",
                {
                    "schema": "catalyst.ppt-context-contract.v1",
                    "topics": [
                        {
                            "topic": "公司定位",
                            "criticality": "critical",
                            "gaps": [
                                {
                                    "gap_type": "company_profile",
                                    "objective": "核验公司定位",
                                    "source_scope": "public-research",
                                }
                            ],
                        }
                    ],
                },
            )
            assessment = {
                "schema_version": 1,
                "material_inventory": [],
                "required_topics": [
                    {
                        "topic_id": "T01",
                        "topic": "公司定位",
                        "criticality": "critical",
                    }
                ],
                "gaps": [
                    {
                        "gap_id": "G01",
                        "topic_id": "T01",
                        "gap_type": "company_profile",
                        "criticality": "critical",
                        "status": "open",
                        "source_scope": "public-research",
                        "objective": "核验公司定位",
                    }
                ],
            }
            research_plan = {
                "schema_version": 1,
                "questions": [
                    {
                        "question_id": "Q01",
                        "gap_id": "G01",
                        "question": "公司定位是什么？",
                        "completion_criteria": ["找到公司正式披露"],
                        "requested_outputs": ["facts", "evidence"],
                    }
                ],
            }
            WORKFLOW.write_json(project / "context_assessment.json", assessment)
            WORKFLOW.write_json(project / "research_plan.json", research_plan)
            route_path = (
                project
                / "analysis"
                / "context-orchestration"
                / "context_route_plan.json"
            )
            route_path.parent.mkdir(parents=True, exist_ok=True)
            catalog = WORKFLOW.CONTEXT_PACKAGE_GATE.CATALOG
            WORKFLOW.write_json(
                route_path,
                WORKFLOW.CONTEXT_PACKAGE_GATE.ROUTE_SELECTOR.build_route_plan(
                    spec,
                    assessment,
                    research_plan,
                    WORKFLOW.read_object(catalog),
                    {
                        "presentation_spec_sha256": WORKFLOW.sha256(
                            project / "presentation_spec.json"
                        ),
                        "intake_assessment_sha256": WORKFLOW.sha256(
                            project / "intake_assessment.json"
                        ),
                        "context_assessment_sha256": WORKFLOW.sha256(
                            project / "context_assessment.json"
                        ),
                        "research_plan_sha256": WORKFLOW.sha256(
                            project / "research_plan.json"
                        ),
                        "route_catalog_sha256": WORKFLOW.sha256(catalog),
                    },
                    "制作公司定位简报",
                ),
            )

            current = WORKFLOW.advance(project)["action"]
            self.assertEqual("context-route-failed", current["kind"])
            self.assertEqual("terminal", current["boundary"])

            spec["material_policy"] = {"external_research": "allowed"}
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            rebuilt = WORKFLOW.advance(project)["action"]
            self.assertEqual("compile-context-plan", rebuilt["kind"])
            self.assertTrue(rebuilt["route_rebuild_reasons"])

    def test_context_package_commit_normalizes_without_rebinding_raw_digest(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"direct-transform","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                '{"required_topics":[{"topic_id":"T01","topic":"增长"}],"gaps":[]}\n',
                encoding="utf-8",
            )
            completion = {
                "sources": [
                    {
                        "source_key": "official",
                        "title": "Official",
                        "url_or_file": "https://example.com",
                    }
                ],
                "facts": [
                    {
                        "fact_key": "growth",
                        "claim": "2024年收入增长10%。",
                        "status": "verified",
                        "fact_type": "researched",
                        "period": "2024",
                        "evidence": [
                            {
                                "source_key": "official",
                                "locator": "p1",
                                "supports": "2024年收入增长10%。",
                            }
                        ],
                    }
                ],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_keys": ["growth"],
                    }
                ],
            }
            before = copy.deepcopy(completion)
            raw_digest = hashlib.sha256(
                json.dumps(
                    completion,
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ).encode("utf-8")
            ).hexdigest()
            fingerprint = self.issued_semantic_fingerprint(
                project, "complete-context-package"
            )

            with mock.patch.object(
                WORKFLOW,
                "drive",
                return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
            ):
                result = WORKFLOW.complete_context_package(
                    project,
                    completion,
                    action_fingerprint=fingerprint,
                )

            self.assertEqual("ready", result["status"])
            self.assertEqual(before, completion)
            stored = json.loads(
                (project / "analysis/context_package_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(raw_digest, stored["semantic_completion_sha256"])
            self.assertEqual("2024", stored["facts"][0]["period"])
            self.assertEqual(10, stored["facts"][0]["value"])
            self.assertEqual("%", stored["facts"][0]["unit"])

    def test_context_actions_name_exact_semantic_inputs_and_domain_completion(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            route = {
                "route": "research-build",
                "selected_tasks": [
                    {"task_id": "CTX-01"},
                    {"task_id": "CTX-02"},
                ],
            }
            (route_root / "context_route_plan.json").write_text(
                json.dumps(route) + "\n", encoding="utf-8"
            )
            dispatches = []
            for index, task_id in enumerate(("CTX-01", "CTX-02"), start=1):
                output_root = route_root / "member-work" / task_id
                dispatch = dispatch_root / f"research-{index:02d}.dispatch.json"
                dispatch.write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.ppt-context-dispatch.v1",
                            "dispatch_id": f"research-{index:02d}",
                            "work_mode": "delegated",
                            "work_instruction": f"Research only {task_id}",
                            "research_budget": {},
                            "tasks": [
                                {
                                    "task_id": task_id,
                                    "required_outputs": {
                                        "research": str(output_root / "research.md"),
                                        "facts": str(output_root / "facts.json"),
                                        "sources": str(output_root / "sources.json"),
                                    },
                                }
                            ],
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                dispatches.append(dispatch)

            result = WORKFLOW.advance(project)

            action = result["action"]
            self.assertEqual("complete-research-work-items", action["kind"])
            self.assertEqual("model-input", action["boundary"])
            self.assertEqual(6, len(action["output_paths"]))
            self.assertEqual(2, len(action["work_items"]))
            first = action["work_items"][0]
            self.assertEqual("research-01", first["dispatch_id"])
            self.assertEqual("delegated", first["work_mode"])
            self.assertEqual("Research only CTX-01", first["instruction"])
            self.assertEqual([], first["completion_command"])
            assert_domain_action(self, action)
            for dispatch in dispatches:
                persisted = json.loads(dispatch.read_text(encoding="utf-8"))
                assert_domain_action(self, persisted, str(dispatch))
                self.assertIn(persisted["work_mode"], {"main", "delegated"})
                self.assertIsInstance(persisted["work_instruction"], str)

            for output in action["output_paths"]:
                path = Path(output)
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("research output\n", encoding="utf-8")
            compiled = WORKFLOW.advance(project)["action"]
            self.assertEqual("compile-context-receipts", compiled["kind"])
            self.assertEqual("deterministic-command", compiled["boundary"])

    def test_research_wave_runs_main_dispatch_before_waiting_on_children(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            route_path = route_root / "context_route_plan.json"
            route_path.write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [
                            {"task_id": "CTX-01"},
                            {"task_id": "CTX-02"},
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            outputs_by_dispatch: dict[str, list[Path]] = {}
            for index, task_id in enumerate(("CTX-01", "CTX-02"), start=1):
                dispatch_id = f"research-{index:02d}"
                output_root = route_root / "member-work" / task_id
                outputs = [output_root / name for name in ("research.md", "facts.json", "sources.json")]
                outputs_by_dispatch[dispatch_id] = outputs
                payload = {
                    "schema": "catalyst.ppt-context-dispatch.v1",
                    "dispatch_id": dispatch_id,
                    "work_mode": "main" if index == 1 else "delegated",
                    "work_instruction": f"Research only {task_id}.",
                    "research_budget": {"max_duration_seconds": 480},
                    "tasks": [
                        {
                            "task_id": task_id,
                            "required_outputs": {
                                "research": str(outputs[0]),
                                "facts": str(outputs[1]),
                                "sources": str(outputs[2]),
                            },
                        }
                    ],
                }
                (dispatch_root / f"{dispatch_id}.dispatch.json").write_text(
                    json.dumps(payload) + "\n",
                    encoding="utf-8",
                )

            first = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", first["kind"])
            self.assertEqual(
                ["research-01", "research-02"],
                [item["dispatch_id"] for item in first["work_items"]],
            )
            main = first["work_items"][0]
            delegated = first["work_items"][1]
            self.assertEqual("main", main["work_mode"])
            self.assertEqual("delegated", delegated["work_mode"])
            instruction = first["instruction"]
            self.assertLess(
                instruction.index("spawn_agent"),
                instruction.index("work_mode=main"),
            )
            self.assertIn("wait_agent", instruction)
            self.assertIn("must never write a delegated item's output paths", instruction)
            self.assertIn("do not persist host executor identity", instruction)
            self.assertEqual(
                [str(path) for path in outputs_by_dispatch["research-01"]],
                main["input_paths"],
            )
            self.assertEqual(
                "research-main-completed",
                main["completion_command"][4],
            )
            self.assertIn("480", str(main["research_budget"]))
            for path in outputs_by_dispatch["research-01"]:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("main research output\n", encoding="utf-8")
            delivered = WORKFLOW.mark_main_research_completed(project, "research-01")
            self.assertEqual("delivered", delivered["status"])

            remaining = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", remaining["kind"])
            self.assertEqual(
                ["research-02"],
                [item["dispatch_id"] for item in remaining["work_items"]],
            )
            self.assertIn("do not spawn them again", remaining["instruction"])
            self.assertIn("wait_agent", remaining["instruction"])
            assert_domain_action(self, remaining)

    def test_research_outputs_are_observed_without_host_identity_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [{"task_id": "CTX-01"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            dispatch = dispatch_root / "research-01.dispatch.json"
            dispatch.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "delegated",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(output_root / "research.md"),
                                    "facts": str(output_root / "facts.json"),
                                    "sources": str(output_root / "sources.json"),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            for name in ("research.md", "facts.json", "sources.json"):
                (output_root / name).write_text("premature output\n", encoding="utf-8")

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("compile-context-receipts", action["kind"])
            self.assertEqual("deterministic-command", action["boundary"])
            assert_domain_action(self, action)
            self.assertFalse(
                (route_root / "member-receipts/CTX-01.json").exists()
            )

    def test_research_work_remains_ready_until_all_outputs_exist(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            route_path = route_root / "context_route_plan.json"
            route_path.write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [{"task_id": "CTX-01"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            dispatch = dispatch_root / "research-01.dispatch.json"
            outputs = [
                output_root / "research.md",
                output_root / "facts.json",
                output_root / "sources.json",
            ]
            dispatch.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "delegated",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(outputs[0]),
                                    "facts": str(outputs[1]),
                                    "sources": str(outputs[2]),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            initial = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", initial["kind"])
            outputs[0].write_text("partial research\n", encoding="utf-8")
            still_ready = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", still_ready["kind"])
            self.assertEqual(
                ["research-01"],
                [item["dispatch_id"] for item in still_ready["work_items"]],
            )
            self.assertTrue(outputs[0].is_file())
            for path in outputs[1:]:
                path.write_text("remaining research output\n", encoding="utf-8")
            compile_action = WORKFLOW.advance(project)["action"]
            self.assertEqual("compile-context-receipts", compile_action["kind"])
            assert_domain_action(self, compile_action)

    def test_main_research_content_failure_blocks_without_host_retry_protocol(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"research-build","selected_tasks":[{"task_id":"CTX-01"}]}\n',
                encoding="utf-8",
            )
            outputs = [
                output_root / "research.md",
                output_root / "facts.json",
                output_root / "sources.json",
            ]
            (dispatch_root / "research-01.dispatch.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "main",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(outputs[0]),
                                    "facts": str(outputs[1]),
                                    "sources": str(outputs[2]),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-research-work-items", action["kind"])
            self.assertEqual([str(path) for path in outputs], action["work_items"][0]["input_paths"])
            self.assertEqual("main", action["work_items"][0]["work_mode"])
            assert_domain_action(self, action)

            runtime_failure = WORKFLOW.mark_main_research_failed(
                project,
                "research-01",
                "host transport closed before the model returned",
                "runtime",
            )
            self.assertEqual("main-ready", runtime_failure["status"])
            self.assertTrue(runtime_failure["retryable"])
            self.assertEqual(
                "complete-research-work-items",
                WORKFLOW.advance(project)["action"]["kind"],
            )

            failed = WORKFLOW.mark_main_research_failed(
                project,
                "research-01",
                "primary-source evidence remains unavailable",
                "content",
            )
            self.assertEqual("blocked", failed["status"])
            stopped = WORKFLOW.advance(project)["action"]
            self.assertEqual("stop-research-wave", stopped["kind"])

    def test_research_output_observation_hashes_every_required_artifact(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            route_path = route_root / "context_route_plan.json"
            route_path.write_text(
                '{"route":"research-build","selected_tasks":[{"task_id":"CTX-01"}]}\n',
                encoding="utf-8",
            )
            dispatch = dispatch_root / "research-01.dispatch.json"
            outputs = [
                output_root / "research.md",
                output_root / "facts.json",
                output_root / "sources.json",
            ]
            dispatch.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "delegated",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(outputs[0]),
                                    "facts": str(outputs[1]),
                                    "sources": str(outputs[2]),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            WORKFLOW.advance(project)
            for output in outputs:
                output.write_text(f"valid {output.name}\n", encoding="utf-8")

            state = WORKFLOW.sync_research_wave_state(project, route_path)
            completed = state["dispatches"]["research-01"]
            self.assertEqual("delivered", completed["status"])
            self.assertEqual(
                {str(path): WORKFLOW.sha256(path) for path in outputs},
                completed["output_sha256"],
            )

    def test_research_receipt_is_bound_to_delivered_output_hashes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            receipt_root = route_root / "member-receipts"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            receipt_root.mkdir(parents=True, exist_ok=True)
            route_path = route_root / "context_route_plan.json"
            route_path.write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [{"task_id": "CTX-01"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            dispatch = dispatch_root / "research-01.dispatch.json"
            dispatch.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "delegated",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(output_root / "research.md"),
                                    "facts": str(output_root / "facts.json"),
                                    "sources": str(output_root / "sources.json"),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            WORKFLOW.sync_research_wave_state(project, route_path)
            outputs = []
            for name in ("research.md", "facts.json", "sources.json"):
                path = output_root / name
                path.write_text(f"valid {name}\n", encoding="utf-8")
                outputs.append(
                    {
                        "path": path.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(path),
                    }
                )
            delivered = WORKFLOW.sync_research_wave_state(project, route_path)
            self.assertEqual(
                "delivered", delivered["dispatches"]["research-01"]["status"]
            )
            receipt = receipt_root / "CTX-01.json"
            receipt.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "task_id": "CTX-01",
                        "status": "completed",
                        "route_plan_sha256": WORKFLOW.sha256(route_path),
                        "outputs": outputs,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            issued = WORKFLOW.sync_research_wave_state(project, route_path)
            self.assertEqual(
                "receipt-issued", issued["dispatches"]["research-01"]["status"]
            )

            receipt.write_text('{"tampered":true}\n', encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "receipt.*stale"):
                WORKFLOW.sync_research_wave_state(project, route_path)

    def test_delivered_research_correction_requires_a_new_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            dispatch_root = route_root / "dispatches"
            output_root = route_root / "member-work/CTX-01"
            receipt_root = route_root / "member-receipts"
            dispatch_root.mkdir(parents=True, exist_ok=True)
            output_root.mkdir(parents=True, exist_ok=True)
            receipt_root.mkdir(parents=True, exist_ok=True)
            route_path = route_root / "context_route_plan.json"
            route_path.write_text(
                '{"route":"research-build","selected_tasks":[{"task_id":"CTX-01"}]}\n',
                encoding="utf-8",
            )
            outputs = [
                output_root / "research.md",
                output_root / "facts.json",
                output_root / "sources.json",
            ]
            (dispatch_root / "research-01.dispatch.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-dispatch.v1",
                        "dispatch_id": "research-01",
                        "work_mode": "delegated",
                        "work_instruction": "Research only CTX-01",
                        "research_budget": {},
                        "tasks": [
                            {
                                "task_id": "CTX-01",
                                "required_outputs": {
                                    "research": str(outputs[0]),
                                    "facts": str(outputs[1]),
                                    "sources": str(outputs[2]),
                                },
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            WORKFLOW.sync_research_wave_state(project, route_path)
            for output in outputs:
                output.write_text(f"original {output.name}\n", encoding="utf-8")
            delivered = WORKFLOW.sync_research_wave_state(project, route_path)
            original_hashes = delivered["dispatches"]["research-01"]["output_sha256"]
            receipt = receipt_root / "CTX-01.json"
            receipt.write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "task_id": "CTX-01",
                        "status": "completed",
                        "route_plan_sha256": WORKFLOW.sha256(route_path),
                        "outputs": [
                            {
                                "path": output.relative_to(project).as_posix(),
                                "sha256": original_hashes[str(output)],
                            }
                            for output in outputs
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            outputs[0].write_text("corrected research.md\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "delivered outputs.*stale"):
                WORKFLOW.sync_research_wave_state(project, route_path)

            unchanged = json.loads(
                WORKFLOW.research_wave_state_path(project).read_text(encoding="utf-8")
            )
            self.assertEqual(
                original_hashes,
                unchanged["dispatches"]["research-01"]["output_sha256"],
            )

    def test_bounded_context_package_declares_outputs_without_reading_them(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                '{"questions":[{"question_id":"Q01","question":"核验公司定位"}]}\n',
                encoding="utf-8",
            )
            (project / "analysis/context_package_contract.json").write_text(
                "{}\n", encoding="utf-8"
            )
            self.assertFalse((project / "research_manuscript.md").exists())

            result = WORKFLOW.advance(project)
            action = result["action"]

            self.assertEqual("complete-context-package", action["kind"])
            self.assertEqual([], action["argv"])
            self.assertEqual("model-input", action["boundary"])
            self.assertIn(str(project / "research_plan.json"), action["read_paths"])
            self.assertEqual(
                [
                    str(project / "research_manuscript.md"),
                    str(project / "analysis/context_package_contract.json"),
                ],
                action["output_paths"],
            )
            self.assertNotIn(
                str(project / "research_manuscript.md"), action["read_paths"]
            )
            self.assertNotIn(
                str(project / "analysis/context_package_contract.json"),
                action["read_paths"],
            )
            self.assertNotIn("work_items", action)
            self.assertNotIn("spawn_agent", action["instruction"])
            self.assertEqual(1, action["research_budget"]["max_questions"])
            self.assertEqual(
                "canonical-questions-only-no-absolute-ceiling",
                action["research_budget"]["scope_semantics"],
            )
            self.assertNotIn("hard_seconds", action["research_budget"])
            self.assertNotIn("fact_range", action["research_budget"])
            self.assertEqual([action["completion_file"]], action["input_paths"])
            self.assertIn("completion_schema", action)
            self.assertIn("completion_command", action)
            self.assertEqual([], action["semantic_input_issues"])
            self.assertNotIn("<ACTION_FINGERPRINT>", action["completion_command"])
            self.assertIn(
                action["semantic_action_fingerprint"],
                action["completion_command"],
            )

            (project / "research_manuscript.md").write_text(
                "# Research\n\nSufficient evidence.\n", encoding="utf-8"
            )
            (project / "context_assessment.json").write_text(
                '{"required_topics":[{"topic_id":"T01","topic":"公司定位"}],"gaps":[]}\n',
                encoding="utf-8",
            )
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [
                            {
                                "source_key": "S01",
                                "title": "公司官网",
                                "url_or_file": "https://example.com",
                            }
                        ],
                        "facts": [
                            {
                                "fact_key": "F01",
                                "claim": "公司定位明确",
                                "status": "verified",
                                "fact_type": "researched",
                                "evidence": [
                                    {
                                        "source_key": "S01",
                                        "locator": "首页",
                                        "supports": "支持公司定位",
                                    }
                                ],
                            }
                        ],
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_keys": ["F01"],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            compile_action = WORKFLOW.advance(project)["action"]
            self.assertEqual("compile-context-package", compile_action["kind"])
            self.assertEqual(
                "compile-context-package", compile_action["argv"][-2]
            )
            self.assertEqual([], compile_action["input_paths"])
            self.assertEqual(
                [
                    str(project / "research_manuscript.md"),
                    str(project / "analysis/context_package_contract.json"),
                ],
                compile_action["read_paths"],
            )

    def test_bounded_context_completion_rebuilds_same_direct_cas_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                '{"questions":[{"question_id":"Q01","question":"核验公司定位"}]}\n',
                encoding="utf-8",
            )

            issued = WORKFLOW.advance(project)["action"]
            current = WORKFLOW._advance_stages(project)["action"]
            self.assertEqual("complete-context-package", current["kind"])
            self.assertEqual(
                issued["semantic_action_fingerprint"],
                current["semantic_action_fingerprint"],
            )

            stage = WORKFLOW.context_stage()
            with (
                mock.patch.object(
                    stage,
                    "complete_package",
                    return_value=WORKFLOW.Transition.continue_with("drive"),
                ) as complete,
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
            ):
                result = WORKFLOW.complete_context_package(
                    project,
                    {"sources": [], "facts": [], "topics": []},
                    action_fingerprint=issued["semantic_action_fingerprint"],
                )

            self.assertEqual("ready", result["status"])
            complete.assert_called_once()

    def test_finance_dense_bounded_context_keeps_research_budget_without_scale_floor(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
            spec["information_density"] = "finance-dense"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec) + "\n", encoding="utf-8"
            )
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                json.dumps(
                    {
                        "questions": [
                            {"question_id": f"Q{index:02d}", "question": f"问题{index}"}
                            for index in range(1, 4)
                        ]
                    }
                ) + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("complete-context-package", action["kind"])
            self.assertEqual(3, action["research_budget"]["question_count"])
            self.assertEqual(
                "short",
                action["research_budget"]["default_web_response_length"],
            )
            self.assertEqual(
                "short",
                action["research_budget"]["batch_open_web_response_length"],
            )
            self.assertEqual(
                ["long"],
                action["research_budget"]["forbidden_web_response_lengths"],
            )
            self.assertIn(
                "one unresolved critical question",
                action["research_budget"]["medium_web_response_exception"],
            )
            self.assertIn("response_length=long is forbidden", action["instruction"])
            self.assertNotIn("canonical_fact_floor", action)
            self.assertNotIn(
                "minItems",
                action["completion_schema"]["properties"]["facts"],
            )
            self.assertEqual(
                1,
                action["completion_schema"]["allOf"][0]["then"]["properties"]
                ["facts"]["minItems"],
            )
            self.assertNotIn("safety ceiling", action["instruction"])

    def test_scale_failure_repairs_planning_without_reopening_context(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            spec = json.loads((project / "presentation_spec.json").read_text(encoding="utf-8"))
            spec["information_density"] = "finance-dense"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec) + "\n", encoding="utf-8"
            )
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "analysis/context_package_contract.json").write_text(
                '{"schema":"catalyst.ppt-context-package-contract.v1","sources":[],"facts":[],"topics":[]}\n',
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "analysis/scale_readiness_report.json").write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "evidence_budget": {
                            "available_usable_facts": 18,
                            "unique_sourced_facts": 15,
                        },
                        "failures": [
                            "P05: density_budget needs at least 8 usable "
                            "quantitative_fact_ids"
                        ],
                    }
                ) + "\n",
                encoding="utf-8",
            )
            failed = {
                "stage": "planning",
                "action": {
                    "kind": "complete-scale-readiness",
                    "argv": ["python", "scale-gate.py"],
                    "read_paths": [str(project / "deck_plan.json")],
                    "input_paths": [],
                    "output_paths": [
                        str(project / "analysis/scale_readiness_report.json")
                    ],
                    "boundary": "deterministic-command",
                },
            }
            with (
                mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                mock.patch.object(
                    WORKFLOW.PROCESS,
                    "run",
                    return_value=mock.Mock(returncode=1, stdout="plan_thin"),
                ),
            ):
                result = WORKFLOW.drive(project)

            action = result["action"]
            self.assertEqual("repair-complete-scale-readiness-input", action["kind"])
            self.assertIn("complete-planning", action["completion_command"])
            self.assertIn(
                "planning_semantic_input.json",
                "\n".join(action["read_paths"]),
            )
            self.assertIn(
                "Fix every declared Planning semantic issue",
                action["instruction"],
            )

    def test_scale_page_underassignment_with_enough_context_facts_repairs_planning(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            (project / "analysis/scale_readiness_report.json").write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "evidence_budget": {
                            "available_usable_facts": 28,
                            "unique_sourced_facts": 15,
                        },
                        "failures": [
                            "P05: supporting_evidence[1] has no usable sourced fact"
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            action = {
                "kind": "complete-scale-readiness",
                "argv": ["python", "scale-gate.py"],
                "read_paths": [str(project / "deck_plan.json")],
                "input_paths": [],
                "output_paths": [
                    str(project / "analysis/scale_readiness_report.json")
                ],
                "boundary": "deterministic-command",
            }

            repair = WORKFLOW.planning_stage().repair_failed_input(
                project,
                "complete-scale-readiness",
                action,
                "a" * 64,
                "scale readiness gate failed",
                WORKFLOW.ENGINE_ENTRY,
            )

            self.assertIsNotNone(repair)
            assert repair is not None
            self.assertEqual("repair-complete-scale-readiness-input", repair["kind"])
            self.assertIn(
                str(project / "analysis/planning_semantic_input.json"),
                repair["read_paths"],
            )
            self.assertNotEqual("complete-context-package", repair["kind"])

    def test_scale_report_distinguishes_available_from_assigned_facts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.write_usable_planning_facts(project, 7)

            report = WORKFLOW.SCALE_READINESS.validate_project(
                project,
                require_storyboard_approval=False,
            )

            self.assertEqual(21, report["evidence_budget"]["available_usable_facts"])
            self.assertLessEqual(
                report["evidence_budget"]["unique_sourced_facts"],
                report["evidence_budget"]["available_usable_facts"],
            )

    def test_scale_is_page_based_not_deck_fact_count_based(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            spec = WORKFLOW.read_object(project / "presentation_spec.json")
            assert spec is not None
            spec["template_adherence"] = "not-applicable"
            WORKFLOW.write_json(project / "presentation_spec.json", spec)
            self.write_usable_planning_facts(project, 5)
            semantic = WORKFLOW.read_object(
                project / "analysis/planning_semantic_input.json"
            )
            assert semantic is not None
            content_index = 0
            for page_index, slide in enumerate(semantic["slides"], start=1):
                if page_index in {1, 12}:
                    continue
                fact_ids = [
                    f"F{((content_index * 4 + offset) % 15) + 1:03d}"
                    for offset in range(4)
                ]
                slide["fact_ids"] = fact_ids
                content_index += 1
            contract = WORKFLOW.PLANNING.canonical_planning_contract(project, semantic)
            usable = {f"F{index:03d}" for index in range(1, 16)}
            compiled_slides = []
            for index, slide in enumerate(contract["slides"], start=1):
                compiled, _structural = WORKFLOW.PROJECT_MANAGER.compile_semantic_slide(
                    slide,
                    index=index,
                    density="standard",
                    usable_fact_ids=usable,
                )
                compiled_slides.append(compiled)
            context_report = project / "analysis/context_package_report.json"
            WORKFLOW.write_json(
                project / "deck_plan.json",
                {
                    "schema_version": 1,
                    "slide_count": 12,
                    "slides": compiled_slides,
                    "source_fingerprints": {
                        "context_package_report": WORKFLOW.sha256(context_report),
                    },
                },
            )
            strategist = contract["strategist"]
            WORKFLOW.write_json(
                project / "analysis/strategist_decision.json",
                {
                    "schema": WORKFLOW.SCALE_READINESS.STRATEGIST_SCHEMA,
                    "directions": [{"id": "D01", "name": "证据优先"}],
                    "selected_direction_id": "D01",
                    "selection_rationale": strategist["selection_rationale"],
                    "section_rhythm": strategist["section_rhythm"],
                    "page_logic": strategist["page_logic"],
                    "visual_language": strategist["visual_language"],
                    "template_mode": "none",
                    "prototype_mapping": [],
                    "source_fingerprints": {
                        key: WORKFLOW.sha256(path)
                        for key, path in WORKFLOW.SCALE_READINESS.scale_input_paths(
                            project
                        ).items()
                        if key in {
                            "presentation_spec",
                            "context_package_report",
                            "facts",
                            "evidence_map",
                            "deck_plan",
                        }
                    },
                },
            )

            with (
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS.CONTEXT_GATE,
                    "validate_package",
                    return_value={"status": "passed"},
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "validate_project_artifact_contract",
                    return_value=([], []),
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "storyboard_report_for_scale",
                    return_value={"status": "passed"},
                ),
            ):
                report = WORKFLOW.SCALE_READINESS.validate_project(
                    project,
                    require_storyboard_approval=False,
                )

            self.assertEqual("passed", report["status"], report["failures"])
            self.assertEqual(10, report["content_pages"])
            self.assertEqual(15, report["evidence_budget"]["available_usable_facts"])
            self.assertEqual(15, report["evidence_budget"]["unique_sourced_facts"])
            self.assertNotIn("minimum_unique_sourced_facts", report["evidence_budget"])

            original_plan = WORKFLOW.read_object(project / "deck_plan.json")
            assert original_plan is not None
            legacy_plan = copy.deepcopy(original_plan)
            legacy_divider = legacy_plan["slides"][5]
            legacy_divider["role"] = "section-divider"
            for field in (
                "primary_evidence",
                "supporting_evidence",
                "content_surface",
                "density_budget",
            ):
                legacy_divider.pop(field, None)
            WORKFLOW.write_json(project / "deck_plan.json", legacy_plan)
            legacy_strategist = WORKFLOW.read_object(
                project / "analysis/strategist_decision.json"
            )
            assert legacy_strategist is not None
            legacy_strategist["source_fingerprints"]["deck_plan"] = WORKFLOW.sha256(
                project / "deck_plan.json"
            )
            WORKFLOW.write_json(
                project / "analysis/strategist_decision.json",
                legacy_strategist,
            )
            with (
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS.CONTEXT_GATE,
                    "validate_package",
                    return_value={"status": "passed"},
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "validate_project_artifact_contract",
                    return_value=([], []),
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "storyboard_report_for_scale",
                    return_value={"status": "passed"},
                ),
            ):
                legacy_report = WORKFLOW.SCALE_READINESS.validate_project(
                    project,
                    require_storyboard_approval=False,
                )

            self.assertEqual("passed", legacy_report["status"], legacy_report["failures"])
            self.assertEqual(9, legacy_report["content_pages"])

            self.write_usable_planning_facts(project, 9)
            thin_plan = copy.deepcopy(original_plan)
            thin_slide = thin_plan["slides"][5]
            thin_slide["supporting_evidence"][1]["fact_ids"] = []
            WORKFLOW.write_json(project / "deck_plan.json", thin_plan)
            thin_strategist = WORKFLOW.read_object(
                project / "analysis/strategist_decision.json"
            )
            assert thin_strategist is not None
            for key, path in WORKFLOW.SCALE_READINESS.scale_input_paths(project).items():
                if key in thin_strategist["source_fingerprints"]:
                    thin_strategist["source_fingerprints"][key] = WORKFLOW.sha256(path)
            WORKFLOW.write_json(
                project / "analysis/strategist_decision.json",
                thin_strategist,
            )
            with (
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS.CONTEXT_GATE,
                    "validate_package",
                    return_value={"status": "passed"},
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "validate_project_artifact_contract",
                    return_value=([], []),
                ),
                mock.patch.object(
                    WORKFLOW.SCALE_READINESS,
                    "storyboard_report_for_scale",
                    return_value={"status": "passed"},
                ),
            ):
                thin_report = WORKFLOW.SCALE_READINESS.validate_project(
                    project,
                    require_storyboard_approval=False,
                )

            self.assertEqual("failed", thin_report["status"])
            self.assertEqual(27, thin_report["evidence_budget"]["available_usable_facts"])
            self.assertTrue(
                any(
                    "P06: supporting_evidence[1] has no usable sourced fact" in failure
                    for failure in thin_report["failures"]
                ),
                thin_report["failures"],
            )

    def test_bounded_research_does_not_compile_an_empty_semantic_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text(
                "# Partial research\n", encoding="utf-8"
            )
            (project / "analysis/context_package_contract.json").write_text(
                '{"sources":[],"facts":[],"topics":[]}\n', encoding="utf-8"
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertEqual("complete-context-package", action["kind"])
            self.assertEqual([], action["argv"])
            self.assertIn("semantic_input_issues", action)

    def test_bounded_context_repair_keeps_attempt_outputs_out_of_its_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            route_root = project / "analysis/context-orchestration"
            route_root.mkdir(parents=True, exist_ok=True)
            (route_root / "context_route_plan.json").write_text(
                '{"route":"bounded-research","selected_tasks":[]}\n',
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                '{"questions":[{"question_id":"Q01","question":"核验增长"}]}\n',
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                '{"required_topics":[{"topic_id":"T01","topic":"增长"}],"gaps":[]}\n',
                encoding="utf-8",
            )
            completion = {
                "sources": [
                    {
                        "source_key": "official",
                        "title": "Official",
                        "url_or_file": "https://example.com",
                    }
                ],
                "facts": [
                    {
                        "fact_key": "growth",
                        "claim": "2024年收入增长10%。",
                        "status": "verified",
                        "fact_type": "researched",
                        "evidence": [
                            {
                                "source_key": "official",
                                "locator": "p1",
                                "supports": "2024 revenue grew 10%.",
                            }
                        ],
                    }
                ],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_keys": ["growth"],
                    }
                ],
            }
            semantic_digest = hashlib.sha256(
                json.dumps(
                    completion,
                    ensure_ascii=False,
                    sort_keys=True,
                    separators=(",", ":"),
                ).encode("utf-8")
            ).hexdigest()
            prior_completion = (
                project
                / "analysis"
                / f"semantic-completion.complete-context-package.{'a' * 64}.json"
            )
            prior_completion.write_text(
                json.dumps(completion) + "\n", encoding="utf-8"
            )
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        **completion,
                        "semantic_completion_sha256": semantic_digest,
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            action = WORKFLOW.advance(project)["action"]

            self.assertNotIn(str(prior_completion.resolve()), action["read_paths"])
            self.assertNotIn(
                str(project / "analysis/context_package_contract.json"),
                action["read_paths"],
            )
            self.assertNotIn(str(project / "research_manuscript.md"), action["read_paths"])
            self.assertNotEqual(str(prior_completion), action["completion_file"])
            self.assertEqual([action["completion_file"]], action["input_paths"])
            self.assertFalse(
                any(item.startswith("topics[0]") for item in action["semantic_input_issues"]),
                action["semantic_input_issues"],
            )
            self.assertIn("Do not use web operations", action["instruction"])

    def test_dispatch_payload_tampering_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            initial = WORKFLOW.advance(project)
            dispatch_path = Path(
                str(initial["dispatches"][0]["work_item"]["dispatch_path"])
            )
            dispatch_path.write_text("{}\n", encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "dispatch payload is missing or stale"):
                WORKFLOW.advance(project)

    def test_candidate_ready_frees_one_slot_and_allocates_next_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=8)
            initial = WORKFLOW.advance(project)
            first = initial["dispatches"][0]
            identifier = str(first["candidate_id"])
            output = project / str(first["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(project, output, identifier),
            ):
                ready = WORKFLOW.mark_candidate_ready(project, identifier)
            self.assertEqual("ready", ready["status"])
            refill = ready["refill"]
            self.assertEqual("workflow-drive-after-refill-offer", refill["resume"])
            new_dispatch = refill["new_dispatch"]
            self.assertEqual("P08", new_dispatch["page"])
            state = json.loads(
                (project / "analysis/workflow_state.json").read_text(encoding="utf-8")
            )
            active = [
                item
                for item in state["candidates"].values()
                if item["status"] in {"work-ready", "repair-ready", "in-flight", "validating"}
            ]
            self.assertEqual(6, len(active))

            next_wave = WORKFLOW.advance(project)
            repeated = next(
                item for item in next_wave["dispatches"] if item["page"] == "P08"
            )
            self.assertEqual(new_dispatch["candidate_id"], repeated["candidate_id"])
            self.assertEqual(
                new_dispatch["work_item"]["dispatch_sha256"],
                repeated["work_item"]["dispatch_sha256"],
            )
            concurrent = next_wave["action"]["concurrent_main_action"]
            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])

    def test_candidate_work_can_complete_without_host_lifecycle_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            candidate = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P02"
            )
            output = project / candidate["output_path"]
            output.write_text("<svg/>\n", encoding="utf-8")

            identifier = str(candidate["candidate_id"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(project, output, identifier),
            ):
                result = WORKFLOW.mark_candidate_ready(project, identifier)
            self.assertEqual("ready", result["status"])
            assert_domain_action(self, result)

    def test_refill_allocation_failure_surfaces_after_candidate_ready_commit(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=8)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "synthetic refill failure"):
                with (
                    mock.patch.object(
                        WORKFLOW.AUTHORING,
                        "check_candidate_source",
                        return_value=candidate_check_result(project, output, identifier),
                    ),
                    mock.patch.object(
                        WORKFLOW.AUTHORING_STAGE_RUNTIME,
                        "allocate_candidates",
                        side_effect=RuntimeError("synthetic refill failure"),
                    ),
                ):
                    WORKFLOW.mark_candidate_ready(project, identifier)

            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertEqual("ready", state["candidates"][identifier]["status"])
            self.assertEqual(
                "candidate-ready",
                state["pages"][str(candidate["page"])]["status"],
            )

    def test_refill_projection_failure_surfaces_after_persisting_work_ready(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=8)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "synthetic projection failure"):
                with (
                    mock.patch.object(
                        WORKFLOW.AUTHORING,
                        "check_candidate_source",
                        return_value=candidate_check_result(project, output, identifier),
                    ),
                    mock.patch.object(
                        WORKFLOW.AUTHORING_STAGE_RUNTIME,
                        "candidate_work_ready",
                        side_effect=RuntimeError("synthetic projection failure"),
                    ),
                ):
                    WORKFLOW.mark_candidate_ready(project, identifier)

            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertEqual("ready", state["candidates"][identifier]["status"])
            refill = next(
                item
                for item in state["candidates"].values()
                if item["page"] == "P08"
            )
            self.assertEqual("work-ready", refill["status"])
            resumed = WORKFLOW.advance(project)
            self.assertIn(
                refill["candidate_id"],
                {item["candidate_id"] for item in resumed["dispatches"]},
            )

    def test_fresh_refill_survives_final_state_write_failure_without_dispatch_rewrite(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=8)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            original_write_json = WORKFLOW.write_json
            state_writes = 0

            def fail_final_state_write(path: Path, payload: object) -> None:
                nonlocal state_writes
                if path == WORKFLOW.state_path(project):
                    state_writes += 1
                    if state_writes == 4:
                        raise RuntimeError("synthetic final state write failure")
                original_write_json(path, payload)

            with self.assertRaisesRegex(RuntimeError, "synthetic final state write failure"):
                with (
                    mock.patch.object(
                        WORKFLOW.AUTHORING,
                        "check_candidate_source",
                        return_value=candidate_check_result(project, output, identifier),
                    ),
                    mock.patch.object(
                        WORKFLOW,
                        "write_json",
                        side_effect=fail_final_state_write,
                    ),
                ):
                    WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual(4, state_writes)
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            refill = next(
                item
                for item in state["candidates"].values()
                if item["page"] == "P08"
            )
            dispatch = project / str(refill["dispatch_path"])
            before = dispatch.read_bytes()
            self.assertEqual(
                "preserve-approved-task-scope",
                json.loads(before)["runtime_rebind_contract"],
            )

            resumed = WORKFLOW.advance(project)

            repeated = next(item for item in resumed["dispatches"] if item["page"] == "P08")
            self.assertEqual(refill["candidate_id"], repeated["candidate_id"])
            self.assertEqual(
                refill["dispatch_sha256"],
                repeated["work_item"]["dispatch_sha256"],
            )
            self.assertEqual(before, dispatch.read_bytes())

    def test_stale_ready_candidate_respects_capacity_before_revalidation_claim(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=8)
            initial = WORKFLOW.advance(project)["dispatches"]
            first, releasing = initial[0], initial[1]
            instruction = str(candidate_dispatch(first)["instruction"])
            self.assertIn("execute launcher.start_command", instruction)
            self.assertIn("Continue only when", instruction)
            first_id = str(first["candidate_id"])
            first_output = project / str(first["output_path"])
            WORKFLOW.mark_candidate_work_started(project, first_id)
            first_output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(project, first_output, first_id),
            ):
                ready = WORKFLOW.mark_candidate_ready(project, first_id)
            self.assertEqual("P08", ready["refill"]["new_dispatch"]["page"])
            first_output.write_text("<svg><g/></svg>\n", encoding="utf-8")

            full = WORKFLOW.mark_candidate_work_started(project, first_id)

            self.assertFalse(full["accepted"])
            self.assertEqual("candidate-capacity-full", full["reason"])
            self.assertNotIn("idempotent", full)
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertEqual("ready", state["candidates"][first_id]["status"])
            active_statuses = {"work-ready", "repair-ready", "in-flight", "validating"}
            self.assertEqual(
                6,
                sum(
                    item["status"] in active_statuses
                    for item in state["candidates"].values()
                ),
            )

            releasing_id = str(releasing["candidate_id"])
            releasing_output = project / str(releasing["output_path"])
            WORKFLOW.mark_candidate_work_started(project, releasing_id)
            releasing_output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(
                    project,
                    releasing_output,
                    releasing_id,
                ),
            ):
                WORKFLOW.mark_candidate_ready(project, releasing_id)

            accepted = WORKFLOW.mark_candidate_work_started(project, first_id)

            self.assertTrue(accepted["accepted"])
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertEqual("in-flight", state["candidates"][first_id]["status"])
            self.assertLessEqual(
                sum(
                    item["status"] in active_statuses
                    for item in state["candidates"].values()
                ),
                6,
            )

    def test_twelve_page_refills_allocate_exactly_p08_through_p12(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            initial = WORKFLOW.advance(project)["dispatches"]
            refills: list[dict[str, object]] = []
            for candidate in initial[:5]:
                identifier = str(candidate["candidate_id"])
                output = project / str(candidate["output_path"])
                WORKFLOW.mark_candidate_work_started(project, identifier)
                output.write_text("<svg/>\n", encoding="utf-8")
                with mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "check_candidate_source",
                    return_value=candidate_check_result(project, output, identifier),
                ):
                    result = WORKFLOW.mark_candidate_ready(project, identifier)
                self.assertEqual("ready", result["status"])
                refills.append(result["refill"]["new_dispatch"])

            self.assertEqual(
                ["P08", "P09", "P10", "P11", "P12"],
                [item["page"] for item in refills],
            )
            self.assertEqual(5, len({item["candidate_id"] for item in refills}))
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertTrue(
                any(item["page"] == "P12" for item in state["candidates"].values())
            )
            self.assertLessEqual(
                sum(
                    item["status"]
                    in {"work-ready", "repair-ready", "in-flight", "validating"}
                    for item in state["candidates"].values()
                ),
                6,
            )

    def test_candidate_work_item_has_no_host_lifecycle_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            item = WORKFLOW.advance(project)["dispatches"][0]

            self.assertEqual(
                {
                    "candidate_id",
                    "page",
                    "output_path",
                    "work_mode",
                    "work_item",
                },
                set(item),
            )
            self.assertEqual(
                {"dispatch_path", "dispatch_sha256"},
                set(item["work_item"]),
            )
            assert_domain_action(self, item)

    def test_candidate_worker_must_claim_before_ready(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
            ) as validate:
                with self.assertRaisesRegex(RuntimeError, "must be in-flight"):
                    WORKFLOW.mark_candidate_ready(project, identifier)

            validate.assert_not_called()

    def test_candidate_start_accepts_only_the_first_worker(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])

            first = WORKFLOW.mark_candidate_work_started(project, identifier)
            duplicate = WORKFLOW.mark_candidate_work_started(project, identifier)

            self.assertTrue(first["accepted"])
            self.assertFalse(duplicate["accepted"])
            self.assertTrue(duplicate["idempotent"])




    def test_reconcile_marks_ready_candidate_integrated_after_page_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            state = WORKFLOW.load_state(project, create=False)
            state["candidates"][identifier]["status"] = "ready"
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)
            self.write_trusted_page_receipt(project, "P01")
            self.write_trusted_page_receipt(
                project,
                page,
                candidate_source=project / str(candidate["output_path"]),
            )

            WORKFLOW.reconcile(project, state)

            integrated = state["candidates"][identifier]
            self.assertEqual("integrated", integrated["status"])
            self.assertIsInstance(integrated["integrated_at_ns"], int)
            self.assertEqual("completed", state["pages"][page]["status"])

    def test_ready_candidate_tampering_requires_a_new_worker_claim(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / candidate["output_path"]
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )
            passed = {"status": "passed", "failures": []}
            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value=passed,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value=passed,
                ),
            ):
                self.assertEqual(
                    "ready",
                    WORKFLOW.mark_candidate_ready(project, identifier)["status"],
                )
                with mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "check_candidate_source",
                    side_effect=AssertionError("roster must not rerun mechanical gates"),
                ):
                    roster = WORKFLOW.AUTHORING.candidate_source_roster(
                        project,
                        str(candidate["page"]),
                    )
                self.assertEqual(identifier, roster[0]["candidate_id"])

                duplicate = WORKFLOW.mark_candidate_ready(project, identifier)
                self.assertEqual("ready", duplicate["status"])
                self.assertFalse(duplicate["accepted"])
                self.assertTrue(duplicate["idempotent"])

                output.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><g/></svg>\n',
                    encoding="utf-8",
                )
                with self.assertRaisesRegex(RuntimeError, "changed after workflow validation"):
                    WORKFLOW.AUTHORING.candidate_source_roster(
                        project,
                        str(candidate["page"]),
                    )
                with self.assertRaisesRegex(
                    RuntimeError,
                    "changed after ready.*candidate-work-started",
                ):
                    WORKFLOW.mark_candidate_ready(project, identifier)
                restarted = WORKFLOW.mark_candidate_work_started(project, identifier)
                self.assertTrue(restarted["accepted"])
                self.assertEqual(
                    "ready",
                    WORKFLOW.mark_candidate_ready(project, identifier)["status"],
                )
                self.assertEqual(
                    identifier,
                    WORKFLOW.AUTHORING.candidate_source_roster(
                        project,
                        str(candidate["page"]),
                    )[0]["candidate_id"],
                )


    def test_failed_check_for_ready_candidate_is_a_state_conflict_not_a_repair_entry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            output = project / candidate["output_path"]
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )
            passed = {"status": "passed", "failures": []}
            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value=passed,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value=passed,
                ),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)

            check_path = output.with_name(f"{page}.candidate-check.json")
            check = json.loads(check_path.read_text(encoding="utf-8"))
            check["status"] = "failed"
            check["failures"] = ["quality: inherited structure mismatch"]
            WORKFLOW.write_json(check_path, check)

            with self.assertRaisesRegex(
                RuntimeError,
                rf"candidate check conflicts with ready workflow state: {identifier}.*do not repair or adopt",
            ):
                WORKFLOW.AUTHORING.candidate_source_roster(project, page)





    def test_advance_exposes_one_action_contract_and_non_polling_wait(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)

            result = WORKFLOW.advance(project)

            action = result["action"]
            self.assertEqual("run-authoring-wave", result["next_action"])
            self.assertEqual("author-main-page", action["kind"])
            self.assertEqual("P01", action["page"])
            self.assertEqual([], result["dispatches"])
            self.assertEqual("deterministic-command", action["boundary"])
            self.assertIn("get_goal", action["forbidden"])
            self.assertIn("file-polling", action["forbidden"])
            assert_domain_action(self, action)

    def test_p01_is_released_after_candidate_work_is_started(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)

            self.assertEqual(0, initial["candidate_queue_remaining"])
            self.assertEqual([], initial["undispatched_candidate_pages"])
            self.assertFalse(initial["action"]["requires_user_confirmation"])
            self.assertNotIn("main_action", initial)
            self.assertNotIn("resource_policy", initial)
            self.assertNotIn("engine_argv_prefix", initial)
            concurrent = initial["action"]["concurrent_main_action"]
            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])
            self.assertEqual(3, len(initial["dispatches"]))
            for item in initial["dispatches"]:
                started = WORKFLOW.mark_candidate_work_started(
                    project,
                    str(item["candidate_id"]),
                )
                self.assertEqual("in-flight", started["status"])
            authoring = WORKFLOW.advance(project)

            self.assertEqual([], authoring["dispatches"])
            self.assertEqual("run-authoring-wave", authoring["next_action"])
            self.assertEqual("author-main-page", authoring["action"]["kind"])
            self.assertEqual("P01", authoring["action"]["page"])

    def test_p01_starts_after_first_candidate_wave_without_waiting_for_refills(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=10)
            initial = WORKFLOW.advance(project)

            self.assertEqual(6, len(initial["dispatches"]))
            self.assertEqual(3, initial["candidate_queue_remaining"])
            self.assertEqual(3, len(initial["undispatched_candidate_pages"]))
            self.assertNotIn("main_action", initial)
            concurrent = initial["action"]["concurrent_main_action"]
            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])
            self.assertFalse(initial["action"]["requires_user_confirmation"])
            self.assertEqual(
                {
                    "kind": "execute-or-delegate-domain-work",
                    "resume": "workflow-drive-after-completion",
                    "must_continue_without_user_wakeup": True,
                    "completion_policy": "earliest-finished",
                    "priority": "dispatch-then-continue-main",
                    "authorization_scope": "approved-storyboard",
                },
                initial["action"]["continuation"],
            )

            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(
                    project,
                    str(item["candidate_id"]),
                )

            authoring = WORKFLOW.advance(project)

            self.assertEqual([], authoring["dispatches"])
            self.assertEqual("author-main-page", authoring["action"]["kind"])
            self.assertEqual("P01", authoring["action"]["page"])
            self.assertEqual(3, authoring["candidate_queue_remaining"])
            self.assertEqual("run-authoring-wave", authoring["next_action"])

    def test_p01_continues_after_begin_while_candidate_starts_are_pending(self) -> None:
        # Zero starts models successful offers whose workers have not yet
        # acknowledged; three starts reproduces task-000042's partial first wave.
        for started_count in (0, 3):
            with (
                self.subTest(started_count=started_count),
                tempfile.TemporaryDirectory() as raw,
                mock.patch.object(WORKFLOW, "sync_create_timing"),
            ):
                project = self.prepare_project(Path(raw) / "project", slides=12)
                initial = WORKFLOW.advance(project)
                self.assertEqual(6, len(initial["dispatches"]))
                for item in initial["dispatches"][:started_count]:
                    WORKFLOW.mark_candidate_work_started(project, str(item["candidate_id"]))
                WORKFLOW.AUTHORING.begin(project, "P01")

                expected_ids = {
                    item["candidate_id"] for item in initial["dispatches"][started_count:]
                }
                for _ in range(2):
                    pending = WORKFLOW.advance(project)
                    self.assertEqual(expected_ids, {item["candidate_id"] for item in pending["dispatches"]})
                    action = pending["action"]
                    concurrent = action["concurrent_main_action"]
                    self.assertEqual("continue-main", concurrent["kind"])
                    projected = WORKFLOW._advance_current_main(project)
                    author = projected["action"]
                    self.assertEqual("author-page-content", author["kind"])
                    self.assertEqual([str(project / "svg_output/P01.svg")], author["input_paths"])
                    self.assertEqual("continue-main", author["completion_command"][-1])
                    assert_domain_action(self, action)

                svg = project / "svg_output/P01.svg"
                svg.parent.mkdir(parents=True, exist_ok=True)
                svg.write_text("<svg/>\n", encoding="utf-8")
                pending = WORKFLOW.advance(project)
                self.assertEqual(
                    "continue-main",
                    pending["action"]["concurrent_main_action"]["kind"],
                )
                projected = WORKFLOW._advance_current_main(project)
                submit = projected["action"]
                self.assertEqual("P01", submit["page"])
                self.assertEqual("submit-authored-page", submit["kind"])
                self.assertEqual("submit", submit["argv"][-1])

                # The exception ends at formal completion, not at begin or an SVG write.
                self.write_trusted_page_receipt(project, "P01")
                pending = WORKFLOW.advance(project)
                self.assertNotIn("concurrent_main_action", pending["action"])
                self.assertEqual(expected_ids, {item["candidate_id"] for item in pending["dispatches"]})

    def test_candidate_dispatch_wraps_each_p01_continuation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            for kind in (
                "author-main-page", "author-page-content", "submit-authored-page",
                "resume-submit", "complete-reviewed-page",
            ):
                with self.subTest(kind=kind):
                    main_action = {"kind": kind, "page": "P01", "argv": ["existing-command"]}
                    action = WORKFLOW.authoring_stage().action_contract(
                        project,
                        {"dispatches": [{"output_path": "candidate.svg"}], "main_action": main_action},
                    )
                    concurrent = action["concurrent_main_action"]
                    self.assertEqual("continue-main", concurrent["kind"])
                    self.assertEqual("P01", concurrent["page"])
                    self.assertEqual("deterministic-command", concurrent["boundary"])
                    self.assertEqual("continue-main", concurrent["argv"][-1])
                    self.assertNotEqual(main_action["argv"], concurrent["argv"])
                    self.assertEqual("dispatch-then-continue-main", action["continuation"]["priority"])
                    assert_domain_action(self, action)

    def test_continue_main_routes_nested_command_failure_through_recovery(self) -> None:
        with (
            tempfile.TemporaryDirectory() as raw,
            mock.patch.object(WORKFLOW, "sync_create_timing"),
        ):
            project = self.prepare_project(Path(raw) / "project", slides=12)
            WORKFLOW.advance(project)
            WORKFLOW.AUTHORING.begin(project, "P01")
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True, exist_ok=True)
            svg.write_text("<svg/>\n", encoding="utf-8")

            with mock.patch.object(
                WORKFLOW.PROCESS,
                "run",
                return_value=mock.Mock(returncode=1, stdout="simulated render failure"),
            ) as process:
                result = WORKFLOW.continue_main(project)

            self.assertEqual(1, process.call_count)
            self.assertEqual(
                [{"kind": "submit-authored-page", "returncode": 1}],
                result["deterministic_drive"]["executed"],
            )
            self.assertEqual("command-failed", result["deterministic_drive"]["status"])
            self.assertEqual("recover-deterministic-command", result["action"]["kind"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("submit-authored-page", receipt["action_kind"])

    def test_dispatch_exposes_only_recovery_aware_p01_entry(self) -> None:
        with (
            tempfile.TemporaryDirectory() as raw,
            mock.patch.object(WORKFLOW, "sync_create_timing"),
        ):
            project = self.prepare_project(Path(raw) / "project", slides=12)
            initial = WORKFLOW.advance(project)
            concurrent = initial["action"]["concurrent_main_action"]

            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])
            self.assertEqual("deterministic-command", concurrent["boundary"])
            self.assertEqual(
                [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "continue-main",
                ],
                concurrent["argv"],
            )
            assert_domain_action(self, initial["action"])

            WORKFLOW.AUTHORING.begin(project, "P01")
            continued = WORKFLOW.continue_main(project)
            self.assertEqual("author-page-content", continued["action"]["kind"])
            self.assertEqual("model-input", continued["action"]["boundary"])
            self.assertEqual(concurrent["argv"], continued["action"]["completion_command"])
            self.assertNotIn("main_action", continued)

    def test_continue_main_rewrites_completion_after_all_workers_start(self) -> None:
        with (
            tempfile.TemporaryDirectory() as raw,
            mock.patch.object(WORKFLOW, "sync_create_timing"),
        ):
            project = self.prepare_project(Path(raw) / "project", slides=12)
            initial = WORKFLOW.advance(project)
            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(project, str(item["candidate_id"]))
            WORKFLOW.AUTHORING.begin(project, "P01")

            continued = WORKFLOW.continue_main(project)

            self.assertEqual("author-page-content", continued["action"]["kind"])
            self.assertEqual(
                [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "continue-main",
                ],
                continued["action"]["completion_command"],
            )
            self.assertNotIn("main_action", continued)

    def test_ordinary_drive_keeps_p01_completion_recovery_aware(self) -> None:
        with (
            tempfile.TemporaryDirectory() as raw,
            mock.patch.object(WORKFLOW, "sync_create_timing"),
        ):
            project = self.prepare_project(Path(raw) / "project", slides=12)
            initial = WORKFLOW.advance(project)
            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(project, str(item["candidate_id"]))
            WORKFLOW.AUTHORING.begin(project, "P01")

            continued = WORKFLOW.drive(project)

            self.assertEqual("author-page-content", continued["action"]["kind"])
            self.assertEqual(
                [
                    sys.executable,
                    str(WORKFLOW.ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "continue-main",
                ],
                continued["action"]["completion_command"],
            )
            self.assertNotIn("main_action", continued)

    def test_refill_does_not_hide_unfinished_p01(self) -> None:
        with (
            tempfile.TemporaryDirectory() as raw,
            mock.patch.object(WORKFLOW, "sync_create_timing"),
        ):
            project = self.prepare_project(Path(raw) / "project", slides=12)
            initial = WORKFLOW.advance(project)
            WORKFLOW.AUTHORING.begin(project, "P01")
            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(project, str(item["candidate_id"]))
            self.assertEqual("author-page-content", WORKFLOW.advance(project)["action"]["kind"])

            candidate = initial["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(project, output, identifier),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)

            refill = WORKFLOW.advance(project)
            self.assertEqual(["P08"], [item["page"] for item in refill["dispatches"]])
            self.assertEqual("P01", refill["action"]["concurrent_main_action"]["page"])
            self.assertEqual("continue-main", refill["action"]["concurrent_main_action"]["kind"])
            instruction = refill["action"]["instruction"]
            self.assertIn("the host explicitly returns capacity-full or no unoffered dispatch remains", instruction)
            self.assertIn("Begin is not completion", instruction)
            self.assertIn("retry it before newer refill offers", instruction)
            assert_domain_action(self, refill["action"])

    def test_refill_start_race_does_not_block_ready_page_render_and_review(self) -> None:
        # Prior stages and quality reports are fixtures; integration, rendering,
        # journal, review and candidate ownership execute their real code.
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            candidates = self.prepare_ready_authoring_prefix(project, pages=("P02",))
            self.assertEqual([f"P{i:02d}" for i in range(2, 8)], list(candidates))
            identifier = str(candidates["P02"]["candidate_id"])
            refill = WORKFLOW.advance(project)["dispatches"]
            self.assertEqual(["P08"], [x["page"] for x in refill])
            refill_id = refill[0]["candidate_id"]
            executed = []

            def execute(argv: list[str], **_kwargs: object) -> mock.Mock:
                self.assertEqual("candidate-integrate", argv[4])
                self.assertEqual(identifier, argv[5])
                executed.append(argv[5])
                integrated = WORKFLOW.integrate_candidate(project, identifier)
                self.assertEqual("review-ready", integrated["status"])
                return mock.Mock(returncode=0, output_tail="P02 integrated")

            with (
                mock.patch.object(WORKFLOW, "prepare_authoritative_inputs", side_effect=self.prepare_authoritative_fixture),
                mock.patch.object(WORKFLOW.AUTHORING, "require_first_page_gate", return_value=project / "analysis/page-authoring/P01.precomplete-quality.json"),
                mock.patch.object(WORKFLOW.AUTHORING, "require_precomplete_reports", side_effect=self.precomplete_fixture),
                mock.patch.object(WORKFLOW.WORKFLOW_DRIVER.executor, "run", side_effect=execute),
            ):
                for _ in range(2):
                    launch = WORKFLOW.drive(project)
                    self.assertEqual([refill_id], [x["candidate_id"] for x in launch["dispatches"]])
                    self.assertEqual("P02", launch["action"]["concurrent_main_action"]["page"])
                    self.assertFalse((project / "svg_output/P02.svg").exists())
                review = WORKFLOW.continue_main(project)
                self.assertEqual("review-authored-page", review["action"]["kind"])
                self.assertEqual("P02", review["action"]["page"])
                render = Path(review["action"]["review_surface"])
                self.assertEqual(b"\x89PNG\r\n\x1a\n", render.read_bytes()[:8])
                self.assertEqual(WORKFLOW.sha256(render), review["action"]["review_surface_sha256"])
                # Repeated continuation remains at visual review, never integrates twice.
                self.assertEqual("review-authored-page", WORKFLOW.continue_main(project)["action"]["kind"])
                self.assertEqual([identifier], executed)
                self.assertFalse((project / "svg_output/P03.svg").exists())
                completed = WORKFLOW.AUTHORING.review_decision(project, "P02", decision="pass")
                self.assertEqual("completed", completed["status"])
                pending = WORKFLOW.drive(project)
                self.assertNotIn("concurrent_main_action", pending["action"])
                first_start = WORKFLOW.mark_candidate_work_started(project, refill_id)
                duplicate_start = WORKFLOW.mark_candidate_work_started(project, refill_id)
                self.assertTrue(first_start["accepted"])
                self.assertFalse(duplicate_start["accepted"])
                self.assertTrue(duplicate_start["idempotent"])
                self.assertEqual("complete-active-candidate-work", WORKFLOW.drive(project)["action"]["kind"])
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("completed", state["pages"]["P02"]["status"])
            self.assertEqual("integrated", state["candidates"][identifier]["status"])
            for item in list(candidates.values())[1:]:
                self.assertEqual("in-flight", state["candidates"][item["candidate_id"]]["status"])
            self.assertFalse((project / "svg_output/P03.svg").exists())
            self.assertEqual(
                ["context", "scaffold", "author", "render", "review", "complete"],
                [x["stage"] for x in WORKFLOW.AUTHORING.EXECUTION_JOURNAL.page_events(project, "P02")],
            )

    def test_drive_waits_when_all_candidate_slots_are_in_flight(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(
                    project,
                    str(item["candidate_id"]),
                )
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            self.write_trusted_page_receipt(project, "P01")

            with (
                mock.patch.object(WORKFLOW.PROCESS, "run") as run,
            ):
                result = WORKFLOW.drive(project)

            run.assert_not_called()
            self.assertEqual("ready", result["status"], result)
            self.assertEqual(
                "complete-active-candidate-work",
                result["next_action"],
            )
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertEqual(
                "complete-active-candidate-work",
                result["action"]["kind"],
            )
            self.assertEqual(
                "release-and-refill-before-main",
                result["action"]["continuation"]["priority"],
            )
            self.assertEqual(
                "approved-storyboard",
                result["action"]["continuation"]["authorization_scope"],
            )
            self.assertNotIn("resource_policy", result)
            self.assertNotIn("engine_argv_prefix", result)
            instruction = result["action"]["instruction"]
            self.assertIn("Call wait_agent now", instruction)
            self.assertIn(
                "wait_agent -> close_agent -> optional spawn_agent(refill) -> workflow drive",
                instruction,
            )
            for forbidden in ("cat", "test", "true", "quality-contract reads"):
                self.assertIn(forbidden, instruction)
            self.assertEqual(
                "agent-boundary",
                result["deterministic_drive"]["status"],
            )
            self.assertEqual([], result["deterministic_drive"]["executed"])

    def test_cover_only_diversity_is_a_normal_authoritative_input_transition(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover", "title": "封面"},
                            {"slide_number": 2, "role": "content", "title": "正文"},
                            {"slide_number": 3, "role": "content", "title": "证据"},
                            {"slide_number": 4, "role": "content", "title": "结论"},
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True, exist_ok=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'width="1280" height="720" viewBox="0 0 1280 720">'
                '<text id="pptx-title-P01" x="100" y="120">封面</text>'
                "</svg>\n",
                encoding="utf-8",
            )
            scaffold_script = project / "fake_page_scaffold.py"
            scaffold_script.write_text(
                "from pathlib import Path\n"
                "import sys\n"
                "project = Path(sys.argv[1])\n"
                "page = sys.argv[2]\n"
                "target = project / 'analysis' / 'layout-geometry' / f'{page}.scaffold.json'\n"
                "target.parent.mkdir(parents=True, exist_ok=True)\n"
                "target.write_text('{}\\n', encoding='utf-8')\n",
                encoding="utf-8",
            )

            with mock.patch.object(
                WORKFLOW,
                "PAGE_SCAFFOLD_SCRIPT",
                scaffold_script,
            ):
                result = WORKFLOW.prepare_authoritative_inputs(project, "P02")

            report = WORKFLOW.read_object(
                project / "analysis/layout-diversity/P01.report.json"
            )
            self.assertEqual("authoritative", result["kind"])
            self.assertEqual("P02", result["page"])
            self.assertEqual("not-applicable", report["status"])
            self.assertEqual("await-first-content-page", report["next_state"])
            self.assertEqual([], report["failures"])

    def test_in_flight_candidate_streams_into_integration_without_redispatch(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            initial = WORKFLOW.advance(project)
            for item in initial["dispatches"]:
                WORKFLOW.mark_candidate_work_started(
                    project,
                    str(item["candidate_id"]),
                )
            first = next(
                item for item in initial["dispatches"] if item["page"] == "P02"
            )
            remaining = [item for item in initial["dispatches"] if item is not first]
            output = project / str(first["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=candidate_check_result(
                    project,
                    output,
                    str(first["candidate_id"]),
                ),
            ):
                WORKFLOW.mark_candidate_ready(project, str(first["candidate_id"]))
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            self.write_trusted_page_receipt(project, "P01")
            (project / "analysis/content_density_first_content_report.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.content-density-report.v1",
                        "status": "not-applicable",
                        "page": "P01",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            with (
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    return_value={
                        "page": str(first["page"]),
                        "kind": "authoritative",
                        "page_context": str(
                            project
                            / f"analysis/page-context/{first['page']}.usage.json"
                        ),
                        "page_scaffold": str(
                            project
                            / f"analysis/layout-geometry/{first['page']}.scaffold.json"
                        ),
                    },
                ),
            ):
                streamed = WORKFLOW.advance(project)

            self.assertEqual([], streamed["dispatches"])
            self.assertEqual("integrate-candidate", streamed["action"]["kind"])
            self.assertEqual(first["page"], streamed["action"]["page"])
            state = json.loads(
                (project / "analysis/workflow_state.json").read_text(encoding="utf-8")
            )
            self.assertTrue(
                all(
                    state["candidates"][str(item["candidate_id"])]["status"]
                    == "in-flight"
                    for item in remaining
                )
            )

    def test_drive_rebinds_formally_reclaimed_p02_candidate_in_the_existing_lease(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            initial = WORKFLOW.advance(project)
            candidate = next(
                item for item in initial["dispatches"] if item["page"] == "P02"
            )
            for item in initial["dispatches"]:
                if item["page"] != "P02":
                    WORKFLOW.mark_candidate_work_started(
                        project, str(item["candidate_id"])
                    )
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )
            old_record, old_report = candidate_check_result(
                project,
                output,
                identifier,
            )
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=(old_record, old_report),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)

            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True, exist_ok=True)
            (project / "svg_output").mkdir(parents=True, exist_ok=True)
            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )
            self.write_trusted_page_receipt(project, "P01")
            (project / "analysis/layout-geometry/P02.scaffold.json").write_text(
                '{}\n', encoding="utf-8"
            )
            WORKFLOW.write_json(
                project / "analysis/content_density_first_content_report.json",
                {
                    "schema": "catalyst.content-density-report.v1",
                    "status": "not-applicable",
                    "page": "P01",
                },
            )
            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_first_page_gate",
                    return_value=project / "analysis/page-authoring/P01.precomplete-quality.json",
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "candidate_source_roster",
                    return_value=[old_record],
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.EXECUTION_JOURNAL,
                    "append_events",
                    return_value=None,
                ),
            ):
                WORKFLOW.AUTHORING.begin(project, "P02")

            output.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<rect x="40" y="40" width="120" height="80"/></svg>\n',
                encoding="utf-8",
            )
            new_record, new_report = candidate_check_result(
                project,
                output,
                identifier,
            )
            new_report["inputs"] = WORKFLOW.AUTHORING.candidate_check_inputs(
                project,
                new_record,
            )
            with self.assertRaisesRegex(
                RuntimeError,
                "changed after ready.*candidate-work-started",
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)
            restarted = WORKFLOW.mark_candidate_work_started(project, identifier)
            self.assertTrue(restarted["accepted"])
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=(new_record, new_report),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)
            WORKFLOW.write_json(
                output.with_name("P02.candidate-check.json"),
                new_report,
            )

            def render(_project: Path, page: str, *, backend: str) -> Path:
                self.assertEqual("engine", backend)
                path = _project / "analysis/renders" / f"{page}.png"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"render")
                return path

            def execute(argv: list[str], **_kwargs: object) -> object:
                current_kind = WORKFLOW.advance(project)["action"]["kind"]
                if argv[4] == "candidate-integrate":
                    self.assertEqual("integrate-candidate", current_kind)
                    submitted = WORKFLOW.integrate_candidate(
                        project,
                        argv[5],
                        render_backend="engine",
                    )
                    self.assertEqual("review-ready", submitted["status"])
                    return mock.Mock(returncode=0, output_tail="P02 integrated")
                self.assertEqual("review-authored-page", current_kind)
                completed = WORKFLOW.AUTHORING.review_decision(
                    project,
                    "P02",
                    decision="pass",
                )
                self.assertEqual("completed", completed["status"])
                return mock.Mock(returncode=0, output_tail="P02 completed")

            journal: list[dict[str, str]] = [
                {"stage": "context"},
                {"stage": "scaffold"},
            ]

            def append_journal(
                _project: Path,
                page: str,
                events: list[tuple[str, Path]],
            ) -> None:
                self.assertEqual("P02", page)
                for stage, artifact in events:
                    journal.append(
                        {
                            "stage": stage,
                            "artifact": str(artifact.relative_to(project)),
                            "sha256": WORKFLOW.sha256(artifact),
                        }
                    )

            def journal_events(_project: Path, page: str) -> list[dict[str, str]]:
                self.assertEqual("P02", page)
                return list(journal)

            with (
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    return_value={
                        "page": "P02",
                        "kind": "authoritative",
                        "page_context": str(project / "analysis/page-context/P02.usage.json"),
                        "page_scaffold": str(project / "analysis/layout-geometry/P02.scaffold.json"),
                    },
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_first_page_gate",
                    return_value=project / "analysis/page-authoring/P01.precomplete-quality.json",
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_reports",
                    side_effect=self.precomplete_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "render_current_page",
                    side_effect=render,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.EXECUTION_JOURNAL,
                    "append_events",
                    side_effect=append_journal,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.EXECUTION_JOURNAL,
                    "page_events",
                    side_effect=journal_events,
                ),
                mock.patch.object(
                    WORKFLOW.WORKFLOW_DRIVER.executor,
                    "run",
                    side_effect=execute,
                ),
            ):
                first = WORKFLOW.drive(project)
                self.assertEqual("review-authored-page", first["action"]["kind"])
                execute(first["action"]["decision_argv"]["pass"])
                result = WORKFLOW.drive(project)

            self.assertEqual("authoring", result["stage"])
            self.assertEqual("complete-active-candidate-work", result["action"]["kind"])
            self.assertEqual("model-input", result["action"]["boundary"])
            self.assertEqual(
                ["integrate-candidate"],
                [step["kind"] for step in first["deterministic_drive"]["executed"]],
            )
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            lease = json.loads(
                (authoring / "P02.lease.json").read_text(encoding="utf-8")
            )
            self.assertEqual("completed", lease["status"])
            self.assertEqual(
                new_record,
                lease["candidate_sources_at_begin"][0],
            )
            self.assertEqual(
                identifier,
                lease["candidate_source_revalidations"][0]["candidate_id"],
            )

    def test_drives_integrate_ready_prefix_between_explicit_page_reviews(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=5)
            candidates = self.prepare_ready_authoring_prefix(project)
            executed_pages: list[str] = []
            completed_pages: list[str] = []

            def execute(argv: list[str], **_kwargs: object) -> mock.Mock:
                if argv[4] == "candidate-integrate":
                    identifier = argv[5]
                    state = WORKFLOW.load_state(project, create=False)
                    assert state is not None
                    page = str(state["candidates"][identifier]["page"])
                    executed_pages.append(page)
                    submitted = WORKFLOW.integrate_candidate(
                        project,
                        identifier,
                        render_backend="engine",
                    )
                    self.assertEqual("review-ready", submitted["status"])
                    return mock.Mock(returncode=0, output_tail=f"{page} integrated")
                page = argv[4]
                completed_pages.append(page)
                completed = WORKFLOW.AUTHORING.review_decision(
                    project,
                    page,
                    decision="pass",
                )
                self.assertEqual("completed", completed["status"])
                return mock.Mock(returncode=0, output_tail=f"{page} completed")

            with (
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    side_effect=self.prepare_authoritative_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_first_page_gate",
                    return_value=project / "analysis/page-authoring/P01.precomplete-quality.json",
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_reports",
                    side_effect=self.precomplete_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "render_current_page",
                    side_effect=self.render_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.WORKFLOW_DRIVER.executor,
                    "run",
                    side_effect=execute,
                ),
            ):
                trace = []
                result = WORKFLOW.drive(project)
                for page in ("P02", "P03", "P04"):
                    trace.extend(result["deterministic_drive"]["executed"])
                    self.assertEqual("review-authored-page", result["action"]["kind"])
                    self.assertEqual(page, result["action"]["page"])
                    execute(result["action"]["decision_argv"]["pass"])
                    result = WORKFLOW.drive(project)
                trace.extend(result["deterministic_drive"]["executed"])

            self.assertEqual(["P02", "P03", "P04"], executed_pages)
            self.assertEqual(["P02", "P03", "P04"], completed_pages)
            self.assertEqual("complete-active-candidate-work", result["action"]["kind"])
            self.assertEqual(
                [
                    "integrate-candidate",
                    "integrate-candidate",
                    "integrate-candidate",
                ],
                [
                    step["kind"]
                    for step in trace
                ],
            )
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            for page in ("P02", "P03", "P04"):
                self.assertEqual("completed", state["pages"][page]["status"])
                self.assertTrue((project / "svg_output" / f"{page}.svg").is_file())
                self.assertTrue(
                    (project / "analysis/page-authoring" / f"{page}.lease.json").is_file()
                )
                self.assertEqual(
                    [
                        "context",
                        "scaffold",
                        "author",
                        "render",
                        "review",
                        "complete",
                    ],
                    [
                        event["stage"]
                        for event in WORKFLOW.AUTHORING.EXECUTION_JOURNAL.page_events(
                            project, page
                        )
                    ],
                )
            p05 = candidates["P05"]
            self.assertEqual(
                "in-flight",
                state["candidates"][str(p05["candidate_id"])]["status"],
            )
            self.assertFalse((project / "svg_output/P05.svg").exists())

    def test_one_drive_stops_at_first_failed_candidate_without_writing_suffix(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=5)
            candidates = self.prepare_ready_authoring_prefix(project)
            p03_source = project / str(candidates["P03"]["output_path"])
            p03_source.write_text(
                p03_source.read_text(encoding="utf-8") + "<!-- changed after ready -->\n",
                encoding="utf-8",
            )
            p04 = candidates["P04"]
            p04_identifier = str(p04["candidate_id"])
            p04_source = project / str(p04["output_path"])
            p04_check = p04_source.with_name("P04.candidate-check.json")
            p04_dispatch = Path(str(p04["work_item"]["dispatch_path"]))
            p04_hashes = {
                path: WORKFLOW.sha256(path)
                for path in (p04_source, p04_check, p04_dispatch)
            }
            before = WORKFLOW.load_state(project, create=False)
            assert before is not None
            p04_page_before = dict(before["pages"]["P04"])
            p04_candidate_before = dict(before["candidates"][p04_identifier])
            executed_pages: list[str] = []
            completed_pages: list[str] = []
            prepared_pages: list[str] = []

            def prepare(project_path: Path, page: str) -> dict[str, object]:
                prepared_pages.append(page)
                return self.prepare_authoritative_fixture(project_path, page)

            def execute(argv: list[str], **_kwargs: object) -> mock.Mock:
                if argv[4] != "candidate-integrate":
                    page = argv[4]
                    completed_pages.append(page)
                    WORKFLOW.AUTHORING.review_decision(
                        project,
                        page,
                        decision="pass",
                    )
                    return mock.Mock(returncode=0, output_tail=f"{page} completed")
                identifier = argv[5]
                state = WORKFLOW.load_state(project, create=False)
                assert state is not None
                page = str(state["candidates"][identifier]["page"])
                executed_pages.append(page)
                try:
                    WORKFLOW.integrate_candidate(
                        project,
                        identifier,
                        render_backend="engine",
                    )
                except RuntimeError as exc:
                    return mock.Mock(returncode=1, output_tail=str(exc))
                return mock.Mock(returncode=0, output_tail=f"{page} integrated")

            with (
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    side_effect=prepare,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_first_page_gate",
                    return_value=project / "analysis/page-authoring/P01.precomplete-quality.json",
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_reports",
                    side_effect=self.precomplete_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "render_current_page",
                    side_effect=self.render_fixture,
                ),
                mock.patch.object(
                    WORKFLOW.WORKFLOW_DRIVER.executor,
                    "run",
                    side_effect=execute,
                ),
            ):
                first = WORKFLOW.drive(project)
                self.assertEqual("review-authored-page", first["action"]["kind"])
                execute(first["action"]["decision_argv"]["pass"])
                result = WORKFLOW.drive(project)

            self.assertEqual(["P02", "P03"], executed_pages)
            self.assertEqual(["P02"], completed_pages)
            self.assertNotIn("P04", prepared_pages)
            self.assertEqual("command-failed", result["deterministic_drive"]["status"])
            self.assertEqual(
                ["integrate-candidate", "integrate-candidate"],
                [step["kind"] for step in first["deterministic_drive"]["executed"] + result["deterministic_drive"]["executed"]],
            )
            self.assertEqual(
                p04_hashes,
                {path: WORKFLOW.sha256(path) for path in p04_hashes},
            )
            self.assertFalse((project / "svg_output/P04.svg").exists())
            self.assertFalse(
                (project / "analysis/page-authoring/P04.lease.json").exists()
            )
            self.assertFalse((project / "analysis/renders/P04.png").exists())
            self.assertFalse(
                (project / "analysis/layout-geometry/P04.scaffold.json").exists()
            )
            self.assertEqual(
                [],
                WORKFLOW.AUTHORING.EXECUTION_JOURNAL.page_events(project, "P04"),
            )
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            self.assertEqual(p04_page_before, state["pages"]["P04"])
            self.assertEqual(p04_candidate_before, state["candidates"][p04_identifier])

    def test_failed_in_flight_candidate_requires_explicit_resume(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            initial = WORKFLOW.advance(project)
            candidate = initial["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            WORKFLOW.mark_candidate_work_started(project, identifier)

            while_running = WORKFLOW.advance(project)
            self.assertNotIn(
                identifier,
                {str(item["candidate_id"]) for item in while_running["dispatches"]},
            )
            resumed = WORKFLOW.resume_candidate_work(
                project,
                identifier,
                "native worker cancelled",
            )
            self.assertEqual("work-ready", resumed["status"])
            redispatched = WORKFLOW.advance(project)
            self.assertIn(
                identifier,
                {str(item["candidate_id"]) for item in redispatched["dispatches"]},
            )
            concurrent = redispatched["action"]["concurrent_main_action"]
            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])

    def test_in_flight_candidate_with_unavailable_dispatch_entry_is_redispatched(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            initial = WORKFLOW.advance(project)
            candidate = initial["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            WORKFLOW.mark_candidate_work_started(project, identifier)

            dispatch_path = Path(str(candidate["work_item"]["dispatch_path"]))
            dispatch = json.loads(dispatch_path.read_text(encoding="utf-8"))
            expired_entry = str(project / "expired-runtime/catalyst_ppt_engine.py")
            dispatch["schema"] = "catalyst.ppt-page-dispatch.v1"
            dispatch.pop("launcher")
            dispatch["start_argv"] = [
                sys.executable,
                expired_entry,
                "workflow",
                str(project),
                "candidate-work-started",
                identifier,
            ]
            dispatch["resume_argv"] = [
                sys.executable,
                expired_entry,
                "workflow",
                str(project),
                "candidate-work-resume",
                identifier,
                "--reason",
                "host worker unavailable before candidate-ready",
            ]
            dispatch["completion"]["argv"] = [
                sys.executable,
                expired_entry,
                "workflow",
                str(project),
                "candidate-ready",
                identifier,
            ]
            WORKFLOW.write_json(dispatch_path, dispatch)
            state = WORKFLOW.load_state(project, create=True)
            state["candidates"][identifier]["dispatch_sha256"] = WORKFLOW.sha256(
                dispatch_path
            )
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)

            resumed = WORKFLOW.advance(project)

            work_item = candidate_dispatch(next(
                item
                for item in resumed["dispatches"]
                if str(item["candidate_id"]) == identifier
            ))
            self.assertEqual(WORKFLOW.DISPATCH_SCHEMA, work_item["schema"])
            self.assertNotIn("start_argv", work_item)
            self.assertNotIn("resume_argv", work_item)
            self.assertEqual(
                str(WORKFLOW.ENGINE_ENTRY),
                work_item["launcher"]["runtime_entry"],
            )
            self.assertNotIn("argv", work_item["completion"])
            self.assertNotIn("command", work_item["completion"])
            self.assertFalse(work_item["requires_user_confirmation"])
            self.assertEqual(
                "preserve-approved-task-scope",
                work_item["runtime_rebind_contract"],
            )
            self.assertNotIn(expired_entry, work_item["instruction"])
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            state = WORKFLOW.load_state(project, create=False)
            self.assertIn(
                "persisted dispatch entry is unavailable",
                state["candidates"][identifier]["resume_reason"],
            )

    def test_missing_in_flight_candidate_output_returns_to_work_ready(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            WORKFLOW.mark_candidate_work_started(project, identifier)

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
            ) as validate:
                interrupted = WORKFLOW.mark_candidate_ready(project, identifier)

            validate.assert_not_called()
            self.assertEqual("work-ready", interrupted["status"])
            self.assertEqual("workflow-drive", interrupted["next_action"])
            self.assertNotIn("refill", interrupted)
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("candidate-work", state["pages"][page]["status"])
            self.assertEqual("work-ready", state["candidates"][identifier]["status"])
            self.assertNotIn(
                "validation_attempt",
                state["candidates"][identifier],
            )
            self.assertFalse(WORKFLOW.deterministic_failure_path(project).exists())
            redispatched = WORKFLOW.advance(project)
            self.assertIn(
                identifier,
                {str(item["candidate_id"]) for item in redispatched["dispatches"]},
            )

    def test_candidate_validation_exception_uses_infrastructure_recovery_not_svg_repair(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            initial = WORKFLOW.advance(project)
            identifier = str(initial["dispatches"][0]["candidate_id"])
            page = str(initial["dispatches"][0]["page"])
            output = project / str(initial["dispatches"][0]["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text(
                "<svg xmlns=\"http://www.w3.org/2000/svg\"/>\n",
                encoding="utf-8",
            )

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=RuntimeError("candidate SVG is temporarily malformed"),
            ):
                result = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("recovery-ready", result["status"])
            self.assertEqual("recover-deterministic-command", result["next_action"])
            self.assertEqual("recover-deterministic-command", result["action"]["kind"])
            self.assertNotIn("refill", result)
            state = WORKFLOW.load_state(project, create=False)
            self.assertNotEqual("candidate-repair", state["pages"][page]["status"])
            self.assertEqual(identifier, state["pages"][page]["candidate_id"])
            self.assertEqual("validating", state["candidates"][identifier]["status"])
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovery-ready", receipt["status"])
            self.assertEqual("candidate-ready", receipt["action_kind"])
            with self.assertRaisesRegex(
                RuntimeError,
                "deterministic failure status recovery-ready",
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)
            self.assertEqual(
                receipt,
                WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project)),
            )

            with mock.patch.object(
                WORKFLOW.PROCESS,
                "run",
                return_value=mock.Mock(returncode=1, stdout="validator crashed twice"),
            ):
                terminal = WORKFLOW.recover_deterministic_command(
                    project,
                    str(receipt["failure_fingerprint"]),
                )
            self.assertEqual("needs-repair", terminal["status"])
            self.assertEqual(
                "repair-deterministic-command",
                terminal["next_action"],
            )
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("terminal", receipt["status"])
            self.assertEqual(1, receipt["recovery_attempts"])

    def test_invalid_finding_contract_uses_infrastructure_recovery_not_hard_repair(self) -> None:
        mutations = {
            "missing-id": lambda finding: finding.pop("id"),
            "missing-severity": lambda finding: finding.pop("severity"),
            "unknown-severity": lambda finding: finding.__setitem__(
                "severity", "Critical"
            ),
        }
        for label, mutate in mutations.items():
            with self.subTest(label=label), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=3)
                candidate = WORKFLOW.advance(project)["dispatches"][0]
                identifier = str(candidate["candidate_id"])
                page = str(candidate["page"])
                output = project / str(candidate["output_path"])
                WORKFLOW.mark_candidate_work_started(project, identifier)
                output.write_text("<svg/>\n", encoding="utf-8")
                result = candidate_check_result(
                    project,
                    output,
                    identifier,
                    status="failed",
                    quality={
                        "status": "failed",
                        "failures": [
                            {
                                "id": "text-overflow",
                                "severity": "Hard",
                                "message": "正文越界",
                            }
                        ],
                    },
                    failures=[
                        {
                            "id": "text-overflow",
                            "severity": "Hard",
                            "message": "正文越界",
                        }
                    ],
                )
                mutate(result[1]["quality"]["failures"][0])

                with mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "check_candidate_source",
                    return_value=result,
                ):
                    recovered = WORKFLOW.mark_candidate_ready(project, identifier)

                self.assertEqual("recovery-ready", recovered["status"])
                state = WORKFLOW.load_state(project, create=False)
                self.assertNotEqual("candidate-repair", state["pages"][page]["status"])
                self.assertEqual(0, state["candidates"][identifier].get("validation_attempts", 0))

    def test_advisory_only_candidate_report_does_not_consume_hard_repair_budget(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            result = candidate_check_result(
                project,
                output,
                identifier,
                geometry={
                    "status": "passed",
                    "failures": [],
                    "warnings": [
                        {
                            "id": "content-under-occupied",
                            "severity": "Advisory",
                            "message": "人工复核留白",
                        }
                    ],
                },
            )

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=result,
            ):
                accepted = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("ready", accepted["status"])
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual(0, state["candidates"][identifier].get("validation_attempts", 0))
            self.assertIsNone(state["candidates"][identifier].get("repair"))

    def test_compiler_title_shell_restore_does_not_consume_candidate_repair_budget(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            candidate = next(
                item
                for item in WORKFLOW.advance(project)["dispatches"]
                if item["page"] == "P03"
            )
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)

            scaffold = WORKFLOW.read_object(
                project / f"analysis/layout-geometry/{page}.candidate-scaffold.json"
            )
            starter = project / f"analysis/layout-geometry/{page}.candidate-starter.svg"
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                'data-pptx-page-role="content">'
                f'<rect id="pptx-background-{page}" x="0" y="0" '
                'width="1280" height="720" fill="#fff"/>'
                f'<text id="pptx-title-{page}" x="64" y="76">Planned title</text>'
                f'<rect id="pptx-title-rule-{page}" x="64" y="112" '
                'width="1152" height="2"/>'
                '</svg>\n',
                encoding="utf-8",
            )
            scaffold["starter_svg"] = {
                "path": starter.relative_to(project).as_posix(),
                "sha256": WORKFLOW.sha256(starter),
                "ownership": "compiler-root-title-shell-only",
            }
            scaffold["contract"] = {
                "content_header": {
                    "mode": "flat-main-title-only",
                    "require_semantic_title": True,
                    "title_id_prefix": "pptx-title-",
                    "rule_id_prefix": "pptx-title-rule-",
                }
            }
            WORKFLOW.write_json(
                project / f"analysis/layout-geometry/{page}.candidate-scaffold.json",
                scaffold,
            )
            tree = WORKFLOW.AUTHORING.ET.parse(starter)
            title = next(
                element
                for element in tree.getroot().iter()
                if element.get("id") == f"pptx-title-{page}"
            )
            title.text = "Model rewrote a compiler-owned title"
            # A model-authored full-page background must not cover the restored header.
            authored_background = WORKFLOW.AUTHORING.ET.Element(
                "rect", {"width": "1280", "height": "720", "fill": "#fff"}
            )
            tree.getroot().insert(0, authored_background)
            WORKFLOW.AUTHORING.ET.SubElement(
                tree.getroot(),
                "circle",
                {"id": "authored-body", "cx": "320", "cy": "320", "r": "80"},
            )
            tree.write(output, encoding="unicode")

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed", "failures": []}, []),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value={"status": "passed", "failures": []},
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value={"status": "passed", "failures": []},
                ),
            ):
                accepted = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("ready", accepted["status"])
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual(
                0,
                state["candidates"][identifier].get("validation_attempts", 0),
            )
            check = WORKFLOW.read_object(output.with_name(f"{page}.candidate-check.json"))
            self.assertIn(
                "compiler-title-shell-restored",
                {item["id"] for item in check["mechanical_repairs"]},
            )
            restored = WORKFLOW.AUTHORING.ET.parse(output).getroot()
            self.assertEqual(f"pptx-background-{page}", restored[0].get("id"))
            self.assertEqual(
                [f"pptx-title-{page}", f"pptx-title-rule-{page}"],
                [element.get("id") for element in list(restored)[-2:]],
            )
            for name, value in authored_background.attrib.items():
                self.assertEqual(value, restored[1].get(name))
            self.assertEqual("authored-body", restored[2].get("id"))
            authored_elements = [
                WORKFLOW.AUTHORING.ET.tostring(element)
                for element in list(restored)[1:-2]
            ]
            normalized = output.read_bytes()
            self.assertEqual(
                [], WORKFLOW.AUTHORING.repair_candidate_compiler_title_shell(
                    project, page, output
                )
            )
            self.assertEqual(normalized, output.read_bytes())

            # Also repair an already matching shell left underneath authored content.
            for index, element in enumerate(list(restored)[-2:], start=1):
                restored.remove(element)
                restored.insert(index, element)
            WORKFLOW.AUTHORING.ET.ElementTree(restored).write(output, encoding="unicode")
            self.assertTrue(WORKFLOW.AUTHORING.repair_candidate_compiler_title_shell(
                project, page, output
            ))
            reordered = WORKFLOW.AUTHORING.ET.parse(output).getroot()
            self.assertEqual(
                [f"pptx-title-{page}", f"pptx-title-rule-{page}"],
                [element.get("id") for element in list(reordered)[-2:]],
            )
            self.assertEqual(authored_elements, [
                WORKFLOW.AUTHORING.ET.tostring(element)
                for element in list(reordered)[1:-2]
            ])


    def test_candidate_validation_recovery_clears_failure_and_allows_progress(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=RuntimeError("validator unavailable"),
            ):
                failed = WORKFLOW.mark_candidate_ready(project, identifier)
            receipt = WORKFLOW.read_object(WORKFLOW.deterministic_failure_path(project))
            self.assertEqual("recovery-ready", failed["status"])
            pending = WORKFLOW.advance(project)
            self.assertEqual("recovery-ready", pending["status"])
            self.assertEqual("recover-deterministic-command", pending["next_action"])

            def recovered_child(_argv: list[str], **kwargs: object) -> mock.Mock:
                child_env = kwargs.get("env")
                with (
                    mock.patch.dict(
                        os.environ,
                        child_env if isinstance(child_env, dict) else {},
                        clear=True,
                    ),
                    mock.patch.object(
                        WORKFLOW.AUTHORING,
                        "check_candidate_source",
                        return_value=candidate_check_result(project, output, identifier),
                    ),
                ):
                    child_result = WORKFLOW.mark_candidate_ready(project, identifier)
                return mock.Mock(returncode=0, stdout=json.dumps(child_result))

            with mock.patch.object(WORKFLOW.PROCESS, "run", side_effect=recovered_child):
                del WORKFLOW.AUTHORING_STAGE_RUNTIME.state_path
                result = WORKFLOW.recover_deterministic_command(
                    project,
                    str(receipt["failure_fingerprint"]),
                )

            recovered = WORKFLOW.read_object(
                WORKFLOW.deterministic_failure_path(project)
            )
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("recovered", recovered["status"])
            self.assertEqual("ready", state["candidates"][identifier]["status"])
            self.assertNotEqual("recover-deterministic-command", result.get("next_action"))

    def test_legacy_windows_path_terminal_reopens_once_with_matching_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            _, report = candidate_check_result(project, output, identifier)
            output.with_name(f"{page}.candidate-check.json").write_text(
                json.dumps(report) + "\n",
                encoding="utf-8",
            )

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=RuntimeError("legacy path mismatch"),
            ):
                failed = WORKFLOW.mark_candidate_ready(project, identifier)
            receipt_path = WORKFLOW.deterministic_failure_path(project)
            receipt = WORKFLOW.read_object(receipt_path)
            receipt["status"] = "terminal"
            receipt["recovery_attempts"] = 1
            receipt["last_output"] = (
                "ValueError: validator record path does not match the claimed candidate"
            )
            legacy_execution = (
                WORKFLOW.deterministic_recovery().execution_failure_fingerprint(
                    "candidate-ready",
                    {
                        "argv": receipt["argv"],
                        "returncode": receipt["returncode"],
                        "output_tail": receipt["last_output"],
                    },
                )
            )
            receipt["failure_fingerprint"] = hashlib.sha256(
                f"{receipt['input_fingerprint']}:{legacy_execution}".encode("utf-8")
            ).hexdigest()
            WORKFLOW.write_json(receipt_path, receipt)

            reopened = WORKFLOW.advance(project)

            self.assertEqual("recovery-ready", reopened["status"])
            self.assertEqual("recover-deterministic-command", reopened["next_action"])
            receipt = WORKFLOW.read_object(receipt_path)
            self.assertEqual("candidate-path-posix-v1", receipt["compatibility_recovery"])
            self.assertEqual(0, receipt["recovery_attempts"])

            receipt["status"] = "terminal"
            WORKFLOW.write_json(receipt_path, receipt)
            terminal = WORKFLOW.advance(project)
            self.assertEqual("needs-repair", terminal["status"])
            self.assertEqual("repair-deterministic-command", terminal["next_action"])

    def test_legacy_path_recovery_rebinds_engine_before_actual_execution(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")
            record, report = candidate_check_result(project, output, identifier)
            report["inputs"] = WORKFLOW.AUTHORING.candidate_check_inputs(
                project,
                record,
            )
            output.with_name(f"{page}.candidate-check.json").write_text(
                json.dumps(report) + "\n",
                encoding="utf-8",
            )

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=RuntimeError("legacy path mismatch"),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)

            receipt_path = WORKFLOW.deterministic_failure_path(project)
            receipt = WORKFLOW.read_object(receipt_path)
            base_receipt = dict(receipt)
            legacy_argv = [
                str(project / "retired-materialization" / "python.exe"),
                str(project / "retired-materialization" / "catalyst_ppt_engine.py"),
                "workflow",
                str(project),
                "candidate-ready",
                identifier,
            ]
            legacy_action = {
                "kind": "candidate-ready",
                "argv": legacy_argv,
                "read_paths": receipt["read_paths"],
                "input_paths": receipt["input_paths"],
            }
            legacy_input = WORKFLOW.deterministic_input_fingerprint(legacy_action)
            legacy_execution = WORKFLOW.deterministic_recovery().execution_failure_fingerprint(
                "candidate-ready",
                {
                    "argv": legacy_argv,
                    "returncode": 1,
                    "output_tail": (
                        "ValueError: validator record path does not match the claimed candidate"
                    ),
                },
            )
            receipt.update(
                {
                    "status": "terminal",
                    "recovery_attempts": 1,
                    "argv": legacy_argv,
                    "input_fingerprint": legacy_input,
                    "failure_fingerprint": hashlib.sha256(
                        f"{legacy_input}:{legacy_execution}".encode("utf-8")
                    ).hexdigest(),
                    "returncode": 1,
                    "last_output": (
                        "ValueError: validator record path does not match the claimed candidate"
                    ),
                }
            )
            WORKFLOW.write_json(receipt_path, receipt)

            invalid_receipt = dict(base_receipt)
            invalid_argv = [*legacy_argv]
            invalid_argv[4] = "author-page"
            invalid_action = {**legacy_action, "argv": invalid_argv}
            invalid_input = WORKFLOW.deterministic_input_fingerprint(invalid_action)
            invalid_execution = (
                WORKFLOW.deterministic_recovery().execution_failure_fingerprint(
                    "candidate-ready",
                    {
                        "argv": invalid_argv,
                        "returncode": 1,
                        "output_tail": receipt["last_output"],
                    },
                )
            )
            invalid_receipt.update(
                {
                    "status": "terminal",
                    "recovery_attempts": 1,
                    "argv": invalid_argv,
                    "input_fingerprint": invalid_input,
                    "failure_fingerprint": hashlib.sha256(
                        f"{invalid_input}:{invalid_execution}".encode("utf-8")
                    ).hexdigest(),
                    "returncode": 1,
                    "last_output": receipt["last_output"],
                }
            )
            WORKFLOW.write_json(receipt_path, invalid_receipt)

            blocked = WORKFLOW.advance(project)

            self.assertEqual("needs-repair", blocked["status"])
            self.assertEqual("terminal", WORKFLOW.read_object(receipt_path)["status"])
            tampered_receipt = {**receipt, "failure_fingerprint": "0" * 64}
            WORKFLOW.write_json(receipt_path, tampered_receipt)

            tampered = WORKFLOW.advance(project)

            self.assertEqual("needs-repair", tampered["status"])
            self.assertEqual("terminal", WORKFLOW.read_object(receipt_path)["status"])
            WORKFLOW.write_json(receipt_path, receipt)

            pending = WORKFLOW.advance(project)
            rebound = WORKFLOW.read_object(receipt_path)

            self.assertEqual("recovery-ready", pending["status"])
            self.assertEqual(sys.executable, rebound["argv"][0])
            self.assertEqual(str(WORKFLOW.ENGINE_ENTRY), rebound["argv"][1])
            self.assertNotEqual(legacy_input, rebound["input_fingerprint"])
            result = WORKFLOW.recover_deterministic_command(
                project,
                str(rebound["failure_fingerprint"]),
            )

            recovered = WORKFLOW.read_object(receipt_path)
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("recovered", recovered["status"], recovered)
            self.assertEqual("ready", state["candidates"][identifier]["status"])
            self.assertNotEqual("recover-deterministic-command", result.get("next_action"))

    def test_candidate_contract_uses_posix_path_even_for_windows_relative_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            page = str(candidate["page"])
            output = project / str(candidate["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")
            claim = {
                "candidate_id": identifier,
                "page": page,
                "output_path": str(candidate["output_path"]),
            }
            result = candidate_check_result(project, output, identifier)
            windows_relative = PureWindowsPath(str(candidate["output_path"]))

            with mock.patch.object(
                type(output),
                "relative_to",
                return_value=windows_relative,
            ):
                record, report = WORKFLOW.AUTHORING_STAGE_RUNTIME._validate_candidate_contract(
                    project,
                    claim,
                    result,
                )

            self.assertEqual(windows_relative.as_posix(), record["path"])
            self.assertEqual(windows_relative.as_posix(), report["candidate_source"])

    def test_candidate_contract_rejects_blocked_as_incomplete_validator_output(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")
            claim = {
                "candidate_id": identifier,
                "page": str(candidate["page"]),
                "output_path": str(candidate["output_path"]),
            }
            record, report = candidate_check_result(project, output, identifier)
            report["geometry"]["status"] = "blocked"

            with self.assertRaisesRegex(ValueError, "geometry status is invalid"):
                WORKFLOW.AUTHORING_STAGE_RUNTIME._validate_candidate_contract(
                    project,
                    claim,
                    (record, report),
                )

    def test_candidate_validation_rejects_unpackable_but_invalid_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            candidate = WORKFLOW.advance(project)["dispatches"][0]
            identifier = str(candidate["candidate_id"])
            output = project / str(candidate["output_path"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output.write_text("<svg/>\n", encoding="utf-8")

            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=({"candidate_id": identifier}, ["not-a-report"]),
            ):
                result = WORKFLOW.mark_candidate_ready(project, identifier)

            self.assertEqual("recover-deterministic-command", result["next_action"])
            state = WORKFLOW.load_state(project, create=False)
            self.assertEqual("validating", state["candidates"][identifier]["status"])
            self.assertNotEqual(
                "candidate-repair",
                state["pages"][str(candidate["page"])]["status"],
            )

    def test_candidate_validators_run_concurrently_outside_the_project_lock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=10)
            candidates = WORKFLOW.advance(project)["dispatches"][:2]
            barrier = threading.Barrier(2, timeout=1)

            def validate(project_arg: Path, page: str, output: Path):
                barrier.wait()
                record = {
                    "path": output.relative_to(project_arg).as_posix(),
                    "sha256": WORKFLOW.sha256(output),
                    "candidate_id": output.parent.name,
                }
                return record, {
                    "schema": "catalyst.page-candidate-check.v2",
                    "status": "passed",
                    "page": page,
                    "candidate_id": record["candidate_id"],
                    "candidate_source": record["path"],
                    "candidate_source_sha256": record["sha256"],
                    "inputs": WORKFLOW.AUTHORING.candidate_check_inputs(
                        project_arg,
                        record,
                        page=page,
                    ),
                    "mechanical_repairs": [],
                    "quality": {"status": "passed", "failures": []},
                    "geometry": {"status": "passed", "failures": []},
                    "financial_text": {"status": "passed", "failures": []},
                    "failures": [],
                }

            for candidate in candidates:
                started = WORKFLOW.mark_candidate_work_started(
                    project,
                    str(candidate["candidate_id"]),
                )
                self.assertTrue(started["accepted"])
                (project / str(candidate["output_path"])).write_text(
                    "<svg/>\n", encoding="utf-8"
                )
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                side_effect=validate,
            ):
                with ThreadPoolExecutor(max_workers=2) as pool:
                    results = list(
                        pool.map(
                            lambda item: WORKFLOW.mark_candidate_ready(
                                project, str(item["candidate_id"])
                            ),
                            candidates,
                        )
                    )

            self.assertEqual(["ready", "ready"], [item["status"] for item in results])
            refills = [item["refill"]["new_dispatch"] for item in results]
            self.assertEqual({"P08", "P09"}, {item["page"] for item in refills})
            self.assertEqual(2, len({item["candidate_id"] for item in refills}))
            refill_wave = WORKFLOW.advance(project)
            self.assertLessEqual(
                {item["candidate_id"] for item in refills},
                {item["candidate_id"] for item in refill_wave["dispatches"]},
            )
            concurrent = refill_wave["action"]["concurrent_main_action"]
            self.assertEqual("continue-main", concurrent["kind"])
            self.assertEqual("P01", concurrent["page"])
            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            active = [
                item
                for item in state["candidates"].values()
                if item["status"]
                in {"work-ready", "repair-ready", "in-flight", "validating"}
            ]
            self.assertEqual(6, len(active))

    def test_advance_closes_context_and_planning_timing_from_state_transitions(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            timing = WORKFLOW.AUTHORING.WORKFLOW_TIMING
            timing.ensure_started(project, "create", "intake")
            timing.ensure_completed(project, "create", "intake")
            context_report = project / "analysis/context_package_report.json"
            scale_report = project / "analysis/scale_readiness_report.json"
            context_report.unlink()
            scale_report.unlink()

            context = WORKFLOW.advance(project)
            self.assertEqual("context", context["stage"])
            self.assertEqual(
                "context",
                timing.load(project, "create")["stages"][-1]["stage"],
            )

            context_report.write_text('{"status":"passed"}\n', encoding="utf-8")
            planning = WORKFLOW.advance(project)
            self.assertEqual("planning", planning["stage"])
            self.assertEqual("complete-planning", planning["next_action"])
            timing_payload = timing.load(project, "create")
            self.assertEqual("completed", timing_payload["stages"][-2]["status"])
            self.assertEqual("planning", timing_payload["stages"][-1]["stage"])

            self.write_fresh_scale_report(
                project,
                scale_report,
                require_storyboard_approval=True,
            )
            authoring = WORKFLOW.advance(project)
            self.assertEqual("authoring", authoring["stage"])
            timing_payload = timing.load(project, "create")
            self.assertEqual("completed", timing_payload["stages"][-2]["status"])
            self.assertEqual("planning", timing_payload["stages"][-2]["stage"])
            self.assertEqual("inProgress", timing_payload["stages"][-1]["status"])
            self.assertEqual("authoring", timing_payload["stages"][-1]["stage"])

    def test_planning_reuses_scale_report_only_for_identical_input_hashes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            report = project / "analysis/scale_readiness_report.json"
            self.write_usable_planning_facts(project, 2)
            (project / "analysis/planning_semantic_input.json").write_text(
                json.dumps(self.complete_planning_payload(slides=2)) + "\n",
                encoding="utf-8",
            )
            self.write_fresh_scale_report(
                project,
                report,
                require_storyboard_approval=True,
            )
            stage = WORKFLOW.planning_stage()

            self.assertIsNotNone(
                WORKFLOW.SCALE_READINESS.reusable_scale_report(
                    project,
                    report,
                    require_storyboard_approval=True,
                )
            )
            self.assertIsNone(stage.advance(project))

            (project / "deck_plan.json").write_text(
                '{"slides":[{"slide_number":1},{"slide_number":2}],"tampered":true}\n',
                encoding="utf-8",
            )

            self.assertIsNone(
                WORKFLOW.SCALE_READINESS.reusable_scale_report(
                    project,
                    report,
                    require_storyboard_approval=True,
                )
            )
            rerun = stage.advance(project)
            self.assertIsNotNone(rerun)
            assert rerun is not None
            self.assertEqual("compile-planning-contract", rerun.value["next_action"])

            report.write_text('{"status":"passed"}\n', encoding="utf-8")
            self.assertIsNone(
                WORKFLOW.SCALE_READINESS.reusable_scale_report(
                    project,
                    report,
                    require_storyboard_approval=True,
                )
            )

    def test_full_create_waits_for_real_storyboard_approval_before_authoring(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            draft = project / "analysis/storyboard_draft_report.json"
            approval = project / "analysis/storyboard_approval_report.json"
            scale = project / "analysis/scale_readiness_report.json"
            draft.unlink()
            approval.unlink()
            scale.unlink()
            self.write_usable_planning_facts(project, 6)
            # Use the current planning contract so this test reaches the approval gate.
            planning_payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload(slides=6)
            )
            planning_payload["design"] = {
                "colors": {"bg": "#FFFFFF", "primary": "#17324D", "accent": "#2E6F95", "text": "#17212B"},
                "rationale": "白底深色正文保证可读性，蓝色强调主要证据。",
            }
            for row in planning_payload["slides"][1:-1]:
                row.update({
                    "question": "这些已核验指标支持什么判断？",
                    "page_necessity": "补充本页指标及其适用范围。",
                    "explanation": "本页使用当前期间的已核验计数，不推断因果。",
                    "implication": "结合下一页证据判断，单页指标不代表整体趋势。",
                    "evidence_groups": [{
                        "role": "primary" if index == 0 else "supporting",
                        "label": f"指标证据 {index + 1}",
                        "visible_content": f"当前期间的已核验计数 {fact_id}。",
                        "fact_ids": [fact_id],
                    } for index, fact_id in enumerate(row["fact_ids"])],
                    "density_budget": {
                        "effective_body_chars_hard_min": 80,
                        "effective_body_chars_target_min": 120,
                        "effective_body_chars_target_max": 240,
                    },
                    "numeric_anchor_exception": "",
                })
            (project / "analysis/planning_semantic_input.json").write_text(
                json.dumps(planning_payload) + "\n",
                encoding="utf-8",
            )

            needs_draft = WORKFLOW.advance(project)
            self.assertEqual("complete-storyboard-draft", needs_draft["next_action"])
            self.assertEqual("compile-planning-contract", needs_draft["action"]["argv"][-2])
            self.assertEqual([], needs_draft["action"]["input_paths"])
            self.assertEqual(
                [str(project / "analysis/planning_semantic_input.json")],
                needs_draft["action"]["read_paths"],
            )
            self.assertIn(str(draft), needs_draft["action"]["output_paths"])

            (project / "deck_storyboard.md").write_text(
                "# 逐页内容方案\n\n"
                + "\n".join(
                    f"## P{index:02d} · 第{index}页结论\n\n"
                    f"- **核心观点**：第{index}页核心判断\n"
                    for index in range(1, 7)
                ),
                encoding="utf-8",
            )
            self.write_fresh_storyboard_report(
                project,
                draft,
                require_approval=False,
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_draft_report.json",
                require_storyboard_approval=False,
            )
            awaiting_user = WORKFLOW.advance(project)
            self.assertEqual("await-storyboard-approval", awaiting_user["next_action"])
            self.assertEqual([], awaiting_user["action"]["argv"])
            self.assertEqual("user-approval", awaiting_user["action"]["boundary"])
            self.assertIn("agent-self-approval", awaiting_user["action"]["forbidden"])

            self.write_fresh_storyboard_report(
                project,
                approval,
                require_approval=True,
            )
            needs_scale = WORKFLOW.advance(project)
            self.assertEqual("complete-scale-readiness", needs_scale["next_action"])
            self.assertEqual("scale-gate", needs_scale["action"]["argv"][-3])
            self.assertEqual(str(project), needs_scale["action"]["argv"][-2])
            self.assertIn(str(scale), needs_scale["action"]["output_paths"])

            self.write_fresh_scale_report(
                project,
                scale,
                require_storyboard_approval=True,
            )
            authoring = WORKFLOW.advance(project)
            self.assertEqual("authoring", authoring["stage"])
            self.assertEqual("complete-authoring-candidates", authoring["next_action"])
            self.assertEqual(5, len(authoring["dispatches"]))

    def test_storyboard_approval_completion_compiles_machine_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            plan = {
                "slides": [
                    {
                        "slide_number": index,
                        "title": f"第{index}页结论",
                        "key_message": f"第{index}页核心判断",
                        "page_necessity": f"第{index}页必须支撑决策",
                    }
                    for index in range(1, 7)
                ]
            }
            (project / "deck_plan.json").write_text(
                json.dumps(plan) + "\n", encoding="utf-8"
            )
            cards = []
            for index in range(1, 7):
                cards.append(
                    f"## P{index:02d} · 第{index}页结论\n\n"
                    f"- **核心观点**：第{index}页核心判断\n"
                )
            (project / "deck_storyboard.md").write_text(
                "# 逐页内容方案\n\n" + "\n".join(cards),
                encoding="utf-8",
            )
            (project / "analysis/strategist_decision.json").write_text(
                '{"status":"passed"}\n', encoding="utf-8"
            )
            (project / "analysis/storyboard_approval_report.json").unlink()
            timing = WORKFLOW.AUTHORING.WORKFLOW_TIMING
            timing.ensure_started(project, "create", "planning")
            action = WORKFLOW.action_contract(
                project,
                {"stage": "planning", "next_action": "await-storyboard-approval"},
            )

            question = action["user_input"]["arguments"]["questions"][0]
            self.assertEqual("request_user_input", action["user_input"]["tool"])
            self.assertEqual("storyboard_approval", question["id"])
            self.assertEqual(2, len(question["options"]))
            answer = question["options"][0]["label"]

            with mock.patch.object(
                WORKFLOW,
                "drive",
                return_value={"status": "ready", "stage": "planning"},
            ):
                result = WORKFLOW.complete_storyboard_approval(
                    project,
                    {
                        "decision": "approved",
                        "user_response": answer,
                        "approval_challenge_id": action["approval_challenge_id"],
                    },
                )

            self.assertEqual("ready", result["status"])
            approval = json.loads(
                (project / "analysis/storyboard_approval.json").read_text()
            )
            report = json.loads(
                (project / "analysis/storyboard_approval_report.json").read_text()
            )
            self.assertEqual("approved", approval["status"])
            self.assertEqual(
                WORKFLOW.STORYBOARD.approval_fingerprint(project),
                approval["approval_fingerprint"],
            )
            self.assertEqual("passed", report["status"])
            timing_payload = timing.load(project, "create")
            self.assertEqual("completed", timing_payload["pauses"][0]["status"])

    def test_full_create_planning_readiness_must_pass_before_storyboard_display(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            draft = project / "analysis/storyboard_draft_report.json"
            approval = project / "analysis/storyboard_approval_report.json"
            readiness = project / "analysis/scale_readiness_draft_report.json"
            self.write_usable_planning_facts(project, 6)
            planning_payload = self.complete_planning_payload(slides=6)
            planning_payload["strategist"] = {
                "selection_rationale": "用单一证据导向设计支撑判断",
                "section_rhythm": "结论页与证据页交替",
                "page_logic": "从结论进入证据与含义",
                "visual_language": "克制、可编辑、证据优先",
            }
            semantic = project / "analysis/planning_semantic_input.json"
            semantic.write_text(json.dumps(planning_payload) + "\n", encoding="utf-8")
            draft.write_text('{"status":"passed"}\n', encoding="utf-8")
            approval.unlink(missing_ok=True)
            readiness.write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "source_fingerprints": {
                            "planning_semantic_input": WORKFLOW.sha256(semantic),
                        },
                        "failures": ["P03: evidence placements are below the density budget"],
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            result = WORKFLOW.advance(project)

            self.assertEqual("complete-storyboard-draft", result["next_action"])
            self.assertEqual("deterministic-command", result["action"]["boundary"])
            self.assertIn(str(readiness), result["action"]["output_paths"])
            self.assertNotEqual("await-storyboard-approval", result["next_action"])

    def test_storyboard_approval_is_a_typed_completion_not_a_model_written_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            semantic = project / "analysis/planning_semantic_input.json"
            semantic.write_text(
                json.dumps(self.complete_planning_payload(slides=6)) + "\n",
                encoding="utf-8",
            )
            (project / "analysis/scale_readiness_draft_report.json").write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "source_fingerprints": {
                            "planning_semantic_input": WORKFLOW.sha256(semantic),
                        },
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (project / "analysis/storyboard_approval_report.json").unlink()
            (project / "deck_storyboard.md").write_text(
                "# 逐页内容方案\n\n## P01 · 结论\n\n- **核心观点**：核心判断\n",
                encoding="utf-8",
            )

            action = WORKFLOW.action_contract(
                project,
                {"stage": "planning", "next_action": "await-storyboard-approval"},
            )
            with self.assertRaisesRegex(ValueError, "must contain exactly decision"):
                WORKFLOW.planning_stage().approve_storyboard(
                    project,
                    {
                        "user_response": "同意当前 Storyboard，继续生成。",
                        "approval_challenge_id": action["approval_challenge_id"],
                    },
                )

            self.assertEqual("await-storyboard-approval", action["kind"])
            self.assertEqual("user-approval", action["boundary"])
            self.assertEqual(
                "complete-storyboard-approval",
                action["completion_command"][4],
            )
            properties = action["completion_schema"]["properties"]
            self.assertEqual(
                {"decision", "user_response", "approval_challenge_id"},
                set(properties),
            )
            self.assertEqual(
                action["approval_challenge_id"],
                json.loads(
                    (project / "analysis/storyboard_approval_challenge.json").read_text()
                )["challenge_id"],
            )
            self.assertNotIn("storyboard_sha256", properties)
            self.assertNotIn("approval_fingerprint", properties)
            self.assertEqual("approved", properties["decision"]["const"])

    def test_abort_marks_the_active_create_stage_aborted(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            timing = WORKFLOW.AUTHORING.WORKFLOW_TIMING
            timing.ensure_started(project, "create", "intake")
            timing.ensure_completed(project, "create", "intake")
            (project / "analysis/context_package_report.json").unlink()
            WORKFLOW.advance(project)

            result = WORKFLOW.abort_workflow(project, "user interrupted the PPT task")

            self.assertEqual("aborted", result["status"])
            payload = timing.load(project, "create")
            self.assertEqual("aborted", payload["status"])
            self.assertEqual("aborted", payload["stages"][-1]["status"])
            self.assertEqual("user interrupted the PPT task", payload["stages"][-1]["reason"])
            stopped = WORKFLOW.advance(project)
            self.assertEqual("aborted", stopped["status"])
            self.assertEqual("stop", stopped["action"]["kind"])
            self.assertEqual([], stopped["action"]["argv"])

    def test_terminal_timing_without_a_valid_current_stage_does_not_guess_intake(
        self,
    ) -> None:
        fixtures = (
            ("failed", []),
            ("aborted", [{"stage": "", "status": "aborted"}]),
            ("failed", [{"stage": "storyboard", "status": "failed"}]),
        )
        for status, stages in fixtures:
            with self.subTest(status=status, stages=stages):
                with tempfile.TemporaryDirectory() as raw:
                    project = self.prepare_project(Path(raw) / "project", slides=2)
                    timing_path = WORKFLOW.AUTHORING.WORKFLOW_TIMING.output_path(
                        project, "create"
                    )
                    timing_path.write_text(
                        json.dumps(
                            {
                                "schema": "catalyst.ppt-workflow-timing.v3",
                                "route": "create",
                                "status": status,
                                "stages": stages,
                                "pauses": [],
                                "candidate_waits": [],
                                (
                                    "failure_reason"
                                    if status == "failed"
                                    else "abort_reason"
                                ): "recorded stop",
                            }
                        )
                        + "\n",
                        encoding="utf-8",
                    )

                    result = WORKFLOW.advance(project)

                    self.assertEqual(status, result["status"])
                    self.assertEqual("stop", result["next_action"])
                    self.assertEqual("recorded stop", result["reason"])
                    self.assertNotIn("stage", result)
                    self.assertNotIn("resource_policy", result)
                    self.assertNotIn("engine_argv_prefix", result)
                    self.assertEqual("stop", result["action"]["kind"])
                    self.assertEqual("terminal", result["action"]["boundary"])

    def test_candidate_action_has_no_host_failure_callbacks(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            item = WORKFLOW.advance(project)["dispatches"][0]
            assert_domain_action(self, item)
            self.assertNotIn("on_spawn_success", item)
            self.assertNotIn("on_spawn_failure", item)

    def test_repeated_advance_preserves_same_candidate_work_item(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            first = WORKFLOW.advance(project)["dispatches"][0]
            second = WORKFLOW.advance(project)["dispatches"][0]

            self.assertEqual(first["candidate_id"], second["candidate_id"])
            self.assertEqual(first["work_item"], second["work_item"])
            self.assertEqual(
                {
                    "candidate_id",
                    "page",
                    "output_path",
                    "work_mode",
                    "work_item",
                },
                set(second),
            )
            assert_domain_action(self, second)

    def test_locked_page_count_change_invalidates_existing_workflow_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            WORKFLOW.advance(project)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "schema_version": 1,
                        "workflow_route": "full-create",
                        "length": {"mode": "fixed", "slides": 5},
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {"slides": [{"slide_number": index} for index in range(1, 6)]}
                )
                + "\n",
                encoding="utf-8",
            )
            self.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_draft_report.json",
                require_approval=False,
            )
            self.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_approval_report.json",
                require_approval=True,
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_draft_report.json",
                require_storyboard_approval=False,
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_report.json",
                require_storyboard_approval=True,
            )

            with self.assertRaisesRegex(RuntimeError, "locked page count changed"):
                WORKFLOW.load_state(project, create=False)

    def test_workflow_state_rejects_unallocated_candidate_directory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project")
            WORKFLOW.advance(project)
            rogue = project / "analysis/page-candidates/P02/agent-alias/P02.svg"
            rogue.parent.mkdir(parents=True)
            rogue.write_text("<svg/>\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "not bound by workflow state"):
                WORKFLOW.AUTHORING.candidate_source_evidence(project, "P02", rogue)

    def test_reopened_stale_preview_can_submit_without_another_artwork_edit(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir()
            svg.write_text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n')
            lease_path = project / "analysis/page-authoring/P01.lease.json"
            lease = {
                "schema": WORKFLOW.AUTHORING.LEASE_SCHEMA,
                "page": "P01", "status": "active",
                "repair_source_sha256": WORKFLOW.sha256(svg),
            }
            for reason, expected in (
                ("authored SVG changed after freeze; old preview cannot be reviewed", "submit-authored-page"),
                ("The role label overlaps the arrow", "repair-authored-page"),
            ):
                with self.subTest(reason=reason):
                    WORKFLOW.write_json(lease_path, {**lease, "repair_reason": reason})
                    action = WORKFLOW.sequential_main_action(
                        project, {"pages": {"P01": {"status": "authoring"}}, "candidates": {}}
                    )
                    self.assertEqual(expected, action["kind"])
                    if expected == "submit-authored-page":
                        self.assertEqual("submit", action["argv"][-1])
                        self.assertIn(str(project), action["argv"])

    def test_render_pending_reopen_uses_current_bounded_command_then_page_repair(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "svg_output").mkdir(exist_ok=True)
            svg = project / "svg_output/P01.svg"
            svg.write_text('<svg><text>A&B</text></svg>')
            state = WORKFLOW.load_state(project, create=True)
            state["pages"]["P01"]["status"] = "render-pending"
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)
            with mock.patch.dict(WORKFLOW.AUTHORING.svg_rendering_issues.__globals__, {"PNG_RENDERER": "svglib"}):
                action = WORKFLOW.sequential_main_action(project, state)
                self.assertEqual("reopen-incompatible-page", action["kind"])
                self.assertLessEqual(len(action["argv"][-1]), 300)
                self.assertTrue(WORKFLOW.AUTHORING_STAGE_RUNTIME.recovery_argv_is_current(project, action["kind"], action["argv"], WORKFLOW.ENGINE_ENTRY))
                state["pages"]["P01"]["status"] = "authoring"
                WORKFLOW.write_json(project / "analysis/page-authoring/P01.lease.json", {"schema": WORKFLOW.AUTHORING.LEASE_SCHEMA, "page": "P01", "status": "active"})
                repair = WORKFLOW.sequential_main_action(project, state)
                self.assertEqual("repair-authored-page", repair["kind"])
                self.assertIn("SVG XML", repair["instruction"])
                self.assertIn("without another user confirmation", repair["instruction"])
                self.assertIn("user or template explicitly requires", repair["instruction"])
                self.assertEqual([str(svg)], repair["input_paths"])

    def test_reconcile_tracks_frozen_render_review_and_completion_states(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            WORKFLOW.advance(project)
            self.assertEqual("opened", WORKFLOW.AUTHORING.begin(project, "P01")["status"])
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(exist_ok=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )

            def gate(name: str):
                def run(_project: Path, page: str, svg: Path) -> Path:
                    report = _project / "analysis/page-authoring" / f"{page}.{name}.json"
                    if name == "precomplete-quality":
                        payload = {
                            "schema": (
                                WORKFLOW.AUTHORING.AUTHORING_PROVENANCE.EVIDENCE.QUALITY_REPORT_SCHEMA
                            ),
                            "status": "passed",
                            "stage": "final",
                            "summary": {"errors": 0, "warnings": 0},
                            "source_fingerprint": {
                                "algorithm": "sha256",
                                "file_count": 1,
                                "files": [
                                    {"file": svg.name, "sha256": WORKFLOW.sha256(svg)}
                                ],
                            },
                        }
                    elif name == "precomplete-financial-text":
                        payload = {
                            "schema": "catalyst.finance-text-integrity.v1",
                            "status": "passed",
                            "source": str(svg.resolve()),
                            "source_fingerprint": {
                                "file_count": 1,
                                "files": [
                                    {"file": svg.name, "sha256": WORKFLOW.sha256(svg)}
                                ],
                            },
                            "failures": [],
                        }
                    else:
                        payload = {"status": "passed"}
                    WORKFLOW.write_json(report, payload)
                    return report

                return run

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=gate("precomplete-financial-text"),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_quality",
                    side_effect=gate("precomplete-quality"),
                ),
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=gate("precomplete-geometry"),
                ),
            ):
                WORKFLOW.AUTHORING.freeze(project, "P01")

            state = WORKFLOW.load_state(project, create=False)
            assert state is not None
            WORKFLOW.reconcile(project, state)
            self.assertEqual("render-pending", state["pages"]["P01"]["status"])

            render = project / "analysis/renders/P01.png"
            render.parent.mkdir(parents=True)
            render.write_bytes(b"png")
            WORKFLOW.AUTHORING.EXECUTION_JOURNAL.append_events(
                project, "P01", [("render", render)]
            )
            WORKFLOW.reconcile(project, state)
            self.assertEqual("review-ready", state["pages"]["P01"]["status"])
            state["pages"]["P02"]["status"] = "candidate-work"
            review_action = WORKFLOW.sequential_main_action(project, state)
            self.assertEqual("review-authored-page", review_action["kind"])
            self.assertEqual("P01", review_action["page"])
            self.assertNotIn("completion_schema", review_action)
            self.assertEqual("decide", review_action["decision_argv"]["pass"][-3])
            self.assertEqual("pass", review_action["decision_argv"]["pass"][-1])

            WORKFLOW.AUTHORING.review(project, "P01")
            WORKFLOW.reconcile(project, state)
            self.assertEqual("completion-pending", state["pages"]["P01"]["status"])
            resumed = WORKFLOW.sequential_main_action(project, state)
            self.assertEqual("complete-reviewed-page", resumed["kind"])
            self.assertEqual("decide", resumed["argv"][-3])
            self.assertEqual("pass", resumed["argv"][-1])

            WORKFLOW.AUTHORING.complete(project, "P01")
            WORKFLOW.reconcile(project, state)
            self.assertEqual("completed", state["pages"]["P01"]["status"])

    def test_multiple_review_ready_pages_complete_one_page_without_contact_sheet(self) -> None:
        from PIL import Image

        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            state["pages"]["P01"]["status"] = "completed"
            for page in ("P02", "P03", "P04", "P05"):
                state["pages"][page]["status"] = "review-ready"
                render = project / "analysis" / "renders" / f"{page}.png"
                render.parent.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (160, 90), "white").save(render)
            state["pages"]["P06"]["status"] = "candidate-work"

            action = WORKFLOW.sequential_main_action(project, state)

            self.assertEqual("review-authored-page", action["kind"])
            self.assertEqual("P02", action["page"])
            self.assertIn("review_surface", action)
            self.assertNotIn("completion_schema", action)
            self.assertEqual("pass", action["decision_argv"]["pass"][-1])

    def test_completion_commits_under_one_short_lock_then_drives_unlocked(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = (Path(raw) / "project").resolve()
            active = {"lock": False}
            events: list[str] = []

            class Lock:
                def __enter__(self):
                    self.assertFalse(active["lock"])
                    active["lock"] = True
                    events.append("lock-enter")

                def __exit__(self, *_args: object) -> None:
                    events.append("lock-exit")
                    active["lock"] = False

                @staticmethod
                def assertFalse(value: bool) -> None:
                    if value:
                        raise AssertionError("completion acquired a nested project lock")

            stage = mock.Mock()

            def commit(
                _project: Path,
                _completion: dict[str, object],
                *,
                repair_commit: bool = False,
            ):
                self.assertFalse(repair_commit)
                self.assertTrue(active["lock"])
                events.append("commit")
                return WORKFLOW.Transition.continue_with("drive")

            stage.complete.side_effect = commit
            stage.semantic_completion_bindings.return_value = {
                "complete-planning": {
                    "stage": "planning",
                    "compile_kinds": frozenset({"compile-planning-contract"}),
                }
            }
            issued_action: dict[str, object] = {
                "kind": "compile-planning-contract",
                "read_paths": [],
                "completion_schema": {"type": "object"},
            }
            fingerprint = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project,
                "complete-planning",
                issued_action,
            )

            def unlocked_drive(_project: Path) -> dict[str, object]:
                self.assertFalse(active["lock"])
                events.append("drive")
                return {"schema": WORKFLOW.SCHEMA, "status": "ready"}

            with (
                mock.patch.object(WORKFLOW, "project_workflow_lock", return_value=Lock()),
                mock.patch.object(WORKFLOW, "planning_stage", return_value=stage),
                mock.patch.object(
                    WORKFLOW,
                    "_advance_stages",
                    return_value={"stage": "planning", "action": issued_action},
                ),
                mock.patch.object(WORKFLOW, "drive", side_effect=unlocked_drive),
            ):
                result = WORKFLOW.complete_planning(
                    project,
                    {"slides": []},
                    action_fingerprint=fingerprint,
                )

            self.assertEqual("ready", result["status"])
            self.assertEqual(["lock-enter", "commit", "lock-exit", "drive"], events)

    def test_authoring_missing_inputs_publish_prepare_action_without_running_external_work_under_lock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=4)
            (project / "analysis/page-context/P01.usage.json").unlink()
            (project / "analysis/layout-geometry/P01.scaffold.json").unlink()

            with mock.patch.object(
                WORKFLOW,
                "prepare_candidate_inputs",
                side_effect=AssertionError("candidate preparation ran inside advance"),
            ) as prepare:
                result = WORKFLOW.advance(project)

            prepare.assert_not_called()
            action = result["action"]
            self.assertEqual("prepare-candidate-inputs", action["kind"])
            self.assertEqual("deterministic-command", action["boundary"])
            self.assertIn("P01", action["argv"])
            self.assertIn(
                str(project / "analysis/page-context/P01.usage.json"),
                action["output_paths"],
            )

    def test_authoring_driver_executes_candidate_preparation_after_releasing_workflow_lock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            context = project / "analysis/page-context/P01.usage.json"
            scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
            context.unlink()
            scaffold.unlink()
            active = {"lock": False}

            class Lock:
                def __enter__(self):
                    if active["lock"]:
                        raise AssertionError("nested project workflow lock")
                    active["lock"] = True

                def __exit__(self, *_args: object) -> None:
                    active["lock"] = False

            def execute(argv: list[str], **_kwargs: object) -> mock.Mock:
                self.assertFalse(active["lock"])
                self.assertEqual("prepare-candidate-inputs", argv[4])
                with WORKFLOW.project_workflow_lock(project):
                    self.assertTrue(active["lock"])
                context.write_text("{}\n", encoding="utf-8")
                scaffold.write_text("{}\n", encoding="utf-8")
                return mock.Mock(returncode=0, output_tail="prepared")

            with (
                mock.patch.object(WORKFLOW, "project_workflow_lock", return_value=Lock()),
                mock.patch.object(
                    WORKFLOW.WORKFLOW_DRIVER.executor,
                    "run",
                    side_effect=execute,
                ),
            ):
                result = WORKFLOW.drive(project)

            self.assertEqual("complete-authoring-candidates", result["action"]["kind"])
            self.assertEqual(
                ["prepare-candidate-inputs"],
                [step["kind"] for step in result["deterministic_drive"]["executed"]],
            )

    def test_authoring_integration_prepares_authoritative_inputs_outside_workflow_lock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=3)
            initial = WORKFLOW.advance(project)
            candidate = next(
                item for item in initial["dispatches"] if item["page"] == "P02"
            )
            identifier = str(candidate["candidate_id"])
            WORKFLOW.mark_candidate_work_started(project, identifier)
            output = project / str(candidate["output_path"])
            output.write_text("<svg/>\n", encoding="utf-8")
            record, report = candidate_check_result(project, output, identifier)
            with mock.patch.object(
                WORKFLOW.AUTHORING,
                "check_candidate_source",
                return_value=(record, report),
            ):
                WORKFLOW.mark_candidate_ready(project, identifier)

            active = {"lock": False}

            class Lock:
                def __enter__(self):
                    if active["lock"]:
                        raise AssertionError("nested project workflow lock")
                    active["lock"] = True

                def __exit__(self, *_args: object) -> None:
                    active["lock"] = False

            def prepare(_project: Path, page: str) -> dict[str, object]:
                self.assertFalse(active["lock"])
                with WORKFLOW.project_workflow_lock(_project):
                    self.assertTrue(active["lock"])
                return {
                    "page": page,
                    "kind": "authoritative",
                    "page_context": str(
                        _project / f"analysis/page-context/{page}.usage.json"
                    ),
                    "page_scaffold": str(
                        _project / f"analysis/layout-geometry/{page}.scaffold.json"
                    ),
                }

            with (
                mock.patch.object(WORKFLOW, "project_workflow_lock", return_value=Lock()),
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    side_effect=prepare,
                ) as prepare_inputs,
                mock.patch.object(WORKFLOW.AUTHORING, "submit", return_value={"status": "review-ready"}) as submit,
            ):
                result = WORKFLOW.integrate_candidate(project, identifier)

            prepare_inputs.assert_called_once_with(project, "P02")
            submit.assert_called_once_with(
                project,
                "P02",
                candidate_source=output,
                render_backend="engine",
            )
            self.assertEqual("review-ready", result["status"])

    def test_nonfirst_main_page_prepares_authoritative_scaffold_before_model_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            state["pages"]["P01"]["status"] = "completed"
            state["pages"]["P02"]["status"] = "pending"
            WORKFLOW.write_json(WORKFLOW.state_path(project), state)
            (project / "analysis/layout-geometry/P02.scaffold.json").unlink(missing_ok=True)

            with (
                mock.patch.object(
                    WORKFLOW.AUTHORING,
                    "requires_page_candidate",
                    return_value=False,
                ),
                mock.patch.object(
                    WORKFLOW,
                    "prepare_authoritative_inputs",
                    side_effect=AssertionError("authoritative preparation ran inside advance"),
                ) as prepare,
            ):
                result = WORKFLOW.advance(project)

            prepare.assert_not_called()
            self.assertEqual("prepare-authoritative-inputs", result["action"]["kind"])
            self.assertEqual("P02", result["action"]["page"])
            self.assertEqual("deterministic-command", result["action"]["boundary"])

    def test_template_fallback_gates_and_drive_run_outside_workflow_lock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_template_fallback_project(Path(raw) / "project")
            completion = self.template_fallback_completion(project, "同意 style-only")
            active = {"lock": False}
            events: list[str] = []

            class Lock:
                def __enter__(self):
                    if active["lock"]:
                        raise AssertionError("template fallback acquired a nested lock")
                    active["lock"] = True
                    events.append("lock-enter")

                def __exit__(self, *_args: object) -> None:
                    events.append("lock-exit")
                    active["lock"] = False

            def passed_gate(script: Path, gate_project: Path, _label: str) -> dict[str, object]:
                self.assertFalse(active["lock"], "external gate ran under workflow lock")
                events.append(f"gate:{script.stem}")
                output = gate_project / "analysis" / (
                    "intake_guidance_report.json"
                    if script == WORKFLOW.PROJECT_MANAGER.INTAKE_GUIDANCE_SCRIPT
                    else "preference_confirmation_report.json"
                )
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('{"status":"passed"}\n', encoding="utf-8")
                return {"status": "passed"}

            def unlocked_drive(_project: Path) -> dict[str, object]:
                self.assertFalse(active["lock"], "drive ran under workflow lock")
                events.append("drive")
                return {"schema": WORKFLOW.SCHEMA, "status": "ready"}

            with (
                mock.patch.object(WORKFLOW, "project_workflow_lock", return_value=Lock()),
                mock.patch.object(
                    WORKFLOW.PROJECT_MANAGER,
                    "run_project_gate",
                    side_effect=passed_gate,
                ),
                mock.patch.object(WORKFLOW, "drive", side_effect=unlocked_drive),
            ):
                result = WORKFLOW.complete_template_style_fallback(project, completion)

            self.assertEqual("ready", result["status"])
            self.assertEqual(2, events.count("lock-enter"))
            self.assertEqual(2, events.count("lock-exit"))
            self.assertEqual("drive", events[-1])
            self.assertEqual(
                ["gate:intake_guidance_gate", "gate:preference_contract_gate"],
                [event for event in events if event.startswith("gate:")],
            )
            approval = json.loads(
                (project / "analysis/template_style_fallback_approval.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                {
                    relative: WORKFLOW.sha256(project / relative)
                    for relative in approval["canonical_artifact_sha256"]
                },
                approval["canonical_artifact_sha256"],
            )
            receipt = json.loads(
                (project / "analysis/create_contract_receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                WORKFLOW.sha256(project / "analysis/intake_guidance_report.json"),
                receipt["intake_report_sha256"],
            )
            self.assertEqual(
                WORKFLOW.sha256(
                    project / "analysis/preference_confirmation_report.json"
                ),
                receipt["preference_report_sha256"],
            )

    def test_template_fallback_gate_failure_keeps_canonical_files_retryable(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_template_fallback_project(Path(raw) / "project")
            completion = self.template_fallback_completion(project, "同意 style-only")
            managed = [
                project / "intake_assessment.json",
                project / "presentation_spec.json",
                project / "analysis/intake_guidance_report.json",
                project / "analysis/preference_confirmation_report.json",
                project / "analysis/create_contract_receipt.json",
            ]
            before = {path: path.read_bytes() for path in managed}

            def fail_second_gate(
                script: Path,
                gate_project: Path,
                _label: str,
            ) -> dict[str, object]:
                if script == WORKFLOW.PROJECT_MANAGER.PREFERENCE_GATE_SCRIPT:
                    raise RuntimeError("synthetic template fallback gate failure")
                output = gate_project / "analysis/intake_guidance_report.json"
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('{"status":"passed"}\n', encoding="utf-8")
                return {"status": "passed"}

            with mock.patch.object(
                WORKFLOW.PROJECT_MANAGER,
                "run_project_gate",
                side_effect=fail_second_gate,
            ):
                with self.assertRaisesRegex(RuntimeError, "synthetic template fallback"):
                    WORKFLOW.complete_template_style_fallback(project, completion)

            self.assertEqual(before, {path: path.read_bytes() for path in managed})
            self.assertFalse(
                (project / "analysis/template_style_fallback_approval.json").exists()
            )

            def passed_gate(script: Path, gate_project: Path, _label: str) -> dict[str, object]:
                output = gate_project / "analysis" / (
                    "intake_guidance_report.json"
                    if script == WORKFLOW.PROJECT_MANAGER.INTAKE_GUIDANCE_SCRIPT
                    else "preference_confirmation_report.json"
                )
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('{"status":"passed"}\n', encoding="utf-8")
                return {"status": "passed"}

            with (
                mock.patch.object(
                    WORKFLOW.PROJECT_MANAGER,
                    "run_project_gate",
                    side_effect=passed_gate,
                ),
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
            ):
                retried = WORKFLOW.complete_template_style_fallback(project, completion)

            self.assertEqual("ready", retried["status"])
            approval = json.loads(
                (project / "analysis/template_style_fallback_approval.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("approved", approval["status"])

    def test_concurrent_template_fallback_completions_cannot_overwrite_winner(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_template_fallback_project(Path(raw) / "project")
            first = self.template_fallback_completion(project, "同意第一份确认")
            second = {
                **first,
                "user_response": "同意第二份并发确认",
                "user_response_received_at": "2026-08-27T09:01:06+08:00",
            }
            intake_gate_barrier = threading.Barrier(2)

            def passed_gate(script: Path, gate_project: Path, _label: str) -> dict[str, object]:
                if script == WORKFLOW.PROJECT_MANAGER.INTAKE_GUIDANCE_SCRIPT:
                    intake_gate_barrier.wait(timeout=5)
                    output_name = "intake_guidance_report.json"
                else:
                    output_name = "preference_confirmation_report.json"
                output = gate_project / "analysis" / output_name
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('{"status":"passed"}\n', encoding="utf-8")
                return {"status": "passed"}

            def submit(payload: dict[str, object]) -> tuple[str, str]:
                response = str(payload["user_response"])
                try:
                    WORKFLOW.complete_template_style_fallback(project, payload)
                except (RuntimeError, ValueError) as exc:
                    return response, f"error:{exc}"
                return response, "ok"

            with (
                mock.patch.object(
                    WORKFLOW.PROJECT_MANAGER,
                    "run_project_gate",
                    side_effect=passed_gate,
                ),
                mock.patch.object(
                    WORKFLOW,
                    "drive",
                    return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
                ),
                ThreadPoolExecutor(max_workers=2) as executor,
            ):
                outcomes = list(executor.map(submit, (first, second)))

            winners = [response for response, status in outcomes if status == "ok"]
            errors = [status for _response, status in outcomes if status.startswith("error:")]
            self.assertEqual(1, len(winners), outcomes)
            self.assertEqual(1, len(errors), outcomes)
            approval = json.loads(
                (project / "analysis/template_style_fallback_approval.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(winners[0], approval["user_response"])

    def test_template_fallback_rejects_evidence_changed_while_gates_run(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_template_fallback_project(Path(raw) / "project")
            completion = self.template_fallback_completion(project, "同意 style-only")
            managed = [
                project / "intake_assessment.json",
                project / "presentation_spec.json",
                project / "analysis/intake_guidance_report.json",
                project / "analysis/preference_confirmation_report.json",
                project / "analysis/create_contract_receipt.json",
            ]
            before = {path: path.read_bytes() for path in managed}
            tampered = False

            def passed_gate(script: Path, gate_project: Path, _label: str) -> dict[str, object]:
                nonlocal tampered
                if not tampered:
                    tampered = True
                    failure_report = project / "analysis/template_prepare_report.json"
                    payload = json.loads(failure_report.read_text(encoding="utf-8"))
                    payload["issues"] = ["evidence changed while approval was compiling"]
                    failure_report.write_text(json.dumps(payload) + "\n", encoding="utf-8")
                output = gate_project / "analysis" / (
                    "intake_guidance_report.json"
                    if script == WORKFLOW.PROJECT_MANAGER.INTAKE_GUIDANCE_SCRIPT
                    else "preference_confirmation_report.json"
                )
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('{"status":"passed"}\n', encoding="utf-8")
                return {"status": "passed"}

            with mock.patch.object(
                WORKFLOW.PROJECT_MANAGER,
                "run_project_gate",
                side_effect=passed_gate,
            ):
                with self.assertRaisesRegex(ValueError, "stale or mismatched"):
                    WORKFLOW.complete_template_style_fallback(project, completion)

            self.assertEqual(before, {path: path.read_bytes() for path in managed})
            self.assertFalse(
                (project / "analysis/template_style_fallback_approval.json").exists()
            )

    def test_changed_planning_completion_cannot_supersede_before_first_drive(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            action = WORKFLOW.advance(project)["action"]
            fingerprint = action["semantic_action_fingerprint"]
            first = self.planning_slot_payload()
            changed = {**first, "core_message": "并发提交不应覆盖首个已提交方案"}

            def interleaved_drive(_project: Path) -> dict[str, object]:
                with self.assertRaisesRegex(ValueError, "stale semantic action"):
                    WORKFLOW.complete_planning(
                        project,
                        changed,
                        action_fingerprint=fingerprint,
                    )
                return {"schema": WORKFLOW.SCHEMA, "status": "ready"}

            with mock.patch.object(
                WORKFLOW,
                "drive",
                side_effect=interleaved_drive,
            ):
                result = WORKFLOW.complete_planning(
                    project,
                    first,
                    action_fingerprint=fingerprint,
                )

            self.assertEqual("ready", result["status"])
            self.assertEqual(
                WORKFLOW.PLANNING.normalize_planning_completion(project, first),
                json.loads(
                    (project / "analysis/planning_semantic_input.json").read_text(
                        encoding="utf-8"
                    )
                ),
            )

    def test_semantic_completion_rejects_changed_issued_read_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            action = WORKFLOW.advance(project)["action"]
            fingerprint = action["semantic_action_fingerprint"]
            facts_path = project / "facts.json"
            facts = json.loads(facts_path.read_text(encoding="utf-8"))
            facts["audit_mutation"] = "changed after the model action was issued"
            facts_path.write_text(json.dumps(facts) + "\n", encoding="utf-8")

            with self.assertRaisesRegex(
                ValueError, "issued action inputs or completion_schema changed"
            ):
                WORKFLOW.complete_planning(
                    project,
                    self.planning_slot_payload(),
                    action_fingerprint=fingerprint,
                )

            self.assertFalse(
                (project / "analysis/planning_semantic_input.json").exists()
            )

    def test_semantic_action_fingerprint_binds_canonical_completion_schema(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "input.json"
            source.write_text('{"value":1}\n', encoding="utf-8")
            action = {
                "read_paths": [str(source)],
                "completion_schema": {
                    "type": "object",
                    "properties": {
                        "claim": {"type": "string"},
                        "confidence": {"type": "number"},
                    },
                },
            }
            reordered = {
                **action,
                "completion_schema": {
                    "properties": {
                        "confidence": {"type": "number"},
                        "claim": {"type": "string"},
                    },
                    "type": "object",
                },
            }
            breaking = {
                **action,
                "completion_schema": {
                    "type": "object",
                    "properties": {
                        "claim": {"type": "number"},
                        "confidence": {"type": "number"},
                    },
                },
            }

            original_fingerprint = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project, "complete-planning", action
            )
            reordered_fingerprint = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project, "complete-planning", reordered
            )
            breaking_fingerprint = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project, "complete-planning", breaking
            )

            self.assertEqual(original_fingerprint, reordered_fingerprint)
            self.assertNotEqual(original_fingerprint, breaking_fingerprint)

    def test_semantic_completion_rejects_changed_issued_completion_schema(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            action = WORKFLOW.advance(project)["action"]
            fingerprint = action["semantic_action_fingerprint"]
            breaking_schema = {
                "type": "object",
                "properties": {"breaking": {"type": "number"}},
                "required": ["breaking"],
                "additionalProperties": False,
            }

            with (
                mock.patch.object(
                    WORKFLOW.PLANNING,
                    "planning_completion_schema",
                    return_value=breaking_schema,
                ),
                self.assertRaisesRegex(
                    ValueError, "issued action inputs or completion_schema changed"
                ),
            ):
                WORKFLOW.complete_planning(
                    project,
                    self.planning_slot_payload(),
                    action_fingerprint=fingerprint,
                )

            self.assertFalse(
                (project / "analysis/planning_semantic_input.json").exists()
            )

    def test_semantic_action_rejects_missing_or_non_object_completion_schema(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "input.json"
            source.write_text('{"value":1}\n', encoding="utf-8")
            for completion_schema in (None, [], "object"):
                with self.subTest(completion_schema=completion_schema):
                    action: dict[str, object] = {"read_paths": [str(source)]}
                    if completion_schema is not None:
                        action["completion_schema"] = completion_schema
                    with self.assertRaisesRegex(
                        RuntimeError, "completion_schema must be an object"
                    ):
                        WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                            project, "complete-planning", action
                        )

    def test_semantic_action_rejects_a_declared_missing_read_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            action = {
                "read_paths": [str(project / "missing-input.json")],
                "completion_schema": {"type": "object"},
                "completion_command": [
                    "python",
                    "engine.py",
                    "complete-planning",
                    "--completion-json",
                    "<JSON>",
                ],
            }

            with self.assertRaisesRegex(RuntimeError, "read path is missing"):
                WORKFLOW.SEMANTIC_COMPLETIONS.bind_action(project, action)

    def test_semantic_binder_rejects_an_arbitrary_completion_file_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "input.json"
            source.write_text('{"value":1}\n', encoding="utf-8")
            arbitrary = "relative/completion.json"
            action = {
                "read_paths": [str(source)],
                "completion_schema": {"type": "object"},
                "input_paths": [arbitrary],
                "completion_file": arbitrary,
                "completion_command": [
                    "python",
                    "engine.py",
                    "complete-planning",
                    "--completion-file",
                    arbitrary,
                ],
            }

            with self.assertRaisesRegex(RuntimeError, "project-local placeholder"):
                WORKFLOW.SEMANTIC_COMPLETIONS.bind_action(project, action)

    def test_semantic_action_rebinding_replaces_the_argv_fingerprint(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "input.json"
            source.write_text('{"value":1}\n', encoding="utf-8")
            action = {
                "read_paths": [str(source)],
                "completion_schema": {"type": "object"},
                "completion_command": [
                    "python",
                    "engine.py",
                    "complete-planning",
                    "--action-fingerprint",
                    "0" * 64,
                    "--completion-json",
                    "<JSON>",
                ],
            }

            WORKFLOW.SEMANTIC_COMPLETIONS.bind_action(project, action)

            fingerprint = action["semantic_action_fingerprint"]
            command = action["completion_command"]
            index = command.index("--action-fingerprint")
            self.assertEqual(fingerprint, command[index + 1])
            self.assertEqual(1, command.count("--action-fingerprint"))

    def test_structured_template_planning_binds_the_manifest_that_shapes_its_schema(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/scale_readiness_report.json").unlink()
            self.write_usable_planning_facts(project, 2)
            spec = json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )
            spec["template_adherence"] = "strict"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec) + "\n", encoding="utf-8"
            )
            manifest = project / "template_source/template_manifest.json"
            manifest.parent.mkdir(parents=True)
            manifest.write_text(
                json.dumps(
                    {
                        "prototypes": [
                            {"id": "hero", "source_slide": 1, "role": "cover"}
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            WORKFLOW._configure_planning_runtime()
            payload = WORKFLOW.PLANNING_STAGE_RUNTIME.planning_action(
                project,
                ready_next_action="compile-planning-contract",
                output_paths=[],
            )
            action = WORKFLOW.with_resource_policy(
                project,
                {"schema": WORKFLOW.SCHEMA, "status": "waiting", **payload},
            )["action"]
            self.assertEqual("complete-planning", action["kind"])
            self.assertNotIn(str(manifest), action["read_paths"])
            before = action["semantic_action_fingerprint"]
            manifest.write_text(
                '{"prototypes":[{"id":"changed","source_slide":2}]}\n',
                encoding="utf-8",
            )
            after = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project,
                "complete-planning",
                action,
            )
            self.assertEqual(before, after)

    def test_research_build_context_package_binds_spec_and_assessment_schema_sources(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            assessment = project / "context_assessment.json"
            assessment.write_text(
                '{"required_topics":[{"topic_id":"T01","topic":"定位"}],"gaps":[]}\n',
                encoding="utf-8",
            )
            normalized = project / "analysis/context-orchestration/member_normalized.json"
            normalized.parent.mkdir(parents=True, exist_ok=True)
            normalized.write_text('{"facts":[],"sources":[]}\n', encoding="utf-8")
            action = WORKFLOW.context_model_work_action(
                project,
                kind="synthesize-context-package",
                route="research-build",
                read_paths=[normalized],
            )
            WORKFLOW.SEMANTIC_COMPLETIONS.bind_action(project, action)
            self.assertIn(str(project / "presentation_spec.json"), action["read_paths"])
            self.assertIn(str(assessment), action["read_paths"])
            before = action["semantic_action_fingerprint"]

            assessment.write_text(
                '{"required_topics":[{"topic_id":"T02","topic":"竞争"}],"gaps":[]}\n',
                encoding="utf-8",
            )
            after = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project,
                "complete-context-package",
                action,
            )
            self.assertNotEqual(before, after)

    def test_research_build_keeps_unselected_bounded_gaps_with_the_main_agent(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [
                            {"topic_id": "T01", "topic": "市场趋势"},
                            {"topic_id": "T02", "topic": "竞争对标"},
                        ],
                        "gaps": [
                            {"gap_id": "G01", "topic_id": "T01"},
                            {"gap_id": "G02", "topic_id": "T02"},
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            research_plan = project / "research_plan.json"
            research_plan.write_text(
                json.dumps(
                    {
                        "questions": [
                            {"question_id": "Q01", "gap_id": "G01"},
                            {"question_id": "Q02", "gap_id": "G02"},
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            route_path = (
                project
                / "analysis/context-orchestration/context_route_plan.json"
            )
            route_path.parent.mkdir(parents=True, exist_ok=True)
            route_path.write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "bounded_gap_ids": ["G02"],
                        "selected_tasks": [
                            {
                                "task_id": "CTX-01",
                                "skill_id": "market-research-report",
                                "gap_ids": ["G01"],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            normalized = project / "analysis/context-orchestration/member_normalized.json"
            normalized.write_text('{"facts":[],"sources":[]}\n', encoding="utf-8")

            action = WORKFLOW.context_model_work_action(
                project,
                kind="synthesize-context-package",
                route="research-build",
                read_paths=[route_path, normalized],
            )

            self.assertEqual(["G02"], action["bounded_gap_ids"])
            self.assertEqual(1, action["research_budget"]["question_count"])
            self.assertIn(str(research_plan), action["read_paths"])
            self.assertNotIn("compact_context_worker", action)
            self.assertIn(
                "Do not invoke or simulate any other professional Skill",
                action["instruction"],
            )

    def test_context_package_action_rejects_a_missing_required_assessment(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            (project / "context_assessment.json").unlink()
            normalized = project / "analysis/context-orchestration/member_normalized.json"
            normalized.parent.mkdir(parents=True, exist_ok=True)
            normalized.write_text('{"facts":[],"sources":[]}\n', encoding="utf-8")
            action = WORKFLOW.context_model_work_action(
                project,
                kind="synthesize-context-package",
                route="research-build",
                read_paths=[normalized],
            )
            self.assertIn(str(project / "context_assessment.json"), action["read_paths"])

            with self.assertRaisesRegex(RuntimeError, "read path is missing"):
                WORKFLOW.SEMANTIC_COMPLETIONS.bind_action(project, action)

    def test_final_scale_repair_commits_real_planning_completion_and_reopens_gates(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            self.write_usable_planning_facts(project, 20)
            self.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_draft_report.json",
                require_approval=False,
            )
            self.write_fresh_storyboard_report(
                project,
                project / "analysis/storyboard_approval_report.json",
                require_approval=True,
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_draft_report.json",
                require_storyboard_approval=False,
            )
            scale_report = project / "analysis/scale_readiness_report.json"
            scale_report.write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "evidence_budget": {
                            "available_usable_facts": 20,
                            "unique_sourced_facts": 15,
                        },
                        "failures": ["final Scale rejected the current Planning semantics"],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            current = WORKFLOW.advance(project)
            self.assertEqual("complete-scale-readiness", current["action"]["kind"])
            issued, transitioned = WORKFLOW._command_failed(
                project,
                current,
                current["action"],
                {
                    "kind": "complete-scale-readiness",
                    "argv": current["action"]["argv"],
                    "returncode": 1,
                    "output_tail": "final Scale rejected the current Planning semantics",
                },
            )
            self.assertFalse(transitioned)
            assert issued is not None
            repair = issued["action"]
            self.assertEqual("repair-complete-scale-readiness-input", repair["kind"])
            required = {
                project / "presentation_spec.json",
                project / "analysis/planning_execution_contract.json",
                project / "analysis/planning_semantic_input.json",
            }
            self.assertTrue(required.issubset({Path(value) for value in repair["read_paths"]}))
            self.assertNotIn(
                project / "evidence_map.json",
                {Path(value) for value in repair["read_paths"]},
            )
            self.assertNotIn(project / "deck_plan.json", {Path(value) for value in repair["read_paths"]})
            self.assertNotIn(scale_report, {Path(value) for value in repair["read_paths"]})
            self.assertNotIn(
                project / "analysis/storyboard_draft_report.json",
                {Path(value) for value in repair["read_paths"]},
            )
            self.assertNotIn(
                project / "analysis/scale_readiness_draft_report.json",
                {Path(value) for value in repair["read_paths"]},
            )

            forged_context_fingerprint = WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                project,
                "complete-context-package",
                {
                    "read_paths": [
                        str(project / "presentation_spec.json"),
                        str(project / "analysis/context_package_report.json"),
                        str(project / "facts.json"),
                        str(project / "evidence_map.json"),
                    ],
                    "completion_schema": {"type": "object"},
                },
            )
            with self.assertRaisesRegex(ValueError, "stale semantic action"):
                WORKFLOW.complete_context_package(
                    project,
                    {},
                    action_fingerprint=forged_context_fingerprint,
                )

            canonical = json.loads(
                (project / "analysis/planning_semantic_input.json").read_text(
                    encoding="utf-8"
                )
            )
            completion = self.planning_slot_payload(slides=6, canonical=canonical)
            completion["slides"]["P02"]["key_message"] = "修复后的 Planning 判断"
            with mock.patch.object(
                WORKFLOW,
                "drive",
                return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
            ):
                completed = WORKFLOW.complete_planning(
                    project,
                    completion,
                    action_fingerprint=repair["semantic_action_fingerprint"],
                )

            self.assertEqual("ready", completed["status"])
            self.assertEqual(
                "修复后的 Planning 判断",
                json.loads(
                    (project / "analysis/planning_semantic_input.json").read_text(
                        encoding="utf-8"
                    )
                )["slides"][1]["key_message"],
            )
            next_action = WORKFLOW.advance(project)["action"]
            self.assertEqual("complete-storyboard-draft", next_action["kind"])

    def test_storyboard_repair_fingerprint_rejects_changed_presentation_spec(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            self.write_usable_planning_facts(project, 20)
            storyboard_report = project / "analysis/storyboard_draft_report.json"
            storyboard_report.write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "failures": ["Storyboard rejected the current Planning semantics"],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            current = WORKFLOW.advance(project)
            self.assertEqual("complete-storyboard-draft", current["action"]["kind"])
            issued, transitioned = WORKFLOW._command_failed(
                project,
                current,
                current["action"],
                {
                    "kind": "complete-storyboard-draft",
                    "argv": current["action"]["argv"],
                    "returncode": 1,
                    "output_tail": "Storyboard rejected the current Planning semantics",
                },
            )
            self.assertFalse(transitioned)
            assert issued is not None
            repair = issued["action"]
            self.assertEqual("repair-complete-storyboard-draft-input", repair["kind"])
            execution = project / "analysis/planning_execution_contract.json"
            self.assertIn(str(execution), repair["read_paths"])
            self.assertNotIn(str(project / "facts.json"), repair["read_paths"])
            self.assertNotIn(str(project / "evidence_map.json"), repair["read_paths"])
            self.assertNotIn(str(storyboard_report), repair["read_paths"])

            spec_path = project / "presentation_spec.json"
            spec = json.loads(spec_path.read_text(encoding="utf-8"))
            spec["post_issue_mutation"] = True
            spec_path.write_text(
                json.dumps(spec) + "\n", encoding="utf-8"
            )
            canonical = json.loads(
                (project / "analysis/planning_semantic_input.json").read_text(
                    encoding="utf-8"
                )
            )
            completion = self.planning_slot_payload(slides=6, canonical=canonical)
            completion["slides"]["P02"]["key_message"] = "不应提交的过期修复"

            with self.assertRaisesRegex(ValueError, "stale semantic action"):
                WORKFLOW.complete_planning(
                    project,
                    completion,
                    action_fingerprint=repair["semantic_action_fingerprint"],
                )

            stored = json.loads(
                (project / "analysis/planning_semantic_input.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertNotEqual(
                "不应提交的过期修复",
                stored["slides"][1]["key_message"],
            )

    def test_storyboard_repair_commits_real_planning_completion(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            self.write_usable_planning_facts(project, 20)
            storyboard_report = project / "analysis/storyboard_draft_report.json"
            storyboard_report.write_text(
                json.dumps(
                    {
                        "status": "failed",
                        "failures": ["Storyboard rejected the current Planning semantics"],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_report.json",
                require_storyboard_approval=True,
            )
            current = WORKFLOW.advance(project)
            self.assertEqual("complete-storyboard-draft", current["action"]["kind"])
            issued, transitioned = WORKFLOW._command_failed(
                project,
                current,
                current["action"],
                {
                    "kind": "complete-storyboard-draft",
                    "argv": current["action"]["argv"],
                    "returncode": 1,
                    "output_tail": "Storyboard rejected the current Planning semantics",
                },
            )
            self.assertFalse(transitioned)
            assert issued is not None
            repair = issued["action"]
            self.assertEqual("repair-complete-storyboard-draft-input", repair["kind"])

            canonical = json.loads(
                (project / "analysis/planning_semantic_input.json").read_text(
                    encoding="utf-8"
                )
            )
            completion = self.planning_slot_payload(slides=6, canonical=canonical)
            completion["slides"]["P02"]["key_message"] = (
                "Storyboard 真实返修后的 Planning 判断"
            )
            with mock.patch.object(
                WORKFLOW,
                "drive",
                return_value={"schema": WORKFLOW.SCHEMA, "status": "ready"},
            ):
                completed = WORKFLOW.complete_planning(
                    project,
                    completion,
                    action_fingerprint=repair["semantic_action_fingerprint"],
                )

            self.assertEqual("ready", completed["status"])
            self.assertEqual(
                "Storyboard 真实返修后的 Planning 判断",
                json.loads(
                    (project / "analysis/planning_semantic_input.json").read_text(
                        encoding="utf-8"
                    )
                )["slides"][1]["key_message"],
            )
            self.assertEqual(
                "complete-storyboard-draft",
                WORKFLOW.advance(project)["action"]["kind"],
            )

    def test_normal_changed_planning_completion_rejects_fresh_passed_report(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            self.write_usable_planning_facts(project, 20)
            self.write_fresh_scale_report(
                project,
                project / "analysis/scale_readiness_report.json",
                require_storyboard_approval=True,
            )
            semantic_path = project / "analysis/planning_semantic_input.json"
            before = semantic_path.read_bytes()
            completion = self.planning_slot_payload(
                slides=6,
                canonical=json.loads(before),
            )
            completion["slides"]["P02"]["key_message"] = (
                "普通 completion 不得覆盖已签署语义"
            )

            with self.assertRaisesRegex(ValueError, "already bound to passed reports"):
                WORKFLOW.planning_stage().complete(project, completion)

            self.assertEqual(before, semantic_path.read_bytes())

    def test_scale_failure_never_reopens_the_context_package(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            context_paths = (
                project / "analysis/context_package_contract.json",
                project / "analysis/context_package_report.json",
                project / "facts.json",
                project / "evidence_map.json",
            )
            before = {
                path: path.read_bytes()
                for path in context_paths
                if path.is_file()
            }
            current = {
                "stage": "planning",
                "action": {
                    "kind": "complete-scale-readiness",
                    "argv": ["python", "scale-gate.py"],
                    "read_paths": [str(project / "deck_plan.json")],
                    "input_paths": [],
                    "output_paths": [
                        str(project / "analysis/scale_readiness_report.json")
                    ],
                    "boundary": "deterministic-command",
                },
            }

            with mock.patch.object(WORKFLOW, "advance", return_value=current):
                issued, transitioned = WORKFLOW._command_failed(
                    project,
                    current,
                    current["action"],
                    {
                        "kind": "complete-scale-readiness",
                        "argv": current["action"]["argv"],
                        "returncode": 1,
                        "output_tail": "scale readiness gate failed: context_thin",
                    },
                )

            self.assertFalse(transitioned)
            assert issued is not None
            repair = issued["action"]
            self.assertEqual("repair-complete-scale-readiness-input", repair["kind"])
            self.assertIn("complete-planning", repair["completion_command"])
            self.assertEqual(
                before,
                {
                    path: path.read_bytes()
                    for path in context_paths
                    if path.is_file()
                },
            )

    def test_changed_context_completion_cannot_supersede_before_first_drive(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            (project / "intake_assessment.json").write_text(
                '{"material_inventory":[]}\n', encoding="utf-8"
            )
            action = WORKFLOW.advance(project)["action"]
            fingerprint = action["semantic_action_fingerprint"]
            first = {
                "topics": [
                    {
                        "topic": "公司定位",
                        "criticality": "critical",
                        "gaps": [],
                    }
                ]
            }
            changed = {
                "topics": [
                    {
                        "topic": "竞争格局",
                        "criticality": "critical",
                        "gaps": [],
                    }
                ]
            }

            def interleaved_drive(_project: Path) -> dict[str, object]:
                with self.assertRaisesRegex(ValueError, "stale semantic action"):
                    WORKFLOW.complete_context_plan(
                        project,
                        changed,
                        action_fingerprint=fingerprint,
                    )
                return {"schema": WORKFLOW.SCHEMA, "status": "ready"}

            with mock.patch.object(
                WORKFLOW,
                "drive",
                side_effect=interleaved_drive,
            ):
                result = WORKFLOW.complete_context_plan(
                    project,
                    first,
                    action_fingerprint=fingerprint,
                )

            self.assertEqual("ready", result["status"])
            contract = json.loads(
                (project / "analysis/context_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("公司定位", contract["topics"][0]["topic"])

    def test_status_is_a_byte_for_byte_read_only_projection(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = (Path(raw) / "project").resolve()
            (project / "analysis").mkdir(parents=True)
            (project / "deck_plan.json").write_text(
                '{"slides":[{"slide_number":1}]}\n', encoding="utf-8"
            )
            state_path = project / "analysis" / "workflow_state.json"
            state_path.write_text(
                json.dumps(
                    {
                        "schema": WORKFLOW.SCHEMA,
                        "project": str(project),
                        "max_candidate_slots": WORKFLOW.MAX_CANDIDATE_SLOTS,
                        "pages": {"P01": {"page": "P01", "status": "pending"}},
                        "candidates": {},
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            before = {
                path.relative_to(project).as_posix(): path.read_bytes()
                for path in project.rglob("*")
                if path.is_file()
            }

            with mock.patch.object(
                WORKFLOW,
                "pre_authoring_action",
                side_effect=AssertionError("status compiled a domain action"),
            ):
                result = WORKFLOW.status(project)

            after = {
                path.relative_to(project).as_posix(): path.read_bytes()
                for path in project.rglob("*")
                if path.is_file()
            }
            self.assertEqual("available", result["status"])
            self.assertEqual(before, after)
            self.assertNotIn("analysis/.workflow-state.lock", after)

    def test_read_only_legacy_authoring_state_projection_does_not_write_page_count(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            state_path = WORKFLOW.state_path(project)
            state = WORKFLOW.load_state(project, create=True)
            assert state is not None
            state.pop("page_count")
            state_path.write_text(json.dumps(state) + "\n", encoding="utf-8")
            before = state_path.read_bytes()

            projected = WORKFLOW.load_state(project, create=False)

            self.assertIsNotNone(projected)
            self.assertEqual(2, projected["page_count"])
            self.assertEqual(before, state_path.read_bytes())

    def test_planning_completion_and_patch_retries_are_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            semantic = project / "analysis" / "planning_semantic_input.json"
            payload = WORKFLOW.PLANNING.migrate_legacy_planning_completion(
                self.complete_planning_payload()
            )
            WORKFLOW.write_json(semantic, payload)
            self.write_fresh_scale_report(
                project,
                project / "analysis" / "scale_readiness_report.json",
                require_storyboard_approval=True,
            )
            before = semantic.read_bytes()
            stage = WORKFLOW.planning_stage()

            stage.complete(project, self.planning_slot_payload())
            self.assertEqual(before, semantic.read_bytes())

            changed = self.planning_slot_payload()
            changed["slides"]["P02"]["key_message"] = (
                "changed after the current input was accepted"
            )
            with self.assertRaisesRegex(ValueError, "already bound"):
                stage.complete(project, changed)

            original_slide = dict(payload["slides"][0])
            replacement = {**original_slide, "title": "已修复标题"}
            payload["slides"][0] = replacement
            WORKFLOW.write_json(semantic, payload)
            stale_base = WORKFLOW.PLANNING.planning_slide_sha256(original_slide)
            stage.patch(
                project,
                {
                    "slide_index": 1,
                    "base_slide_sha256": stale_base,
                    "slide": replacement,
                },
            )
            self.assertEqual(payload, json.loads(semantic.read_text(encoding="utf-8")))

    def test_context_completion_retries_do_not_rebind_signed_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = (Path(raw) / "project").resolve()
            (project / "analysis").mkdir(parents=True)
            initial = WORKFLOW.CONTEXT.initial_context_plan_contract(
                {
                    "preliminary_context": {
                        "recognized_topics": ["行业规模"],
                        "gaps": [],
                    }
                }
            )
            WORKFLOW.write_json(project / "analysis/context_contract.json", initial)
            completion = {
                "topic_refinements": [
                    {"intake_topic_index": 1, "criticality": "critical"}
                ],
                "gap_refinements": [],
                "additional_topics": [],
            }
            stage = WORKFLOW.context_stage()
            stage.complete_plan(project, completion)
            contract = project / "analysis/context_contract.json"
            before = contract.read_bytes()
            route = project / "analysis/context-orchestration/context_route_plan.json"
            route.parent.mkdir(parents=True)
            route.write_text('{"route":"direct-transform"}\n', encoding="utf-8")

            stage.complete_plan(project, completion)
            self.assertEqual(before, contract.read_bytes())

            changed = {
                **completion,
                "additional_topics": [
                    {
                        "additional_topic": "竞争格局",
                        "criticality": "supporting",
                        "gaps": [],
                    }
                ],
            }
            with self.assertRaisesRegex(ValueError, "already bound"):
                stage.complete_plan(project, changed)

    def test_legacy_compiled_context_plan_fails_closed_without_digest(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = (Path(raw) / "project").resolve()
            (project / "analysis").mkdir(parents=True)
            legacy = {
                "schema": "catalyst.ppt-context-contract.v1",
                "topics": [
                    {
                        "topic": "行业规模",
                        "criticality": "critical",
                        "gaps": [],
                    }
                ],
            }
            WORKFLOW.write_json(project / "analysis/context_contract.json", legacy)

            with self.assertRaisesRegex(ValueError, "legacy signed topics"):
                WORKFLOW.context_stage().complete_plan(
                    project,
                    {
                        "topics": [
                            {
                                "topic": "行业规模",
                                "criticality": "critical",
                                "gaps": [],
                            }
                        ]
                    },
                )

            self.assertEqual(
                legacy,
                json.loads(
                    (project / "analysis/context_contract.json").read_text(
                        encoding="utf-8"
                    )
                ),
            )

    def test_closeout_stale_aggregate_report_reruns_the_single_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "quality-blocked",
                    "source_fingerprint": {"algorithm": "stale", "digest": "stale"},
                    "release_errors": [
                        WORKFLOW.REFINEMENT_CLOSEOUT._release_error(
                            "requested-page-missing-or-key-page-blank",
                            "P02 is missing",
                        )
                    ],
                },
            )

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("--prepare-review", action["argv"])

    def test_closeout_page_conversion_failure_offers_one_page_reopen(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=12)
            report_path = project / "analysis/refinement_closeout_report.json"
            WORKFLOW.write_json(report_path, {"status": "failed"})
            failure = {
                "kind": "page-native-conversion",
                "page": "P07",
                "svg_path": "svg_output/P07.svg",
                "svg_sha256": "a" * 64,
                "reason": "unsupported visual SVG element",
            }

            with mock.patch.object(
                WORKFLOW.REFINEMENT_CLOSEOUT,
                "repairable_page_failure",
                return_value=failure,
            ):
                repair = WORKFLOW.closeout_stage().repair_failed_input(
                    project,
                    "run-closeout",
                    {"kind": "run-closeout"},
                    "failure-fingerprint",
                    "export failed",
                    WORKFLOW.ENGINE_ENTRY,
                )

            self.assertIsNotNone(repair)
            assert repair is not None
            self.assertEqual(
                "await-closeout-page-repair-confirmation",
                repair["kind"],
            )
            self.assertEqual("user-approval", repair["boundary"])
            self.assertEqual("P07", repair["page"])
            command = repair["decision_argv"]["repair"]
            self.assertEqual("P07", command[3])
            self.assertIn("reopen", command)
            self.assertIn("--cascade", command)
            self.assertIn("reuse unchanged later pages", repair["instruction"])

    def test_closeout_non_page_failure_does_not_invent_repair_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            with mock.patch.object(
                WORKFLOW.REFINEMENT_CLOSEOUT,
                "repairable_page_failure",
                return_value=None,
            ):
                repair = WORKFLOW.closeout_stage().repair_failed_input(
                    project,
                    "run-closeout",
                    {"kind": "run-closeout"},
                    "failure-fingerprint",
                    "export failed",
                    WORKFLOW.ENGINE_ENTRY,
                )
            self.assertIsNone(repair)

    def test_closeout_completed_with_diagnostics_delivers_without_review_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            self.prepare_closeout_authoring_evidence(project)
            export = project / "exports/final.pptx"
            self.write_minimal_pptx(project, export, slides=2)
            receipt_path = project / "exports/current_export_receipt.json"
            WORKFLOW.write_json(
                receipt_path,
                {
                    "schema": "catalyst.pptx-export-receipt.v1",
                    "status": "passed",
                    "output": {
                        "path": export.relative_to(project).as_posix(),
                        "sha256": WORKFLOW.sha256(export),
                    },
                },
            )
            report_path = project / "analysis/refinement_closeout_report.json"
            WORKFLOW.write_json(
                report_path,
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "completed-with-warnings",
                    "project": str(project),
                    "trust": {"status": "passed", "failures": []},
                    "source_fingerprint": WORKFLOW.REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                        WORKFLOW.REFINEMENT_CLOSEOUT.source_inputs(project)
                    ),
                    "diagnostics": [
                        {
                            "id": "svg-quality-warning",
                            "message": "preferred title size was not reached",
                        }
                    ],
                    "release_errors": [],
                    "output": str(export),
                    "output_sha256": WORKFLOW.sha256(export),
                    "export_receipt_sha256": WORKFLOW.sha256(receipt_path),
                },
            )

            action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("closeout-completed", action["kind"])
            self.assertEqual("completed-with-warnings", action["delivery_status"])
            self.assertEqual(1, len(action["delivery_warnings"]))
            self.assertNotIn("completion_schema", action)

    def test_closeout_does_not_infer_release_errors_from_free_text(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            WORKFLOW.write_json(
                project / "analysis/refinement_closeout_report.json",
                {
                    "schema": WORKFLOW.REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                    "status": "failed",
                    "failure_scope": "deterministic-command",
                    "failure_reason": "layout disorder maybe makes body unreadable",
                },
            )

            with mock.patch.object(
                WORKFLOW.REFINEMENT_CLOSEOUT,
                "report_is_fresh",
                return_value=True,
            ):
                action = WORKFLOW.closeout_main_action(project)

            self.assertEqual("run-closeout", action["kind"])
            self.assertNotIn("release_error", action)

    def test_missing_semantic_completion_file_returns_compact_error_delta(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            action = WORKFLOW.advance(project)["action"]
            completion_file = Path(action["completion_file"])
            stdout = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
                returncode = WORKFLOW.main(
                    [
                        str(project),
                        "complete-context-plan",
                        "--action-fingerprint",
                        action["semantic_action_fingerprint"],
                        "--completion-file",
                        str(completion_file),
                    ]
                )
            result = json.loads(stdout.getvalue())
            self.assertEqual(1, returncode)
            self.assertEqual("failed", result["status"])
            self.assertEqual(action["kind"], result["action_kind"])
            self.assertEqual(
                action["semantic_action_fingerprint"],
                result["semantic_action_fingerprint"],
            )
            self.assertNotIn("action", result)
            self.assertNotIn("completion_schema", result)
            self.assertIn("completion file is missing", result["submission_error"]["error"])

    def test_changed_submission_inputs_return_the_fresh_full_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            (project / "analysis/context_package_report.json").unlink()
            action = WORKFLOW.advance(project)["action"]
            read_path = Path(action["read_paths"][0])
            read_path.write_text(
                read_path.read_text(encoding="utf-8") + "\n",
                encoding="utf-8",
            )
            stdout = io.StringIO()
            with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
                returncode = WORKFLOW.main(
                    [
                        str(project),
                        "complete-context-plan",
                        "--action-fingerprint",
                        action["semantic_action_fingerprint"],
                        "--completion-file",
                        action["completion_file"],
                    ]
                )
            result = json.loads(stdout.getvalue())

            self.assertEqual(1, returncode)
            self.assertIn("action", result)
            self.assertIn("completion_schema", result["action"])
            self.assertNotEqual(
                action["semantic_action_fingerprint"],
                result["action"]["semantic_action_fingerprint"],
            )
            self.assertIn("completion file is missing", result["submission_error"]["error"])

    def test_planning_repair_binds_without_attempt_owned_outputs(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            missing_outputs = {
                project / "analysis/planning_contract.json",
                project / "deck_plan.json",
                project / "design_spec.md",
                project / "spec_lock.md",
                project / "analysis/strategist_decision.json",
                project / "deck_storyboard.md",
                project / "analysis/storyboard_draft_report.json",
                project / "analysis/storyboard_approval_report.json",
                project / "analysis/scale_readiness_draft_report.json",
                project / "analysis/scale_readiness_report.json",
                project / "analysis/template_inheritance_plan.json",
            }
            for path in missing_outputs:
                path.unlink(missing_ok=True)
            failed = {
                "stage": "planning",
                "action": {
                    "kind": "compile-planning-contract",
                    "argv": ["python", "compile-planning-contract.py"],
                    "read_paths": [],
                    "input_paths": [],
                    "output_paths": [],
                    "boundary": "deterministic-command",
                },
            }
            with mock.patch.object(WORKFLOW, "advance", return_value=failed):
                issued, transitioned = WORKFLOW._command_failed(
                    project,
                    failed,
                    failed["action"],
                    {
                        "kind": "compile-planning-contract",
                        "argv": failed["action"]["argv"],
                        "returncode": 1,
                        "output_tail": "planning semantic input issues: forced",
                    },
                )
            self.assertFalse(transitioned)
            assert issued is not None
            repair = issued["action"]
            self.assertEqual("repair-compile-planning-contract-input", repair["kind"])
            self.assertEqual("model-input", repair["boundary"])
            self.assertTrue(missing_outputs.isdisjoint(Path(path) for path in repair["read_paths"]))
            for path in (
                project / "analysis/planning_execution_contract.json",
                project / "presentation_spec.json",
                project / "analysis/planning_semantic_input.json",
            ):
                self.assertIn(str(path.resolve()), repair["read_paths"])
            self.assertNotIn(
                str((project / "evidence_map.json").resolve()),
                repair["read_paths"],
            )
            self.assertEqual(
                repair["semantic_action_fingerprint"],
                WORKFLOW.SEMANTIC_COMPLETIONS.fingerprint(
                    project,
                    "complete-planning",
                    repair,
                ),
            )

    def test_mechanical_stage_failures_use_the_bounded_deterministic_retry(self) -> None:
        cases = (
            ("intake", "compile-create-contract"),
            ("context", "compile-context-plan"),
            ("planning", "compile-planning-contract"),
        )
        for stage, kind in cases:
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as raw:
                project = self.prepare_project(Path(raw) / "project", slides=2)
                if stage == "intake":
                    WORKFLOW.write_json(
                        project / "analysis/create_contract.json",
                        self.complete_create_contract(),
                    )
                elif stage == "context":
                    WORKFLOW.write_json(
                        project / "analysis/context_contract.json",
                        {
                            "schema": "catalyst.ppt-context-contract.v1",
                            "topics": [
                                {
                                    "topic": "公司定位",
                                    "criticality": "critical",
                                    "gaps": [],
                                }
                            ],
                        },
                    )
                else:
                    WORKFLOW.write_json(
                        project / "analysis/planning_semantic_input.json",
                        self.complete_planning_payload(),
                    )
                failed = {
                    "stage": stage,
                    "action": {
                        "kind": kind,
                        "argv": ["python", f"{kind}.py"],
                        "read_paths": [],
                        "input_paths": [],
                        "output_paths": [],
                        "boundary": "deterministic-command",
                    },
                }
                with (
                    mock.patch.object(WORKFLOW, "advance", side_effect=[failed, failed]),
                    mock.patch.object(
                        WORKFLOW.PROCESS,
                        "run",
                        return_value=mock.Mock(
                            returncode=1,
                            stdout="OSError: transient filesystem interruption",
                        ),
                    ),
                ):
                    result = WORKFLOW.drive(project)
                self.assertEqual(
                    "recover-deterministic-command",
                    result["action"]["kind"],
                )
                self.assertEqual("recovery-ready", result["status"])

    def test_context_package_compile_restores_prior_outputs_after_gate_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=2)
            route_path = (
                project
                / "analysis/context-orchestration/context_route_plan.json"
            )
            route_path.parent.mkdir(parents=True, exist_ok=True)
            WORKFLOW.write_json(
                route_path,
                {"route": "direct-transform", "selected_tasks": []},
            )
            (project / "research_manuscript.md").write_text(
                "# Research\n\nSufficient evidence.\n",
                encoding="utf-8",
            )
            WORKFLOW.write_json(
                project / "analysis/context_package_contract.json",
                {
                    "schema": "catalyst.ppt-context-package-contract.v1",
                    "sources": [
                        {
                            "source_key": "S01",
                            "title": "Company website",
                            "url_or_file": "https://example.com",
                        }
                    ],
                    "facts": [
                        {
                            "fact_key": "F01",
                            "claim": "The company has a defined market position.",
                            "status": "verified",
                            "fact_type": "researched",
                            "evidence": [
                                {
                                    "source_key": "S01",
                                    "locator": "home",
                                    "supports": "market position",
                                }
                            ],
                        }
                    ],
                    "topics": [
                        {
                            "topic_id": "T01",
                            "status": "covered",
                            "supporting_fact_keys": ["F01"],
                        }
                    ],
                },
            )
            paths = (
                project / "facts.json",
                project / "evidence_map.json",
                project / "coverage_report.json",
                project / "analysis/context_package_report.json",
            )
            previous = {}
            for index, path in enumerate(paths, start=1):
                payload = f"prior-{index}\n".encode()
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
                previous[path] = payload
            gate = mock.Mock()
            gate.validate_package.return_value = {
                "status": "failed",
                "failures": ["forced gate failure"],
            }
            with mock.patch.object(
                WORKFLOW.PROJECT_MANAGER,
                "load_local_module",
                return_value=gate,
            ):
                with self.assertRaisesRegex(RuntimeError, "forced gate failure"):
                    WORKFLOW.PROJECT_MANAGER.ProjectManager().compile_context_package(
                        project
                    )
            self.assertEqual(previous, {path: path.read_bytes() for path in paths})

    def test_planning_compile_restores_prior_outputs_after_gate_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.prepare_project(Path(raw) / "project", slides=6)
            paths = (
                project / "analysis/planning_contract.json",
                project / "deck_plan.json",
                project / "design_spec.md",
                project / "spec_lock.md",
                project / "analysis/strategist_decision.json",
                project / "deck_storyboard.md",
                project / "analysis/scale_readiness_report.json",
                project / "analysis/storyboard_draft_report.json",
                project / "analysis/scale_readiness_draft_report.json",
                project / "analysis/template_inheritance_plan.json",
            )
            previous = {}
            for index, path in enumerate(paths, start=1):
                payload = f"prior-{index}\n".encode()
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(payload)
                previous[path] = payload
            with mock.patch.object(
                WORKFLOW.PROJECT_MANAGER,
                "validate_project_artifacts",
                return_value=(["forced planning contract failure"], {}),
            ):
                with self.assertRaisesRegex(RuntimeError, "forced planning contract failure"):
                    WORKFLOW.PROJECT_MANAGER.ProjectManager().compile_planning_contract(
                        project
                    )
            self.assertEqual(previous, {path: path.read_bytes() for path in paths})



if __name__ == "__main__":
    unittest.main()
