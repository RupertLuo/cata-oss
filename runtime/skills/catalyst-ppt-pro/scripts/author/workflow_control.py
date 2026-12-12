#!/usr/bin/env python3
# Boundary: deterministic PPT Pro Skill workflow control; owns task-local action state, never Catalyst server or UI state.
"""Boundary: deterministic PPT Pro Skill workflow control; no Catalyst server or UI ownership.

Advance the deterministic control plane for one PPT Pro project.

Boundary: task-local deterministic Skill workflow state. It computes legal
next actions, candidate slots, fixed paths, and recovery state; it never calls
the model, controls host execution, decides presentation content, or authors slides.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from functools import wraps
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time


SCHEMA = "catalyst.ppt-workflow-state.v1"
DISPATCH_SCHEMA = "catalyst.ppt-page-dispatch.v1"
CONTEXT_DISPATCH_SCHEMA = "catalyst.ppt-context-dispatch.v1"
RESEARCH_WAVE_SCHEMA = "catalyst.ppt-context-research-wave-state.v1"
MAX_CANDIDATE_SLOTS = 6
MAX_DETERMINISTIC_DRIVE_STEPS = 8
SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts import process_control as PROCESS
from scripts.author import deterministic_failure_receipt as FAILURE_RECEIPT
from scripts.author.workflow.action import ActionEnvelopeBuilder
from scripts.author.workflow import artifacts as WORKFLOW_ARTIFACTS
from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.driver import WorkflowDriver
from scripts.author.workflow.engine import WorkflowEngine
from scripts.author.workflow.executor import DeclaredCommandExecutor
from scripts.author.workflow import policy as WORKFLOW_POLICY
from scripts.author.workflow.recovery import DeterministicRecovery
from scripts.author.workflow import validator_failure as VALIDATOR_FAILURE
from scripts.author.workflow.stages import authoring as AUTHORING_STAGE_RUNTIME
from scripts.author.workflow.stages.authoring import AuthoringDependencies, AuthoringStage
from scripts.author.workflow.stages.closeout import CloseoutDependencies, CloseoutStage
from scripts.author.workflow.stages import context as CONTEXT_STAGE_RUNTIME
from scripts.author.workflow.stages.context import ContextDependencies, ContextStage
from scripts.author.workflow.stages import intake as INTAKE_STAGE_RUNTIME
from scripts.author.workflow.stages.intake import IntakeDependencies, IntakeStage
from scripts.author.workflow.stages import planning as PLANNING_STAGE_RUNTIME
from scripts.author.workflow.stages.planning import PlanningDependencies, PlanningStage
from scripts.author.workflow.store import WorkflowStore
from scripts.author.workflow.timing import LifecycleTimingCoordinator
from scripts.presentation_engine import project_manager as PROJECT_MANAGER
from scripts.presentation_engine.svg_to_pptx import (
    export_geometry_compatibility as GEOMETRY_COMPATIBILITY,
)
from scripts.presentation_engine.atomic_publish import write_json_atomically


DETERMINISTIC_FAILURE_SCHEMA = FAILURE_RECEIPT.SCHEMA

AUTHORING_SCRIPT = Path(__file__).with_name("page_authoring_state.py")
ENGINE_ENTRY = SKILL_ROOT / "scripts" / "render" / "catalyst_ppt_engine.py"
SVG_TO_PPTX_SCRIPT = (
    SKILL_ROOT / "scripts" / "presentation_engine" / "svg_to_pptx.py"
)
PLANNING_CONTRACT_SCRIPT = (
    SKILL_ROOT / "scripts" / "presentation_engine" / "planning_contract.py"
)
TEMPLATE_PROFILE_SCRIPT = (
    SKILL_ROOT / "scripts" / "presentation_engine" / "template_profile_contract.py"
)
CONTEXT_CONTRACT_SCRIPT = (
    SKILL_ROOT / "scripts" / "presentation_engine" / "context_contract.py"
)
PAGE_SCAFFOLD_SCRIPT = SKILL_ROOT / "scripts" / "plan" / "page_geometry_context.py"
LAYOUT_DIVERSITY_SCRIPT = SKILL_ROOT / "scripts" / "validate" / "layout_diversity_gate.py"
VISUAL_REVIEW_SCRIPT = (
    SKILL_ROOT / "scripts" / "validate" / "visual_diversity_review_gate.py"
)
REFINEMENT_CLOSEOUT_SCRIPT = (
    SKILL_ROOT / "scripts" / "validate" / "refinement_closeout.py"
)
STORYBOARD_GATE_SCRIPT = (
    SKILL_ROOT / "scripts" / "validate" / "deck_storyboard_gate.py"
)

@contextmanager
def project_workflow_lock(project: Path, timeout: float = 30.0):
    """Serialize read/modify/write transitions for one project's workflow state."""
    try:
        import fcntl
    except ImportError:
        fcntl = None
        import msvcrt

    lock_path = project / "analysis" / ".workflow-state.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path.touch(exist_ok=True)
    handle = open(lock_path, "r+b")
    if fcntl is None and lock_path.stat().st_size == 0:
        handle.write(b"0")
        handle.flush()
    deadline = time.monotonic() + timeout
    try:
        while True:
            try:
                if fcntl is not None:
                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                else:
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except (BlockingIOError, OSError):
                if time.monotonic() >= deadline:
                    raise TimeoutError(
                        f"workflow state lock contended for {timeout}s at {lock_path}"
                    )
                time.sleep(0.05)
        if fcntl is not None:
            handle.seek(0)
            handle.truncate()
            handle.write(str(os.getpid()).encode("ascii"))
            handle.flush()
        yield
    finally:
        try:
            handle.seek(0)
            if fcntl is not None:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            else:
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            handle.close()


def workflow_locked(function):
    """Apply the project lock to one public workflow transition."""

    @wraps(function)
    def locked(project: Path, *args, **kwargs):
        with project_workflow_lock(project):
            return function(project, *args, **kwargs)

    return locked


STAGE_POLICY_MODULES = (
    INTAKE_STAGE_RUNTIME,
    CONTEXT_STAGE_RUNTIME,
    PLANNING_STAGE_RUNTIME,
    AUTHORING_STAGE_RUNTIME,
    sys.modules[CloseoutStage.__module__],
)
STAGE_POLICIES = {
    stage: policy
    for module in STAGE_POLICY_MODULES
    for stage, policy in module.RESOURCE_POLICIES.items()
}
STAGE_MODULE_BY_NAME = {
    module.STAGE_NAME: module
    for module in STAGE_POLICY_MODULES
}


def load_authoring_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_page_authoring",
        AUTHORING_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load authoring control: {AUTHORING_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


AUTHORING = load_authoring_module()


def load_planning_contract_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_planning_contract",
        PLANNING_CONTRACT_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(
            f"cannot load Planning contract authority: {PLANNING_CONTRACT_SCRIPT}"
        )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


PLANNING = load_planning_contract_module()


def load_template_profile_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_template_profile",
        TEMPLATE_PROFILE_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(
            f"cannot load template profile authority: {TEMPLATE_PROFILE_SCRIPT}"
        )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


TEMPLATE_PROFILE = load_template_profile_module()


def load_context_contract_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_context_contract",
        CONTEXT_CONTRACT_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load Context contract authority: {CONTEXT_CONTRACT_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


CONTEXT = load_context_contract_module()


def load_storyboard_gate_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_storyboard_gate",
        STORYBOARD_GATE_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load Storyboard gate: {STORYBOARD_GATE_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


STORYBOARD = load_storyboard_gate_module()


def load_visual_review_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_visual_review",
        VISUAL_REVIEW_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load visual review control: {VISUAL_REVIEW_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


VISUAL_REVIEW = load_visual_review_module()


def load_refinement_closeout_module():
    spec = importlib.util.spec_from_file_location(
        "catalyst_workflow_refinement_closeout",
        REFINEMENT_CLOSEOUT_SCRIPT,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load refinement closeout: {REFINEMENT_CLOSEOUT_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


REFINEMENT_CLOSEOUT = load_refinement_closeout_module()

def _configure_authoring_runtime() -> None:
    """Bind this façade instance so importlib-loaded compatibility tests stay isolated."""
    AUTHORING_STAGE_RUNTIME.configure_runtime(
        AUTHORING=AUTHORING,
        DISPATCH_SCHEMA=DISPATCH_SCHEMA,
        ENGINE_ENTRY=ENGINE_ENTRY,
        LAYOUT_DIVERSITY_SCRIPT=LAYOUT_DIVERSITY_SCRIPT,
        MAX_CANDIDATE_SLOTS=MAX_CANDIDATE_SLOTS,
        PAGE_SCAFFOLD_SCRIPT=PAGE_SCAFFOLD_SCRIPT,
        PROCESS=PROCESS,
        REFINEMENT_CLOSEOUT=REFINEMENT_CLOSEOUT,
        SCHEMA=SCHEMA,
        SVG_TO_PPTX_SCRIPT=SVG_TO_PPTX_SCRIPT,
        compat_run_checked=lambda argv, **kwargs: run_checked(argv, **kwargs),
        complete_candidate_timing=lambda project, identifier: complete_candidate_timing(project, identifier),
        report_passed=lambda path: report_passed(path),
        read_object=lambda path: read_object(path),
        sha256=lambda path: sha256(path),
        start_candidate_timing=lambda project, identifier, page: start_candidate_timing(project, identifier, page),
        state_path=lambda project: state_path(project),
        write_json=lambda path, payload: write_json(path, payload),
    )


def _configure_context_runtime() -> None:
    CONTEXT_STAGE_RUNTIME.configure_runtime(
        CONTEXT=CONTEXT,
        CONTEXT_DISPATCH_SCHEMA=CONTEXT_DISPATCH_SCHEMA,
        ENGINE_ENTRY=ENGINE_ENTRY,
        RESEARCH_WAVE_SCHEMA=RESEARCH_WAVE_SCHEMA,
        _project_argv=lambda project, command: _project_argv(project, command),
        context_plan_semantic_input_issues=lambda project: context_plan_semantic_input_issues(project),
        context_semantic_input_issues=lambda project: context_semantic_input_issues(project),
        context_semantic_inputs_ready=lambda project: context_semantic_inputs_ready(project),
        project_artifact=lambda project, raw, label: project_artifact(project, raw, label),
        read_object=lambda path: read_object(path),
        report_passed=lambda path: report_passed(path),
        sha256=lambda path: sha256(path),
        write_json=lambda path, payload: write_json(path, payload),
    )


def _context_compat(name: str, *args, **kwargs):
    _configure_context_runtime()
    return getattr(CONTEXT_STAGE_RUNTIME, name)(*args, **kwargs)


def _configure_intake_runtime() -> None:
    INTAKE_STAGE_RUNTIME.configure_runtime(
        ENGINE_ENTRY=ENGINE_ENTRY,
        TEMPLATE_PROFILE=TEMPLATE_PROFILE,
        read_object=lambda path: read_object(path),
        sha256=lambda path: sha256(path),
    )


def _intake_compat(name: str, *args, **kwargs):
    _configure_intake_runtime()
    return getattr(INTAKE_STAGE_RUNTIME, name)(*args, **kwargs)


def _configure_planning_runtime() -> None:
    PLANNING_STAGE_RUNTIME.configure_runtime(
        ENGINE_ENTRY=ENGINE_ENTRY,
        PLANNING=PLANNING,
        _project_argv=lambda project, command: _project_argv(project, command),
        planning_semantic_input_issues=lambda project: planning_semantic_input_issues(project),
    )

WORKFLOW_ENGINE = WorkflowEngine()
COMMAND_EXECUTOR = DeclaredCommandExecutor(PROCESS)
STAGE_RUNTIME_MODULES = (
    INTAKE_STAGE_RUNTIME,
    CONTEXT_STAGE_RUNTIME,
    PLANNING_STAGE_RUNTIME,
    AUTHORING_STAGE_RUNTIME,
    sys.modules[CloseoutStage.__module__],
)
DETERMINISTIC_ACTION_KINDS = frozenset().union(
    *(module.DETERMINISTIC_ACTION_KINDS for module in STAGE_RUNTIME_MODULES)
)
IDEMPOTENT_RECOVERY_KINDS = frozenset().union(
    *(module.IDEMPOTENT_RECOVERY_KINDS for module in STAGE_RUNTIME_MODULES)
)
PROCESS_CATEGORIES = {
    kind: category
    for module in STAGE_RUNTIME_MODULES
    for kind, category in module.PROCESS_CATEGORIES.items()
}
WORKFLOW_DRIVER = WorkflowDriver(
    executor=COMMAND_EXECUTOR,
    max_steps=MAX_DETERMINISTIC_DRIVE_STEPS,
    allowed_kinds=DETERMINISTIC_ACTION_KINDS,
    category=lambda kind: deterministic_process_category(kind),
)
_DETERMINISTIC_RECOVERY: DeterministicRecovery | None = None
_AUTHORING_STAGE: AuthoringStage | None = None
_CLOSEOUT_STAGE: CloseoutStage | None = None
_CONTEXT_STAGE: ContextStage | None = None
_INTAKE_STAGE: IntakeStage | None = None
_PLANNING_STAGE: PlanningStage | None = None


def __getattr__(name: str):
    """Preserve read-only compatibility for constants now owned by a Stage."""
    if name == "WORKING_DRAFT_RECEIPT_SCHEMA":
        return WORKFLOW_ARTIFACTS.WORKING_DRAFT_RECEIPT_SCHEMA
    raise AttributeError(name)


def closeout_stage() -> CloseoutStage:
    """Assemble the extracted Closeout Stage from existing deterministic authorities."""
    global _CLOSEOUT_STAGE
    if _CLOSEOUT_STAGE is None:
        _CLOSEOUT_STAGE = CloseoutStage(
            WorkflowContext(
                store=WorkflowStore(
                    read_object=lambda path: read_object(path),
                    write_json=lambda path, payload: write_json(path, payload),
                    sha256=lambda path: sha256(path),
                    state_path=lambda project: state_path(project),
                    load_state=lambda project, **kwargs: load_state(project, **kwargs),
                ),
            ),
            CloseoutDependencies(
                schema=SCHEMA,
                engine_entry=ENGINE_ENTRY,
                svg_to_pptx_script=SVG_TO_PPTX_SCRIPT,
                authoring=AUTHORING,
                visual_review=VISUAL_REVIEW,
                refinement_closeout=REFINEMENT_CLOSEOUT,
                geometry_compatibility=GEOMETRY_COMPATIBILITY,
                process=PROCESS,
            )
        )
    return _CLOSEOUT_STAGE


def deterministic_recovery() -> DeterministicRecovery:
    """Assemble generic recovery from the existing receipt and process authorities."""
    global _DETERMINISTIC_RECOVERY
    if _DETERMINISTIC_RECOVERY is None:
        _DETERMINISTIC_RECOVERY = DeterministicRecovery(
            schema=DETERMINISTIC_FAILURE_SCHEMA,
            recovery_environment_key=FAILURE_RECEIPT.RECOVERY_FINGERPRINT_ENV,
            read_object=lambda path: read_object(path),
            write_json=lambda path, payload: write_json(path, payload),
            sha256=lambda path: sha256(path),
            executor=COMMAND_EXECUTOR,
        )
    return _DETERMINISTIC_RECOVERY


def authoring_stage() -> AuthoringStage:
    """Assemble Authoring from existing page-state and deterministic helper authorities."""
    global _AUTHORING_STAGE
    _configure_authoring_runtime()
    if _AUTHORING_STAGE is None:
        _AUTHORING_STAGE = AuthoringStage(
            WorkflowContext(
                store=WorkflowStore(
                    read_object=lambda path: read_object(path),
                    write_json=lambda path, payload: write_json(path, payload),
                    sha256=lambda path: sha256(path),
                    state_path=lambda project: state_path(project),
                    load_state=lambda project, **kwargs: load_state(project, **kwargs),
                ),
            ),
            AuthoringDependencies(
                schema=SCHEMA,
                max_candidate_slots=MAX_CANDIDATE_SLOTS,
                authority=AUTHORING,
                sync_timing=lambda project, stage: sync_create_timing(project, stage),
                load_state=lambda project, **kwargs: load_state(project, **kwargs),
                reconcile=lambda project, state: reconcile(project, state),
                state_path=lambda project: state_path(project),
                write_json=lambda path, payload: write_json(path, payload),
                page_blocker=lambda project: page_hard_blocker_action(project),
                density_action=lambda project: first_content_density_action(project),
                missing_input_pages=lambda project, state: missing_input_pages(project, state),
                prepare_candidate_inputs=lambda project, pages: prepare_candidate_inputs(project, pages),
                allocate_candidates=lambda project, state: allocate_candidates(project, state),
                candidate_work_ready=lambda project, state: candidate_work_ready(project, state),
                sequential_action=lambda project, state: sequential_main_action(project, state),
                prepare_authoritative_inputs=lambda project, page: prepare_authoritative_inputs(project, page),
                authoritative_scaffold_path=lambda project, page: authoritative_scaffold_path(project, page),
                action_output_paths=lambda project, payload: _action_output_paths(project, payload),
                action_input_paths=lambda payload: _action_input_paths(payload),
                action_read_paths=lambda payload: _action_read_paths(payload),
            ),
        )
    return _AUTHORING_STAGE


def resolve_authoring_transition(
    project: Path,
    transition,
) -> dict[str, object]:
    def closeout_handoff() -> dict[str, object]:
        return with_resource_policy(
            project,
            closeout_stage().handoff(
                project,
                transition.value,
                max_candidate_slots=MAX_CANDIDATE_SLOTS,
            ),
        )

    return WORKFLOW_ENGINE.resolve(transition, {"closeout": closeout_handoff})


def planning_stage() -> PlanningStage:
    """Assemble Planning from the existing compiler and Storyboard authorities."""
    global _PLANNING_STAGE
    _configure_planning_runtime()
    if _PLANNING_STAGE is None:
        def locked_write(path: Path, payload: object) -> None:
            project = path.parents[1]
            with project_workflow_lock(project):
                write_json(path, payload)

        _PLANNING_STAGE = PlanningStage(
            WorkflowContext(
                store=WorkflowStore(
                    read_object=lambda path: read_object(path),
                    write_json=lambda path, payload: write_json(path, payload),
                    sha256=lambda path: sha256(path),
                    state_path=lambda project: state_path(project),
                    load_state=lambda project, **kwargs: load_state(project, **kwargs),
                ),
            ),
            PlanningDependencies(
                engine_entry=ENGINE_ENTRY,
                planning=PLANNING,
                storyboard=STORYBOARD,
                write_json=lambda path, payload: write_json(path, payload),
                read_object=lambda path: read_object(path),
                sha256=lambda path: sha256(path),
                resume_confirmation=lambda project: resume_after_storyboard_confirmation(project),
                pause_confirmation=lambda project: pause_for_storyboard_confirmation(project),
                locked_write=locked_write,
            ),
        )
    return _PLANNING_STAGE


def context_stage() -> ContextStage:
    """Assemble Context from the existing compiler and research-wave authority."""
    global _CONTEXT_STAGE
    _configure_context_runtime()
    if _CONTEXT_STAGE is None:
        _CONTEXT_STAGE = ContextStage(
            WorkflowContext(
                store=WorkflowStore(
                    read_object=lambda path: read_object(path),
                    write_json=lambda path, payload: write_json(path, payload),
                    sha256=lambda path: sha256(path),
                    state_path=lambda project: state_path(project),
                    load_state=lambda project, **kwargs: load_state(project, **kwargs),
                ),
            ),
            ContextDependencies(
                research_wave_schema=RESEARCH_WAVE_SCHEMA,
                context_authority=CONTEXT,
                load_research_wave=lambda project: load_research_wave_for_transition(project),
                write_json=lambda path, payload: write_json(path, payload),
                sha256=lambda path: sha256(path),
            ),
        )
    return _CONTEXT_STAGE


def intake_stage() -> IntakeStage:
    """Assemble Intake from the existing template and project-manager authorities."""
    global _INTAKE_STAGE
    _configure_intake_runtime()
    if _INTAKE_STAGE is None:
        def locked_apply_fallback(project: Path, completion: dict[str, object]) -> None:
            with project_workflow_lock(project):
                PROJECT_MANAGER.ProjectManager().apply_template_style_fallback(
                    project,
                    completion,
                )

        _INTAKE_STAGE = IntakeStage(
            WorkflowContext(
                store=WorkflowStore(
                    read_object=lambda path: read_object(path),
                    write_json=lambda path, payload: write_json(path, payload),
                    sha256=lambda path: sha256(path),
                    state_path=lambda project: state_path(project),
                    load_state=lambda project, **kwargs: load_state(project, **kwargs),
                ),
            ),
            IntakeDependencies(
                engine_entry=ENGINE_ENTRY,
                template_profile=TEMPLATE_PROFILE,
                project_manager_factory=PROJECT_MANAGER.ProjectManager,
                read_object=lambda path: read_object(path),
                template_action=lambda project, spec: template_pre_authoring_action(project, spec),
                locked_apply_fallback=locked_apply_fallback,
            ),
        )
    return _INTAKE_STAGE


def lifecycle_stages() -> tuple[object, ...]:
    """Return the five assembled lifecycle Stages in their fixed order."""
    return (
        intake_stage(),
        context_stage(),
        planning_stage(),
        authoring_stage(),
        closeout_stage(),
    )


def read_object(path: Path) -> dict[str, object] | None:
    if not path.is_file():
        return None
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def write_json(path: Path, payload: object) -> None:
    write_json_atomically(path, payload)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def state_path(project: Path) -> Path:
    return project / "analysis" / "workflow_state.json"


def research_wave_state_path(project: Path) -> Path:
    return CONTEXT_STAGE_RUNTIME.research_wave_state_path(project)


def project_artifact(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{label} path is missing")
    raw = Path(value)
    path = raw.resolve() if raw.is_absolute() else (project / raw).resolve()
    try:
        path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"{label} escapes the task project") from exc
    return path


def context_dispatch_records(project: Path, route_path: Path) -> list[dict[str, object]]:
    return _context_compat("context_dispatch_records", project, route_path)


def validate_research_member_receipt(
    project: Path,
    receipt: Path,
    task_id: str,
    route_hash: str,
    expected_outputs: list[str],
    output_hashes: dict[str, object],
) -> None:
    return _context_compat(
        "validate_research_member_receipt",
        project,
        receipt,
        task_id,
        route_hash,
        expected_outputs,
        output_hashes,
    )


def sync_research_wave_state(project: Path, route_path: Path) -> dict[str, object]:
    return _context_compat("sync_research_wave_state", project, route_path)


def page_count(project: Path) -> int:
    _configure_authoring_runtime()
    return AUTHORING_STAGE_RUNTIME.page_count(project)


def workflow_route(project: Path) -> str:
    _configure_intake_runtime()
    return INTAKE_STAGE_RUNTIME.workflow_route(project)


def resource_policy(project: Path, stage: str) -> dict[str, object]:
    return WORKFLOW_POLICY.resource_policy(
        project,
        stage,
        route=workflow_route(project),
        policies=STAGE_POLICIES,
        skill_root=SKILL_ROOT,
        forbidden=[
            str(SKILL_ROOT / "SKILL.md"),
            str(SKILL_ROOT / "references" / "generation-main-chain.md"),
            str(SKILL_ROOT / "references" / "presentation-engine"),
        ],
        instruction=(
            "Read only read_exactly plus the listed project_inputs for this stage. "
            "Do not traverse the Skill, reread SKILL.md, load generation-main-chain.md, "
            "or inspect validator/parser source. A later workflow response will replace "
            "this policy when the stage changes."
        ),
    )


def with_resource_policy(project: Path, payload: dict[str, object]) -> dict[str, object]:
    stage = str(payload.get("stage") or "")
    enriched = {
        **payload,
        "engine_argv_prefix": [sys.executable, str(ENGINE_ENTRY)],
        "resource_policy": resource_policy(project, stage),
    }
    action = action_contract(project, enriched)
    if action.get("boundary") == "model-input":
        action.setdefault(
            "continuation",
            {
                "kind": "execute-or-delegate-domain-work",
                "resume": "workflow-drive-after-completion",
                "must_continue_without_user_wakeup": True,
            },
        )
        if enriched.get("status") == "waiting":
            enriched["status"] = "ready"
    enriched["action"] = action
    return enriched


def planning_draft_ready(project: Path) -> bool:
    return planning_stage()._draft_ready(project)


def deterministic_failure_path(project: Path) -> Path:
    return FAILURE_RECEIPT.receipt_path(project)


def closeout_step_recovery_path(project: Path) -> Path:
    return closeout_stage().recovery_path(project)


def pending_closeout_step_recovery(project: Path) -> dict[str, object] | None:
    return closeout_stage().pending_recovery(project)

def deterministic_input_fingerprint(action: dict[str, object]) -> str:
    """Bind one mechanical attempt to argv and every declared existing input."""
    return deterministic_recovery().input_fingerprint(action)


def pending_deterministic_failure_action(project: Path) -> dict[str, object] | None:
    receipt_path = deterministic_failure_path(project)
    receipt = VALIDATOR_FAILURE.reopen_legacy_path_mismatch(
        project,
        FAILURE_RECEIPT.read_receipt(project),
        load_state=load_state,
        load_object=read_object,
        candidate_record=candidate_record,
        input_fingerprint=deterministic_recovery().input_fingerprint,
        execution_failure_fingerprint=(
            deterministic_recovery().execution_failure_fingerprint
        ),
        python_executable=sys.executable,
        engine_entry=ENGINE_ENTRY,
        sha256=sha256,
        write_json=write_json,
        receipt_path=receipt_path,
    )
    pending = deterministic_recovery().pending_action(
        project,
        receipt_path=receipt_path,
        receipt=receipt,
        engine_entry=ENGINE_ENTRY,
        python_executable=sys.executable,
        workflow_schema=SCHEMA,
        fallback_stage="authoring",
    )
    if pending is not None and pending.get("status") == "failed":
        module = STAGE_MODULE_BY_NAME.get(str(pending.get("stage") or ""))
        presenter = getattr(module, "present_terminal_recovery", None)
        if callable(presenter):
            return presenter(pending)
    return pending


def _project_argv(project: Path, command: str) -> list[str]:
    return WORKFLOW_POLICY.project_argv(
        project,
        command,
        ENGINE_ENTRY,
        sys.executable,
    )


def _stage_action_argv(project: Path, payload: dict[str, object]) -> list[str]:
    if WORKFLOW_POLICY.has_declared_argv(payload):
        return WORKFLOW_POLICY.declared_argv(payload)
    stage = str(payload.get("stage") or "")
    module = STAGE_MODULE_BY_NAME.get(stage)
    resolver = getattr(module, "default_action_argv", None)
    return resolver(project, ENGINE_ENTRY) if callable(resolver) else []


def _action_output_paths(project: Path, payload: dict[str, object]) -> list[str]:
    stage = str(payload.get("stage") or "")
    module = STAGE_MODULE_BY_NAME.get(stage)
    resolver = getattr(module, "default_action_output_paths", None)
    return WORKFLOW_POLICY.first_declared(
        (
            lambda: WORKFLOW_POLICY.declared_output_paths(payload),
            lambda: AUTHORING_STAGE_RUNTIME.action_output_paths(project, payload),
            lambda: resolver(project) if callable(resolver) else [str(state_path(project))],
        )
    )


def _action_input_paths(payload: dict[str, object]) -> list[str]:
    return WORKFLOW_POLICY.declared_paths(payload, "input_paths")


def _action_read_paths(payload: dict[str, object]) -> list[str]:
    return WORKFLOW_POLICY.declared_paths(payload, "read_paths")


def nonempty_text(value: object) -> bool:
    return INTAKE_STAGE_RUNTIME.nonempty_text(value)


CREATE_RECOMMENDATION_FIELDS = INTAKE_STAGE_RUNTIME.CREATE_RECOMMENDATION_FIELDS
MODEL_CREATE_RECOMMENDATION_FIELDS = INTAKE_STAGE_RUNTIME.MODEL_CREATE_RECOMMENDATION_FIELDS


def _lexical_enum(value: object, separator: str = "-") -> str:
    return INTAKE_STAGE_RUNTIME._lexical_enum(value, separator)


def _timestamp_with_timezone(value: object) -> bool:
    return INTAKE_STAGE_RUNTIME._timestamp_with_timezone(value)


def create_contract_semantic_input_issues(project: Path) -> list[str]:
    return _intake_compat("create_contract_semantic_input_issues", project)


def create_contract_semantic_inputs_ready(project: Path) -> bool:
    return _intake_compat("create_contract_semantic_inputs_ready", project)


def context_plan_semantic_input_issues(project: Path) -> list[str]:
    return list(CONTEXT.context_plan_semantic_input_issues(project))


def context_plan_semantic_inputs_ready(project: Path) -> bool:
    return not context_plan_semantic_input_issues(project)


def context_semantic_input_issues(project: Path) -> list[str]:
    return list(CONTEXT.context_package_semantic_input_issues(project))


def context_semantic_inputs_ready(project: Path) -> bool:
    return not context_semantic_input_issues(project)


def planning_semantic_input_issues(project: Path) -> list[str]:
    """Expose the Planning authority's complete field-level diagnosis."""
    return list(PLANNING.planning_semantic_input_issues(project))


def planning_semantic_inputs_ready(project: Path) -> bool:
    """Readiness has no second predicate; it is exactly an empty issue list."""
    return not planning_semantic_input_issues(project)


def bounded_research_budget(project: Path) -> dict[str, object]:
    return _context_compat("bounded_research_budget", project)


def context_model_work_action(
    project: Path,
    *,
    kind: str,
    route: str,
    read_paths: list[Path],
) -> dict[str, object]:
    return _context_compat(
        "context_model_work_action",
        project,
        kind=kind,
        route=route,
        read_paths=read_paths,
    )


def action_contract(project: Path, payload: dict[str, object]) -> dict[str, object]:
    builder = ActionEnvelopeBuilder(
        terminal_output=lambda current: str(
            AUTHORING.WORKFLOW_TIMING.output_path(current, "create")
        ),
        stage_actions=tuple(stage.action_contract for stage in lifecycle_stages()),
        stage_argv=_stage_action_argv,
        read_paths=_action_read_paths,
        input_paths=_action_input_paths,
        output_paths=_action_output_paths,
        decorators=(intake_stage().decorate_action,),
    )
    return builder.build(project, payload)


def research_wave_action(
    project: Path,
    route_path: Path,
) -> dict[str, object] | None:
    return _context_compat("research_wave_action", project, route_path)

def context_action_contract(project: Path) -> dict[str, object]:
    return _context_compat("context_action_contract", project)


def sync_create_timing(project: Path, stage: str) -> None:
    LifecycleTimingCoordinator(
        timing=AUTHORING.WORKFLOW_TIMING,
        enabled=INTAKE_STAGE_RUNTIME.timing_enabled,
    ).sync(project, stage)


def pause_for_storyboard_confirmation(project: Path) -> None:
    timing = AUTHORING.WORKFLOW_TIMING
    path = timing.output_path(project, "create")
    if path.is_file():
        timing.ensure_paused(project, "create", "human-confirmation-wait")


def resume_after_storyboard_confirmation(project: Path) -> None:
    timing = AUTHORING.WORKFLOW_TIMING
    path = timing.output_path(project, "create")
    if path.is_file():
        timing.ensure_resumed(project, "create", "human-confirmation-wait")


def start_candidate_timing(project: Path, identifier: str, page: str) -> None:
    timing = AUTHORING.WORKFLOW_TIMING
    if timing.output_path(project, "create").is_file():
        timing.ensure_candidate_wait_started(project, identifier, page)


def complete_candidate_timing(project: Path, identifier: str) -> None:
    timing = AUTHORING.WORKFLOW_TIMING
    if timing.output_path(project, "create").is_file():
        timing.ensure_candidate_wait_completed(project, identifier)


def report_passed(path: Path) -> bool:
    value = read_object(path)
    return value is not None and value.get("status") == "passed"


def planning_action(
    project: Path,
    *,
    ready_next_action: str,
    output_paths: list[str],
) -> dict[str, object]:
    _configure_planning_runtime()
    return PLANNING_STAGE_RUNTIME.planning_action(
        project,
        ready_next_action=ready_next_action,
        output_paths=output_paths,
    )


def _structured_template_required(spec: dict[str, object]) -> bool:
    return INTAKE_STAGE_RUNTIME._structured_template_required(spec)


def _canonical_template_capability_issues(project: Path) -> list[str]:
    _configure_intake_runtime()
    return INTAKE_STAGE_RUNTIME._canonical_template_capability_issues(project)


def template_style_fallback_evidence(
    project: Path,
    issues: list[str],
    read_paths: list[Path],
) -> dict[str, object]:
    return _intake_compat(
        "template_style_fallback_evidence",
        project,
        issues,
        read_paths,
    )


def _task_template_input(*args, **kwargs):
    return _intake_compat("_task_template_input", *args, **kwargs)


def _task_template_frame_pack(*args, **kwargs):
    return _intake_compat("_task_template_frame_pack", *args, **kwargs)


def template_pre_authoring_action(
    project: Path,
    spec: dict[str, object],
) -> dict[str, object] | None:
    return _intake_compat("template_pre_authoring_action", project, spec)


def pre_authoring_action(project: Path) -> dict[str, object] | None:
    transition = WORKFLOW_ENGINE.first_stage_result(
        lifecycle_stages()[:3],
        "advance",
        project,
    )
    return transition.value if transition is not None else None


def _authoring_compat(name: str, *args, **kwargs):
    _configure_authoring_runtime()
    return getattr(AUTHORING_STAGE_RUNTIME, name)(*args, **kwargs)


def initialize_state(project: Path) -> dict[str, object]:
    return _authoring_compat("initialize_state", project)


def load_state(project: Path, *, create: bool) -> dict[str, object] | None:
    return _authoring_compat("load_state", project, create=create)


def reconcile(project: Path, state: dict[str, object]) -> None:
    return _authoring_compat("reconcile", project, state)


def page_context_path(project: Path, page: str) -> Path:
    return _authoring_compat("page_context_path", project, page)


def authoritative_scaffold_path(project: Path, page: str) -> Path:
    return _authoring_compat("authoritative_scaffold_path", project, page)


def candidate_scaffold_path(project: Path, page: str) -> Path:
    return _authoring_compat("candidate_scaffold_path", project, page)


def page_inputs(project: Path, page: str) -> tuple[Path, Path]:
    return _authoring_compat("page_inputs", project, page)


def missing_input_pages(
    project: Path,
    state: dict[str, object],
) -> list[str]:
    return _authoring_compat("missing_input_pages", project, state)


def command_timeout_receipt_dir(argv: list[str]) -> Path | None:
    return _authoring_compat("command_timeout_receipt_dir", argv)


def run_checked(argv: list[str], *, label: str) -> None:
    _configure_authoring_runtime()
    return AUTHORING_STAGE_RUNTIME.run_checked(argv, label=label)


def deterministic_process_category(kind: object) -> str:
    return PROCESS_CATEGORIES.get(str(kind or ""), "validator")


def prepare_candidate_inputs(
    project: Path,
    pages: list[str],
) -> list[dict[str, object]]:
    return _authoring_compat("prepare_candidate_inputs", project, pages)


def prepare_authoritative_inputs(
    project: Path,
    page: str,
) -> dict[str, object]:
    return _authoring_compat("prepare_authoritative_inputs", project, page)


def candidate_id() -> str:
    return _authoring_compat("candidate_id")


def dispatch_payload(
    project: Path,
    page: str,
    identifier: str,
) -> dict[str, object]:
    return _authoring_compat("dispatch_payload", project, page, identifier)


def allocate_candidates(
    project: Path,
    state: dict[str, object],
) -> list[dict[str, object]]:
    return _authoring_compat("allocate_candidates", project, state)


def candidate_work_ready(
    project: Path,
    state: dict[str, object],
) -> list[dict[str, object]]:
    return _authoring_compat("candidate_work_ready", project, state)


@workflow_locked
def mark_candidate_work_started(
    project: Path,
    identifier: str,
) -> dict[str, object]:
    return _authoring_compat("mark_candidate_work_started", project, identifier)


@workflow_locked
def resume_candidate_work(
    project: Path,
    identifier: str,
    reason: str,
) -> dict[str, object]:
    return _authoring_compat("resume_candidate_work", project, identifier, reason)


def first_content_density_action(project: Path) -> dict[str, object] | None:
    return _authoring_compat("first_content_density_action", project)


@workflow_locked
def complete_first_content_density_warning(project: Path) -> dict[str, object]:
    return _authoring_compat("complete_first_content_density_warning", project)


def _contains_sha256(*args, **kwargs):
    return _authoring_compat("_contains_sha256", *args, **kwargs)


def _mechanical_report_failed(*args, **kwargs):
    return _authoring_compat("_mechanical_report_failed", *args, **kwargs)


def _precomplete_repair_targets(*args, **kwargs):
    return _authoring_compat("_precomplete_repair_targets", *args, **kwargs)


def _precomplete_failure_fingerprint(*args, **kwargs):
    return _authoring_compat("_precomplete_failure_fingerprint", *args, **kwargs)


def _precomplete_budget_attempts(*args, **kwargs):
    return _authoring_compat("_precomplete_budget_attempts", *args, **kwargs)


def _precomplete_budget_payload(*args, **kwargs):
    return _authoring_compat("_precomplete_budget_payload", *args, **kwargs)


def _migrate_precomplete_attempts(*args, **kwargs):
    return _authoring_compat("_migrate_precomplete_attempts", *args, **kwargs)


def _mark_precomplete_repairs_applied(*args, **kwargs):
    return _authoring_compat("_mark_precomplete_repairs_applied", *args, **kwargs)


def _validate_applied_precomplete_repairs(*args, **kwargs):
    return _authoring_compat("_validate_applied_precomplete_repairs", *args, **kwargs)


def _target_match_values(*args, **kwargs):
    return _authoring_compat("_target_match_values", *args, **kwargs)


def _precomplete_related_warnings(*args, **kwargs):
    return _authoring_compat("_precomplete_related_warnings", *args, **kwargs)


def _write_precomplete_repair_view(*args, **kwargs):
    return _authoring_compat("_write_precomplete_repair_view", *args, **kwargs)


def _preserved_authoring_paths(*args, **kwargs):
    return _authoring_compat("_preserved_authoring_paths", *args, **kwargs)


def _closeout_failure_identity(
    page: str,
    failed_step: object,
    reason: str,
    targets: list[object],
) -> tuple[str, list[str]]:
    """Compatibility forward to the Closeout-owned failure identity."""
    return closeout_stage().failure_identity(page, failed_step, reason, targets)




def current_failed_authoring_reports(
    project: Path,
    page: str,
    svg: Path,
) -> list[Path]:
    return _authoring_compat("current_failed_authoring_reports", project, page, svg)


def active_authoring_action(project: Path, page: str) -> dict[str, object]:
    return _authoring_compat("active_authoring_action", project, page)


def sequential_main_action(
    project: Path,
    state: dict[str, object],
) -> dict[str, object] | None:
    return _authoring_compat("sequential_main_action", project, state)




def complete_closeout_review(
    project: Path,
    stage: str,
    completion: dict[str, object],
) -> dict[str, object]:
    """Bind perceptual judgments to current deterministic review surfaces."""
    transition = closeout_stage().complete_review(project, stage, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})

@workflow_locked
def repair_closeout_page(project: Path) -> dict[str, object]:
    """Reopen the structured closeout failure target and preserve its repair receipt."""
    return closeout_stage().repair_page(project)

def page_hard_blocker_action(project: Path) -> dict[str, object] | None:
    return _authoring_compat("page_hard_blocker_action", project)


def page_delivery_warnings(project: Path) -> list[dict[str, object]]:
    """Preserve the pre-refactor warning disclosure compatibility entrypoint."""
    return closeout_stage().delivery_warnings(project)




def closeout_main_action(project: Path) -> dict[str, object]:
    """Route only between the existing closeout command and model-visible reviews."""
    return closeout_stage().main_action(project)

def _advance_stages(project: Path) -> dict[str, object]:
    timing_path = AUTHORING.WORKFLOW_TIMING.output_path(project, "create")
    if timing_path.is_file():
        timing = AUTHORING.WORKFLOW_TIMING.load(project, "create")
        if timing.get("status") in {"aborted", "failed"}:
            stages = timing.get("stages")
            latest = stages[-1] if isinstance(stages, list) and stages else {}
            stage = str(latest.get("stage") or "intake") if isinstance(latest, dict) else "intake"
            return with_resource_policy(
                project,
                {
                    "schema": SCHEMA,
                    "status": str(timing["status"]),
                    "stage": stage,
                    "next_action": "stop",
                    "reason": timing.get("abort_reason") or timing.get("failure_reason"),
                },
            )
    stage_recovery = WORKFLOW_ENGINE.first_stage_result(
        lifecycle_stages(),
        "pending_recovery",
        project,
    )
    if stage_recovery is not None:
        return stage_recovery
    failure_action = pending_deterministic_failure_action(project)
    if failure_action is not None:
        if isinstance(failure_action.get("action"), dict):
            return failure_action
        return with_resource_policy(
            project,
            {"schema": SCHEMA, "status": "recovery-ready", **failure_action},
        )
    prerequisite = pre_authoring_action(project)
    if prerequisite is not None:
        sync_create_timing(project, str(prerequisite["stage"]))
        return with_resource_policy(
            project,
            {"schema": SCHEMA, "status": "waiting", **prerequisite},
        )
    authored = resolve_authoring_transition(project, authoring_stage().advance(project))
    return (
        authored
        if isinstance(authored.get("action"), dict)
        else with_resource_policy(project, authored)
    )

@workflow_locked
def advance(project: Path) -> dict[str, object]:
    """Advance the assembled lifecycle Stages under one project lock."""
    return _advance_stages(project)


def _command_failed(
    project: Path,
    result: dict[str, object],
    action: dict[str, object],
    step: dict[str, object],
) -> tuple[dict[str, object] | None, bool]:
    post_failure = advance(project)
    next_action = post_failure.get("action")
    kind = str(step["kind"])
    if isinstance(next_action, dict) and next_action.get("boundary") == "deterministic-command":
        transitioned_kind = str(next_action.get("kind") or "")
        if transitioned_kind and transitioned_kind != kind:
            step["failure_transition"] = transitioned_kind
            return None, True
        failure = deterministic_recovery().execution_failure_fingerprint(kind, step)
        semantic_repair = next(
            (
                repaired
                for repaired in (
                    stage.repair_failed_input(
                        project,
                        kind,
                        next_action,
                        failure,
                        step["output_tail"],
                        ENGINE_ENTRY,
                    )
                    for stage in lifecycle_stages()
                )
                if repaired is not None
            ),
            None,
        )
        if semantic_repair is not None:
            post_failure["action"] = semantic_repair
            post_failure["next_action"] = semantic_repair["kind"]
        else:
            receipt_path = deterministic_failure_path(project)
            deterministic_recovery().record_failure(
                receipt_path=receipt_path,
                stage=result.get("stage"),
                kind=kind,
                action=action,
                step=step,
                idempotent=kind in IDEMPOTENT_RECOVERY_KINDS,
            )
            pending = pending_deterministic_failure_action(project)
            assert pending is not None
            post_failure = (
                pending
                if isinstance(pending.get("action"), dict)
                else with_resource_policy(
                    project,
                    {"schema": SCHEMA, "status": "recovery-ready", **pending},
                )
            )
    elif isinstance(next_action, dict) and next_action.get("boundary") in {"model-input", "terminal"}:
        next_action["failure_fingerprint"] = (
            deterministic_recovery().boundary_failure_fingerprint(kind, action, step)
        )
    return post_failure, False


def drive(project: Path) -> dict[str, object]:
    """Run declared deterministic actions to the next Agent boundary."""
    return WORKFLOW_DRIVER.run(project, advance=advance, command_failed=_command_failed)


def recover_deterministic_command(
    project: Path,
    failure_fingerprint: str,
) -> dict[str, object]:
    """Retry one fingerprint-bound mechanical command exactly once."""
    project = project.resolve()
    receipt_path = deterministic_failure_path(project)
    existing = FAILURE_RECEIPT.read_receipt(project)
    action_kind = existing.get("action_kind") if isinstance(existing, dict) else None
    recovery = deterministic_recovery().recover_once(
        receipt_path=receipt_path,
        failure_fingerprint=failure_fingerprint,
        environment=os.environ,
        category=deterministic_process_category(action_kind),
        label=f"workflow-recovery-{action_kind}",
        receipt_dir=project / "analysis" / "process-timeouts",
    )
    if not recovery.recovered:
        terminal = pending_deterministic_failure_action(project)
        return terminal or {
            "schema": SCHEMA,
            "status": "failed",
            "action": {"boundary": "terminal"},
        }
    return drive(project)


def recover_closeout_step(project: Path) -> dict[str, object]:
    """Retry one non-page Closeout failure once without reopening any page."""
    transition = closeout_stage().recover_step(project)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})

def complete_context_plan(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Bind compiler-owned Context-plan fields, then drive once."""
    transition = context_stage().complete_plan(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})


def complete_context_package(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Bind compiler-owned Context-package fields, then drive once."""
    transition = context_stage().complete_package(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})


def complete_template_profile(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Compile one bounded template profile completion, then continue the workflow."""
    transition = intake_stage().complete_template_profile(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})


def complete_template_style_fallback(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Compile fresh user approval into the canonical Create state and resume."""
    transition = intake_stage().complete_template_fallback(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})

def complete_planning(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Persist one typed semantic payload, then drive through deterministic Planning."""
    transition = planning_stage().complete(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})


def complete_storyboard_approval(
    project: Path,
    completion: dict[str, object],
) -> dict[str, object]:
    """Compile semantic user confirmation into a hash-bound approval receipt."""
    transition = planning_stage().approve_storyboard(project, completion)
    return WORKFLOW_ENGINE.resolve(transition, {"drive": lambda: drive(project)})

def load_research_wave_for_transition(project: Path) -> dict[str, object]:
    return _context_compat("load_research_wave_for_transition", project)


@workflow_locked
def mark_main_research_completed(
    project: Path,
    dispatch_id: str,
) -> dict[str, object]:
    return context_stage().mark_main_completed(project, dispatch_id)

@workflow_locked
def mark_main_research_failed(
    project: Path,
    dispatch_id: str,
    reason: str,
) -> dict[str, object]:
    return context_stage().mark_main_failed(project, dispatch_id, reason)

def candidate_record(
    state: dict[str, object],
    identifier: str,
) -> dict[str, object]:
    return _authoring_compat("candidate_record", state, identifier)


def _repair_targets(*args, **kwargs):
    return _authoring_compat("_repair_targets", *args, **kwargs)


def _candidate_repair_result(*args, **kwargs):
    return _authoring_compat("_candidate_repair_result", *args, **kwargs)


def mark_candidate_ready(
    project: Path,
    identifier: str,
) -> dict[str, object]:
    _configure_authoring_runtime()
    return AUTHORING_STAGE_RUNTIME.mark_candidate_ready(
        project,
        identifier,
        state_lock=lambda: project_workflow_lock(project),
        infrastructure_failure=lambda exc: (
            VALIDATOR_FAILURE.route_candidate_validation_failure(
                project,
                identifier,
                page=exc.page,
                detail=str(exc),
                schema=SCHEMA,
                engine_entry=ENGINE_ENTRY,
                failure_receipt=FAILURE_RECEIPT,
                recovery=deterministic_recovery(),
                load_state=load_state,
                candidate_record=candidate_record,
                state_path=state_path,
                pending_action=pending_deterministic_failure_action,
                decorate=with_resource_policy,
            )
        ),
    )


@workflow_locked
def status(project: Path) -> dict[str, object]:
    _configure_authoring_runtime()
    result = AUTHORING_STAGE_RUNTIME.status(project)
    result["pre_authoring"] = pre_authoring_action(project)
    return result


@workflow_locked
def abort_workflow(project: Path, reason: str) -> dict[str, object]:
    _configure_authoring_runtime()
    return AUTHORING_STAGE_RUNTIME.abort_workflow(project, reason)


@workflow_locked
def resume_page_repair(project: Path, page: str) -> dict[str, object]:
    _configure_authoring_runtime()
    return AUTHORING_STAGE_RUNTIME.resume_page_repair(project, page)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Advance one PPT Pro workflow state.")
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "action",
        choices=(
            "status",
            "advance",
            "drive",
            "complete-context-plan",
            "complete-context-package",
            "complete-template-profile",
            "complete-template-style-fallback",
            "complete-planning",
            "complete-storyboard-approval",
            "complete-first-content-density-warning",
            "recover-deterministic",
            "recover-closeout-step",
            "research-main-completed",
            "research-main-failed",
            "candidate-ready",
            "candidate-work-started",
            "candidate-work-resume",
            "complete-closeout-review",
            "repair-closeout-page",
            "resume-page-repair",
            "abort",
        ),
    )
    parser.add_argument("candidate_id", nargs="?")
    parser.add_argument("--reason")
    parser.add_argument("--completion-json")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    project = args.project.resolve()
    try:
        if args.action == "status":
            result = status(project)
        elif args.action == "advance":
            result = advance(project)
        elif args.action == "drive":
            result = drive(project)
        elif args.action in {"complete-context-plan", "complete-context-package"}:
            if not args.completion_json:
                raise ValueError(f"{args.action} requires --completion-json")
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError("Context completion JSON must be an object")
            result = (
                complete_context_plan(project, completion)
                if args.action == "complete-context-plan"
                else complete_context_package(project, completion)
            )
        elif args.action == "recover-deterministic":
            if not args.candidate_id:
                raise ValueError("recover-deterministic requires failure fingerprint")
            result = recover_deterministic_command(project, args.candidate_id)
        elif args.action == "complete-first-content-density-warning":
            result = complete_first_content_density_warning(project)
        elif args.action == "recover-closeout-step":
            result = recover_closeout_step(project)
        elif args.action == "complete-template-profile":
            if not args.completion_json:
                raise ValueError("complete-template-profile requires --completion-json")
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError("Template profile completion JSON must be an object")
            result = complete_template_profile(project, completion)
        elif args.action == "complete-template-style-fallback":
            if not args.completion_json:
                raise ValueError(
                    "complete-template-style-fallback requires --completion-json"
                )
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError(
                    "Template style fallback completion JSON must be an object"
                )
            result = complete_template_style_fallback(project, completion)
        elif args.action == "complete-planning":
            if not args.completion_json:
                raise ValueError("complete-planning requires --completion-json")
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError("Planning completion JSON must be an object")
            result = complete_planning(project, completion)
        elif args.action == "complete-storyboard-approval":
            if not args.completion_json:
                raise ValueError(
                    "complete-storyboard-approval requires --completion-json"
                )
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError("Storyboard approval completion JSON must be an object")
            result = complete_storyboard_approval(project, completion)
        elif args.action == "research-main-completed":
            if not args.candidate_id:
                raise ValueError("research-main-completed requires dispatch_id")
            result = mark_main_research_completed(project, args.candidate_id)
        elif args.action == "research-main-failed":
            if not args.candidate_id or not args.reason:
                raise ValueError(
                    "research-main-failed requires dispatch_id and --reason"
                )
            result = mark_main_research_failed(
                project,
                args.candidate_id,
                args.reason,
            )
        elif args.action == "candidate-ready":
            if not args.candidate_id:
                raise ValueError("candidate-ready requires candidate_id")
            result = mark_candidate_ready(project, args.candidate_id)
        elif args.action == "candidate-work-started":
            if not args.candidate_id:
                raise ValueError("candidate-work-started requires candidate_id")
            result = mark_candidate_work_started(project, args.candidate_id)
        elif args.action == "candidate-work-resume":
            if not args.candidate_id or not args.reason:
                raise ValueError(
                    "candidate-work-resume requires candidate_id and --reason"
                )
            result = resume_candidate_work(
                project,
                args.candidate_id,
                args.reason,
            )
        elif args.action == "complete-closeout-review":
            if not args.candidate_id or not args.completion_json:
                raise ValueError(
                    "complete-closeout-review requires review stage and --completion-json"
                )
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise ValueError("closeout review completion JSON must be an object")
            result = complete_closeout_review(
                project,
                args.candidate_id,
                completion,
            )
        elif args.action == "repair-closeout-page":
            result = repair_closeout_page(project)
        elif args.action == "resume-page-repair":
            if not args.candidate_id:
                raise ValueError("resume-page-repair requires page")
            result = resume_page_repair(project, args.candidate_id)
        elif args.action == "abort":
            if not args.reason:
                raise ValueError("abort requires --reason")
            result = abort_workflow(project, args.reason)
        else:
            raise ValueError(f"unsupported workflow action: {args.action}")
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        result = {"schema": SCHEMA, "status": "failed", "error": str(exc)}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    drive_state = result.get("deterministic_drive")
    drive_failed = (
        isinstance(drive_state, dict)
        and drive_state.get("status") == "command-failed"
    )
    return 1 if result.get("status") == "failed" or drive_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
