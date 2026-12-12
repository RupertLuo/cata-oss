#!/usr/bin/env python3
"""Boundary: PPT Pro workflow architecture and public behavior freeze tests; never implement workflow decisions."""

from __future__ import annotations

import ast
import importlib.util
import inspect
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest import mock
import zipfile


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
AUTHOR_ROOT = SKILL_ROOT / "scripts" / "author"
WORKFLOW_ROOT = AUTHOR_ROOT / "workflow"
FACADE_PATH = AUTHOR_ROOT / "workflow_control.py"
MANIFEST_PATH = SKILL_ROOT / "catalyst-skill.toml"
WORKFLOW_BEHAVIOR_TEST_PATH = REPO_ROOT / "scripts/private-skills/tests/test_ppt_pro_workflow_control.py"

SPEC = importlib.util.spec_from_file_location(
    "ppt_workflow_architecture_tested",
    FACADE_PATH,
)
assert SPEC is not None and SPEC.loader is not None
WORKFLOW = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKFLOW)


def python_workflow_files() -> list[Path]:
    return sorted(WORKFLOW_ROOT.rglob("*.py")) if WORKFLOW_ROOT.is_dir() else []


def write_minimal_pptx(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w") as package:
        package.writestr("[Content_Types].xml", "<Types/>")
        package.writestr("ppt/presentation.xml", "<p:presentation/>")
        package.writestr("ppt/slides/slide1.xml", "<p:sld/>")


def imported_modules(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            modules.add(node.module)
    return modules


def called_names(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    names: set[str] = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        if isinstance(node.func, ast.Name):
            names.add(node.func.id)
        elif isinstance(node.func, ast.Attribute):
            names.add(node.func.attr)
    return names


class WorkflowArchitectureTests(unittest.TestCase):
    def test_public_compatibility_signatures_and_project_locks_are_frozen(self) -> None:
        expected = {
            "abort_workflow": "(project: 'Path', reason: 'str') -> 'dict[str, object]'",
            "active_authoring_action": "(project: 'Path', page: 'str') -> 'dict[str, object]'",
            "allocate_candidates": "(project: 'Path', state: 'dict[str, object]') -> 'list[dict[str, object]]'",
            "authoritative_scaffold_path": "(project: 'Path', page: 'str') -> 'Path'",
            "bounded_research_budget": "(project: 'Path') -> 'dict[str, object]'",
            "candidate_id": "() -> 'str'",
            "candidate_record": "(state: 'dict[str, object]', identifier: 'str') -> 'dict[str, object]'",
            "candidate_scaffold_path": "(project: 'Path', page: 'str') -> 'Path'",
            "candidate_work_ready": "(project: 'Path', state: 'dict[str, object]') -> 'list[dict[str, object]]'",
            "command_timeout_receipt_dir": "(argv: 'list[str]') -> 'Path | None'",
            "context_action_contract": "(project: 'Path') -> 'dict[str, object]'",
            "context_dispatch_records": "(project: 'Path', route_path: 'Path') -> 'list[dict[str, object]]'",
            "context_model_work_action": "(project: 'Path', *, kind: 'str', route: 'str', read_paths: 'list[Path]') -> 'dict[str, object]'",
            "create_contract_semantic_input_issues": "(project: 'Path') -> 'list[str]'",
            "create_contract_semantic_inputs_ready": "(project: 'Path') -> 'bool'",
            "dispatch_payload": "(project: 'Path', page: 'str', identifier: 'str') -> 'dict[str, object]'",
            "initialize_state": "(project: 'Path') -> 'dict[str, object]'",
            "load_research_wave_for_transition": "(project: 'Path') -> 'dict[str, object]'",
            "load_state": "(project: 'Path', *, create: 'bool') -> 'dict[str, object] | None'",
            "mark_candidate_ready": "(project: 'Path', identifier: 'str') -> 'dict[str, object]'",
            "missing_input_pages": "(project: 'Path', state: 'dict[str, object]') -> 'list[str]'",
            "page_context_path": "(project: 'Path', page: 'str') -> 'Path'",
            "page_inputs": "(project: 'Path', page: 'str') -> 'tuple[Path, Path]'",
            "planning_action": "(project: 'Path', *, ready_next_action: 'str', output_paths: 'list[str]') -> 'dict[str, object]'",
            "pre_authoring_action": "(project: 'Path') -> 'dict[str, object] | None'",
            "prepare_authoritative_inputs": "(project: 'Path', page: 'str') -> 'dict[str, object]'",
            "prepare_candidate_inputs": "(project: 'Path', pages: 'list[str]') -> 'list[dict[str, object]]'",
            "reconcile": "(project: 'Path', state: 'dict[str, object]') -> 'None'",
            "research_wave_action": "(project: 'Path', route_path: 'Path') -> 'dict[str, object] | None'",
            "run_checked": "(argv: 'list[str]', *, label: 'str') -> 'None'",
            "sequential_main_action": "(project: 'Path', state: 'dict[str, object]') -> 'dict[str, object] | None'",
            "status": "(project: 'Path') -> 'dict[str, object]'",
            "sync_research_wave_state": "(project: 'Path', route_path: 'Path') -> 'dict[str, object]'",
            "template_pre_authoring_action": "(project: 'Path', spec: 'dict[str, object]') -> 'dict[str, object] | None'",
            "template_style_fallback_evidence": "(project: 'Path', issues: 'list[str]', read_paths: 'list[Path]') -> 'dict[str, object]'",
            "validate_research_member_receipt": "(project: 'Path', receipt: 'Path', task_id: 'str', route_hash: 'str', expected_outputs: 'list[str]', output_hashes: 'dict[str, object]') -> 'None'",
        }
        self.assertEqual(
            expected,
            {name: str(inspect.signature(getattr(WORKFLOW, name))) for name in expected},
        )

        tree = ast.parse(FACADE_PATH.read_text(encoding="utf-8"), filename=str(FACADE_PATH))
        decorators = {
            node.name: {ast.unparse(item) for item in node.decorator_list}
            for node in tree.body
            if isinstance(node, ast.FunctionDef)
        }
        self.assertNotIn("workflow_locked", decorators["status"], "status must be read-only")

    def test_authoring_behavior_freeze_covers_every_migration_boundary(self) -> None:
        tree = ast.parse(
            WORKFLOW_BEHAVIOR_TEST_PATH.read_text(encoding="utf-8"),
            filename=str(WORKFLOW_BEHAVIOR_TEST_PATH),
        )
        test_names = {
            node.name
            for node in ast.walk(tree)
            if isinstance(node, ast.FunctionDef) and node.name.startswith("test_")
        }
        required = {
            "test_candidate_ready_frees_one_slot_and_allocates_next_page",
            "test_p01_is_released_after_candidate_work_is_started",
            "test_first_content_candidate_ignores_legacy_quantitative_budget_fields",
            "test_closeout_exposes_exactly_five_release_error_families",
            "test_closeout_technical_failure_is_not_reclassified_as_release_error",
            "test_terminal_failure_blocks_candidate_page_and_closeout_mutations_until_cleared",
            "test_drive_stops_at_quality_blocker_without_exporting_a_draft",
        }
        self.assertEqual(set(), required - test_names)

    def test_public_compatibility_entrypoints_remain_available(self) -> None:
        names = {
            "advance",
            "drive",
            "recover_deterministic_command",
            "complete_context_plan",
            "complete_context_package",
            "complete_template_profile",
            "complete_template_style_fallback",
            "complete_planning",
            "complete_storyboard_approval",
            "mark_main_research_completed",
            "mark_main_research_failed",
            "mark_candidate_ready",
            "mark_candidate_work_started",
            "resume_candidate_work",
            "abort_workflow",
            "build_parser",
            "main",
        }
        self.assertEqual(set(), {name for name in names if not callable(getattr(WORKFLOW, name, None))})
        self.assertFalse(hasattr(WORKFLOW, "recover_closeout_step"))
        self.assertFalse(hasattr(WORKFLOW, "repair_closeout_page"))
        self.assertFalse(hasattr(WORKFLOW, "complete_page_repair_approval"))

    def test_retired_repair_actions_are_absent_from_runtime_sources(self) -> None:
        retired = {
            "resume-page-repair",
            "resume_page_repair",
            "stop-candidate-hard-blocker",
            "hard-blocked",
        }
        paths = [
            FACADE_PATH,
            WORKFLOW_ROOT / "stages" / "authoring.py",
            SKILL_ROOT / "scripts" / "render" / "catalyst_ppt_engine.py",
        ]
        source = "\n".join(path.read_text(encoding="utf-8") for path in paths)
        self.assertEqual(set(), {token for token in retired if token in source})
        self.assertNotIn("repair-required again", source)
        self.assertNotIn("until repair.retry_argv returns ready", source)

    def test_terminal_stop_action_envelope_is_frozen(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            action = WORKFLOW.action_contract(
                project,
                {"status": "failed", "stage": "closeout", "reason": "hard failure"},
            )

            self.assertEqual(
                {
                    "kind": "stop",
                    "argv": [],
                    "input_paths": [],
                    "output_paths": [
                        str(WORKFLOW.AUTHORING.WORKFLOW_TIMING.output_path(project, "create"))
                    ],
                    "boundary": "terminal",
                    "instruction": "The workflow is terminal; report its recorded reason.",
                    "forbidden": ["restart", "get_goal", "file-polling"],
                },
                action,
            )

    def test_closeout_passed_transition_and_delivery_envelope_are_frozen(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            export = project / "exports" / "final.pptx"
            write_minimal_pptx(export)
            receipt = project / "exports" / "current_export_receipt.json"
            receipt.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "passed",
                        "output": {
                            "path": export.relative_to(project).as_posix(),
                            "sha256": WORKFLOW.sha256(export),
                        },
                    }
                ),
                encoding="utf-8",
            )
            report = project / "analysis" / "refinement_closeout_report.json"
            report.parent.mkdir(parents=True)
            report.write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "output": str(export),
                        "output_sha256": WORKFLOW.sha256(export),
                    }
                ),
                encoding="utf-8",
            )

            with mock.patch.object(
                WORKFLOW.REFINEMENT_CLOSEOUT,
                "report_is_fresh",
                return_value=True,
            ):
                transition = WORKFLOW.closeout_main_action(project)
            action = WORKFLOW.action_contract(
                project,
                {
                    "status": "completed",
                    "stage": "closeout",
                    "next_action": "deliver-completed-pptx",
                    "main_action": transition,
                },
            )

            self.assertEqual("closeout-completed", transition["kind"])
            self.assertEqual(str(export), transition["output"])
            self.assertEqual(WORKFLOW.sha256(export), transition["output_sha256"])
            self.assertEqual("deliver-completed-pptx", action["kind"])
            self.assertEqual("terminal", action["boundary"])
            self.assertEqual([], action["argv"])
            self.assertEqual(str(export), action["output"])
            self.assertEqual(
                {
                    "kind",
                    "argv",
                    "read_paths",
                    "input_paths",
                    "output_paths",
                    "preview_paths",
                    "receipt_paths",
                    "acceptance_paths",
                    "output",
                    "output_sha256",
                    "delivery_status",
                    "delivery_warnings",
                    "boundary",
                    "instruction",
                    "forbidden",
                },
                set(action),
            )

    def test_workflow_modules_have_boundaries_manifest_closure_and_no_reverse_imports(self) -> None:
        manifest = MANIFEST_PATH.read_text(encoding="utf-8")
        stage_names = {"intake", "context", "planning", "authoring", "closeout"}
        for path in python_workflow_files():
            first_lines = "\n".join(path.read_text(encoding="utf-8").splitlines()[:5])
            self.assertIn("Boundary:", first_lines, str(path))
            relative = path.relative_to(SKILL_ROOT).as_posix()
            self.assertIn(f'"{relative}"', manifest, relative)
            modules = imported_modules(path)
            self.assertFalse(
                any(module == "workflow_control" or module.endswith(".workflow_control") for module in modules),
                f"reverse façade import in {relative}: {sorted(modules)}",
            )
            if path.parent.name == "stages" and path.stem in stage_names:
                self.assertNotIn("drive", called_names(path), f"Stage drives engine in {relative}")
                sibling_imports = {
                    name
                    for name in stage_names - {path.stem}
                    if any(
                        module == f"scripts.author.workflow.stages.{name}"
                        or module.startswith(
                            f"scripts.author.workflow.stages.{name}."
                        )
                        for module in modules
                    )
                }
                self.assertEqual(set(), sibling_imports, f"Stage import in {relative}")

    def test_facade_has_no_legacy_adapter_or_domain_receipt_schema_definitions(self) -> None:
        source = FACADE_PATH.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(FACADE_PATH))
        assigned_names = {
            target.id
            for node in ast.walk(tree)
            if isinstance(node, (ast.Assign, ast.AnnAssign))
            for target in (
                node.targets if isinstance(node, ast.Assign) else [node.target]
            )
            if isinstance(target, ast.Name)
        }
        self.assertNotIn("LegacyStageAdapter", source)
        self.assertEqual(
            set(),
            {
                name
                for name in assigned_names
                if "RECEIPT_SCHEMA" in name and name != "DETERMINISTIC_FAILURE_SCHEMA"
            },
        )

    def test_facade_substantive_functions_match_the_responsibility_whitelist(self) -> None:
        tree = ast.parse(FACADE_PATH.read_text(encoding="utf-8"), filename=str(FACADE_PATH))
        substantive = {
            node.name
            for node in tree.body
            if isinstance(node, ast.FunctionDef)
            and sum(isinstance(item, ast.stmt) for item in ast.walk(node)) > 8
        }
        allowed = {
            "project_workflow_lock",
            "workflow_locked",
            "load_authoring_module",
            "load_planning_contract_module",
            "load_template_profile_module",
            "load_context_contract_module",
            "load_storyboard_gate_module",
            "load_visual_review_module",
            "load_render_review_module",
            "load_refinement_closeout_module",
            "_configure_authoring_runtime",
            "_configure_context_runtime",
            "_configure_intake_runtime",
            "_configure_planning_runtime",
            "closeout_stage",
            "deterministic_recovery",
            "authoring_stage",
            "resolve_authoring_transition",
            "planning_stage",
            "context_stage",
            "intake_stage",
            "read_object",
            "write_json",
            "sha256",
            "project_artifact",
            "with_resource_policy",
            "_failure_result",
            "status",
            "pending_deterministic_failure_action",
            "_intake_action_decorator",
            "action_contract",
            "deterministic_process_category",
            "_advance_stages",
            "_advance_current_main",
            "_command_failed",
            "recover_deterministic_command",
            "mark_candidate_ready",
            # Coordinates Stage-owned evidence checks; recovery.py owns archival writes.
            "authorize_deterministic_resume",
            "build_parser",
            "main",
        }
        self.assertEqual(set(), substantive - allowed, sorted(substantive - allowed))

    def test_domain_state_literals_and_writes_have_single_stage_owners(self) -> None:
        sources = {
            path.relative_to(SKILL_ROOT).as_posix(): path.read_text(encoding="utf-8")
            for path in python_workflow_files()
        }
        facade = FACADE_PATH.read_text(encoding="utf-8")
        owners = {
            "research_wave_state.json": "scripts/author/workflow/stages/context.py",
        }
        for literal, owner in owners.items():
            with self.subTest(state=literal):
                defining_modules = {
                    relative for relative, source in sources.items() if literal in source
                }
                self.assertEqual({owner}, defining_modules)
        self.assertNotIn("candidate-repair", "\n".join(sources.values()))
        facade_tree = ast.parse(facade, filename=str(FACADE_PATH))
        direct_domain_writes = []
        assembly_functions = {
            "_configure_authoring_runtime",
            "_configure_context_runtime",
            "closeout_stage",
            "deterministic_recovery",
            "authoring_stage",
            "planning_stage",
            "context_stage",
            "intake_stage",
        }
        for node in facade_tree.body:
            if not isinstance(node, ast.FunctionDef) or node.name in assembly_functions | {"write_json"}:
                continue
            calls = {
                item.func.attr if isinstance(item.func, ast.Attribute) else item.func.id
                for item in ast.walk(node)
                if isinstance(item, ast.Call)
                and isinstance(item.func, (ast.Name, ast.Attribute))
            }
            if "write_json" in calls or "write_text" in calls:
                direct_domain_writes.append(node.name)
        self.assertEqual([], direct_domain_writes)

    def test_common_kernel_has_no_ppt_domain_semantics(self) -> None:
        common_modules = {
            "action.py",
            "context.py",
            "driver.py",
            "engine.py",
            "executor.py",
            "model.py",
            "policy.py",
            "recovery.py",
            "store.py",
        }
        forbidden = {
            "font",
            "page",
            "template",
            "draft",
            "research",
            "candidate",
            "storyboard",
            "slide",
            "svg",
            "closeout-completed",
            "compile-create-contract",
            "compile-context-plan",
            "compile-planning-contract",
        }
        violations: dict[str, list[str]] = {}
        for path in python_workflow_files():
            if path.name not in common_modules or path.parent.name == "stages":
                continue
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            literals = {
                node.value.casefold()
                for node in ast.walk(tree)
                if isinstance(node, ast.Constant) and isinstance(node.value, str)
            }
            hits = sorted(
                token
                for token in forbidden
                if any(token in literal for literal in literals)
            )
            if hits:
                violations[path.name] = hits
        self.assertEqual({}, violations)

    def test_generic_policy_has_no_ppt_resource_declarations(self) -> None:
        source = (WORKFLOW_ROOT / "policy.py").read_text(encoding="utf-8")
        for value in ("SKILL.md", "generation-main-chain.md", "presentation-engine"):
            self.assertNotIn(value, source)

    def test_closeout_has_one_receipt_bound_export_authority(self) -> None:
        authoring = (WORKFLOW_ROOT / "stages" / "authoring.py").read_text(encoding="utf-8")
        closeout = (WORKFLOW_ROOT / "stages" / "closeout.py").read_text(encoding="utf-8")
        facade = FACADE_PATH.read_text(encoding="utf-8")
        self.assertNotIn("from scripts.author.workflow import artifacts", authoring)
        self.assertNotIn("from scripts.author.workflow import artifacts", closeout)
        self.assertNotIn("working_draft_evidence", facade)
        self.assertIn("receipt_bound_export_path", closeout)

    def test_runtime_refactor_bumps_the_private_skill_patch_version(self) -> None:
        manifest = MANIFEST_PATH.read_text(encoding="utf-8")
        match = re.search(r'^version = "(\d+)\.(\d+)\.(\d+)"$', manifest, re.MULTILINE)
        self.assertIsNotNone(match)
        assert match is not None
        self.assertGreaterEqual(tuple(int(value) for value in match.groups()), (1, 0, 1))

    def test_facade_does_not_register_concrete_domain_action_kinds(self) -> None:
        source = FACADE_PATH.read_text(encoding="utf-8")
        concrete_kinds = {
            "author-main-page",
            "submit-authored-page",
            "integrate-candidate",
            "compile-create-contract",
            "compile-context-plan",
            "compile-planning-contract",
            "repair-closeout-failure",
            "run-closeout",
        }
        self.assertEqual(
            set(),
            {kind for kind in concrete_kinds if f'"{kind}"' in source},
        )

    def test_every_stage_declares_policy_and_deterministic_capabilities(self) -> None:
        required = {
            "STAGE_NAME",
            "RESOURCE_POLICIES",
            "DETERMINISTIC_ACTION_KINDS",
            "IDEMPOTENT_RECOVERY_KINDS",
            "PROCESS_CATEGORIES",
        }
        for name in ("intake", "context", "planning", "authoring", "closeout"):
            path = WORKFLOW_ROOT / "stages" / f"{name}.py"
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            assigned = {
                target.id
                for node in tree.body
                if isinstance(node, (ast.Assign, ast.AnnAssign))
                for target in (
                    node.targets if isinstance(node, ast.Assign) else [node.target]
                )
                if isinstance(target, ast.Name)
            }
            self.assertEqual(set(), required - assigned, name)

    def test_stage_advance_boundaries_return_transition_and_authoring_has_no_prerequisite_routing(self) -> None:
        for name in ("intake", "context", "planning", "authoring"):
            path = WORKFLOW_ROOT / "stages" / f"{name}.py"
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            advances = [
                node
                for node in ast.walk(tree)
                if isinstance(node, ast.FunctionDef) and node.name == "advance"
            ]
            self.assertEqual(1, len(advances), name)
            annotation = ast.unparse(advances[0].returns) if advances[0].returns else ""
            self.assertIn("Transition", annotation, name)
        authoring = (WORKFLOW_ROOT / "stages" / "authoring.py").read_text(
            encoding="utf-8"
        )
        forbidden = {
            "compile-create-contract",
            "create-contract-missing",
            "complete-context",
            "compile-planning-contract",
            "await-storyboard-approval",
            "complete-scale-readiness",
        }
        self.assertEqual(
            set(),
            {value for value in forbidden if f'"{value}"' in authoring},
        )

    def test_stages_do_not_depend_on_facade_envelope_assembly(self) -> None:
        forbidden = {
            "with_resource_policy",
            "ActionEnvelopeBuilder",
            "WorkflowDriver",
        }
        violations: dict[str, list[str]] = {}
        for path in sorted((WORKFLOW_ROOT / "stages").glob("*.py")):
            source = path.read_text(encoding="utf-8")
            hits = sorted(value for value in forbidden if value in source)
            if hits:
                violations[path.name] = hits
        self.assertEqual({}, violations)


if __name__ == "__main__":
    unittest.main()
