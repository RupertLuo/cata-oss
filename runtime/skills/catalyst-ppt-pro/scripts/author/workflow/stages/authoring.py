"""Boundary: PPT Pro Authoring lifecycle Stage; owns page/candidate wave orchestration and Closeout handoff only."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time
from typing import Any, Callable

from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.model import Transition
from scripts.presentation_engine.schema_identity import accepted_schemas


STAGE_NAME = "authoring"
SVG_QUALITY_REPORT_SCHEMAS = accepted_schemas("svg-quality-report.v1")
PRECOMPLETE_REPAIR_BUDGET_SCHEMA = "catalyst.page-precomplete-repair-budget.v3"
PRECOMPLETE_REPAIR_VIEW_SCHEMA = "catalyst.page-precomplete-repair-view.v1"
REPAIR_FAILURE_KEYS = {
    "code",
    "id",
    "file",
    "kind",
    "message",
    "scope",
    "severity",
    "container",
    "element",
    "text",
    "text_index",
    "text_box",
    "safe_box",
    "obstacle",
    "obstacle_box",
    "clearance",
    "axis",
    "token",
    "span",
    "tolerance",
    "anchors",
    "frame",
    "minimum_width",
    "actual",
    "expected",
    "left",
    "right",
    "repair",
}
DETERMINISTIC_ACTION_KINDS = frozenset(
    {
        "author-main-page",
        "submit-authored-page",
        "integrate-candidate",
        "resume-submit",
        "complete-reviewed-page",
        "run-first-content-density",
    }
)
IDEMPOTENT_RECOVERY_KINDS = DETERMINISTIC_ACTION_KINDS
PROCESS_CATEGORIES = {
    "author-main-page": "validator",
    "submit-authored-page": "validator",
    "integrate-candidate": "validator",
    "resume-submit": "validator",
    "complete-reviewed-page": "validator",
    "run-first-content-density": "validator",
}
RESOURCE_POLICIES = {
    "authoring": {
        "resources": {
            "direct-create": ["references/financial-quality-contract.md"],
            "full-create": ["references/financial-quality-contract.md"],
        },
        "project_inputs": [
            "deck_plan.json",
            "design_spec.md",
            "spec_lock.md",
            "analysis/scale_readiness_report.json",
        ],
    }
}
CANDIDATE_CHECK_SCHEMA = "catalyst.page-candidate-check.v2"
CANDIDATE_VALIDATION_LEASE_NS = 5 * 60 * 1_000_000_000
CANDIDATE_CHECK_INPUT_KEYS = frozenset(
    {
        "candidate_source_sha256",
        "presentation_spec_sha256",
        "spec_lock_sha256",
        "design_spec_sha256",
        "template_source_sha256",
        "templates_sha256",
        "images_sha256",
    }
)


class CandidateValidationInfrastructureError(RuntimeError):
    """Validator execution failed before it could produce a domain gate report."""

    def __init__(self, candidate_id: str, page: str, detail: str) -> None:
        self.candidate_id = candidate_id
        self.page = page
        self.detail = " ".join(detail.split())[-2000:] or "validator raised without detail"
        super().__init__(
            f"candidate validator infrastructure failed for {candidate_id} ({page}): "
            f"{self.detail}"
        )


class CandidateValidationClaimStale(RuntimeError):
    """A completed validator no longer owns the candidate state it started from."""


def action_output_paths(
    project: Path,
    payload: dict[str, object],
) -> list[str]:
    paths: list[str] = []
    dispatches = payload.get("dispatches")
    if isinstance(dispatches, list):
        for dispatch in dispatches:
            if isinstance(dispatch, dict) and isinstance(dispatch.get("output_path"), str):
                paths.append(str(project / str(dispatch["output_path"])))
    main_action = payload.get("main_action")
    if isinstance(main_action, dict):
        declared = main_action.get("output_paths")
        if isinstance(declared, list) and all(isinstance(item, str) for item in declared):
            paths.extend(declared)
        for key in ("candidate_source", "output_path", "check"):
            value = main_action.get(key)
            if isinstance(value, str):
                paths.append(value)
        page = main_action.get("page")
        if isinstance(page, str) and main_action.get("kind") == "author-main-page":
            paths.append(str(project / "svg_output" / f"{page}.svg"))
    return list(dict.fromkeys(paths))


def default_action_output_paths(project: Path) -> list[str]:
    return [str(project / "analysis" / "workflow_state.json")]


def present_terminal_recovery(payload: dict[str, object]) -> dict[str, object]:
    action = payload.get("action")
    if not isinstance(action, dict):
        return payload
    outputs = action.pop("existing_output_paths", [])
    draft_paths = [value for value in outputs if isinstance(value, str)]
    action.update(
        {
            "draft_paths": draft_paths,
            "delivery_status": "unverified-draft" if draft_paths else "blocked",
            "instruction": (
                "Expose any draft_paths with this blocker for manual recovery, but do not "
                "describe them as Receipt-verified deliverables."
            ),
        }
    )
    return payload


@dataclass(frozen=True)
class AuthoringDependencies:
    schema: str
    max_candidate_slots: int
    authority: Any
    sync_timing: Callable[[Path, str], None]
    load_state: Callable[..., dict[str, object] | None]
    reconcile: Callable[[Path, dict[str, object]], None]
    state_path: Callable[[Path], Path]
    write_json: Callable[[Path, object], None]
    page_blocker: Callable[[Path], dict[str, object] | None]
    density_action: Callable[[Path], dict[str, object] | None]
    missing_input_pages: Callable[[Path, dict[str, object]], list[str]]
    prepare_candidate_inputs: Callable[[Path, list[str]], list[dict[str, object]]]
    allocate_candidates: Callable[[Path, dict[str, object]], list[dict[str, object]]]
    candidate_work_ready: Callable[[Path, dict[str, object]], list[dict[str, object]]]
    sequential_action: Callable[[Path, dict[str, object]], dict[str, object] | None]
    prepare_authoritative_inputs: Callable[[Path, str], dict[str, object]]
    authoritative_scaffold_path: Callable[[Path, str], Path]
    action_output_paths: Callable[[Path, dict[str, object]], list[str]]
    action_input_paths: Callable[[dict[str, object]], list[str]]
    action_read_paths: Callable[[dict[str, object]], list[str]]


class AuthoringStage:
    def __init__(
        self,
        context: WorkflowContext,
        dependencies: AuthoringDependencies,
    ) -> None:
        self.context = context
        self.dependencies = dependencies

    def action_contract(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object] | None:
        output_paths = self.dependencies.action_output_paths
        input_paths = self.dependencies.action_input_paths
        read_paths = self.dependencies.action_read_paths
        main_action = payload.get("main_action")
        if isinstance(main_action, dict):
            kind = str(main_action.get("kind") or "")
            if kind.startswith("stop-"):
                return {**main_action, "argv": [], "input_paths": [], "boundary": "terminal"}
            if re.fullmatch(r"page-precomplete-[a-z-]+-blocked", kind):
                return {**main_action, "argv": [], "input_paths": [], "boundary": "model-input"}
        dispatches = payload.get("dispatches")
        if isinstance(dispatches, list) and dispatches:
            action = {
                "kind": "complete-authoring-candidates", "argv": [], "input_paths": [],
                "output_paths": output_paths(project, payload), "boundary": "model-input",
                "instruction": (
                    "Every returned candidate has work_mode=delegated. Before doing any candidate "
                    "authoring in the current Agent, call the host-native spawn_agent once for every "
                    "returned work item, using that item's exact instruction, output, and completion "
                    "contract. After each spawn succeeds, execute that item's start_argv exactly once. "
                    "Submit all items allowed by native capacity before waiting. A capacity-full "
                    "response must use the host's native wait/capacity mechanism and is not permission to "
                    "run the item serially in the current Agent. The current Agent may take over an item "
                    "only after spawn_agent explicitly reports that native delegation is unsupported or "
                    "permission-denied; in that case execute start_argv before taking over. Once all "
                    "successfully started items are acknowledged, call workflow drive immediately so the "
                    "main Agent executes concurrent_main_action while candidate workers run: this is P01 "
                    "on the first wave and the earliest page-ordered formal action on later waves. Do not "
                    "wait for any candidate before starting the first-wave P01 action. After P01, wait for native worker "
                    "notifications and call workflow drive whenever the next page-ordered candidate completes, "
                    "so each eligible page is integrated without waiting for the whole wave. After consuming a "
                    "worker's final notification, immediately close or release that completed native worker "
                    "through the host lifecycle operation when available, before waiting for another worker; "
                    "completed workers must not retain capacity. If a started worker fails or "
                    "is cancelled before candidate-ready, execute its resume_argv with a concrete --reason "
                    "before redispatching it. Do not shell-poll files or spawn the same in-flight candidate "
                    "twice. The Skill records only the "
                    "candidate artifact and its quality result; do not persist host executor identity or "
                    "lifecycle state in the project."
                ),
                "forbidden": ["get_goal", "file-polling", "sleep-loop", "empty-command"],
            }
            if isinstance(main_action, dict):
                action["concurrent_main_action"] = main_action
            return action
        if (
            not isinstance(main_action, dict)
            and payload.get("status") == "waiting"
            and payload.get("next_action") == "complete-active-candidate-work"
        ):
            return {
                "kind": "complete-active-candidate-work",
                "argv": [],
                "input_paths": [],
                "output_paths": [],
                "boundary": "model-input",
                "instruction": (
                    "All available candidate slots are already in flight. Wait through "
                    "the host-native agent notification mechanism, release each completed "
                    "worker after consuming its final notification, and call workflow drive "
                    "again. Do not poll files, redispatch an in-flight candidate, or run an "
                    "empty deterministic command."
                ),
                "forbidden": [
                    "get_goal",
                    "file-polling",
                    "sleep-loop",
                    "empty-command",
                    "duplicate-dispatch",
                ],
            }
        if not isinstance(main_action, dict):
            return None
        kind = str(main_action.get("kind") or "")
        if not (kind.startswith("review-") or kind in {"repair-first-content-density", "author-page-content", "repair-authored-page", "serial-fallback"}):
            return None
        return {
            "kind": kind, "argv": [], "read_paths": read_paths(payload),
            "input_paths": input_paths(payload), "output_paths": output_paths(project, payload),
            "completion_command": list(main_action.get("completion_command", [])) if isinstance(main_action.get("completion_command"), list) else [],
            "decision_argv": main_action.get("decision_argv") if isinstance(main_action.get("decision_argv"), dict) else None,
            "completion_schema": main_action.get("completion_schema") if isinstance(main_action.get("completion_schema"), dict) else None,
            "boundary": "model-input",
            "instruction": str(main_action.get("instruction")) if isinstance(main_action.get("instruction"), str) else "Inspect every read_path, edit only input_paths using the declared review schema or repair decision, then execute completion_command when non-empty and call workflow drive.",
            "forbidden": ["get_goal", "file-polling", "sleep-loop", "empty-command", "rerender-before-review", "alternate-review-path"],
        }

    def present_terminal_recovery(
        self,
        payload: dict[str, object],
    ) -> dict[str, object]:
        return present_terminal_recovery(payload)

    def repair_failed_input(
        self,
        project: Path,
        kind: str,
        action: dict[str, object],
        failure_fingerprint: str,
        output: object,
        engine_entry: Path,
    ) -> dict[str, object] | None:
        message = str(output or "")
        recoverable_first_page_evidence = (
            "first-page gate has not run" in message
            or (
                "first-page gate has not passed" in message
                and "stale" in message
            )
        )
        if kind != "integrate-candidate" or not recoverable_first_page_evidence:
            return None
        page = action.get("page")
        if page != "P02":
            return None
        self.dependencies.authority.reopen(
            project,
            "P01",
            repair_reason=(
                "refresh stale P01 evidence before integrating the next candidate"
            ),
        )
        state = self.dependencies.load_state(project, create=False)
        if state is None:
            raise RuntimeError("workflow state is missing after P01 recovery")
        self.dependencies.reconcile(project, state)
        self.dependencies.write_json(self.dependencies.state_path(project), state)
        main_action = self.dependencies.sequential_action(project, state)
        if not isinstance(main_action, dict):
            raise RuntimeError("P01 recovery produced no authoring action")
        repaired = self.action_contract(
            project,
            {
                "main_action": main_action,
                "dispatches": [],
                "prepared_inputs": [],
            },
        )
        if repaired is None or repaired.get("boundary") != "model-input":
            raise RuntimeError("P01 recovery did not produce a model repair boundary")
        repaired["failure_fingerprint"] = failure_fingerprint
        repaired["recovery_reason"] = "stale-first-page-gate"
        return repaired

    def _available_slots(self, state: dict[str, object]) -> int:
        candidates = state["candidates"]
        assert isinstance(candidates, dict)
        active = sum(
            1
            for item in candidates.values()
            if isinstance(item, dict)
            and item.get("status") in {"work-ready", "repair-ready", "in-flight", "validating"}
        )
        return self.dependencies.max_candidate_slots - active

    def _density_transition(
        self,
        project: Path,
        state: dict[str, object],
        action: dict[str, object],
        *,
        reused_suffix_pages: list[str] | None = None,
    ) -> Transition:
        self.dependencies.write_json(self.dependencies.state_path(project), state)
        kind = str(action.get("kind") or "")
        payload = {
            "schema": self.dependencies.schema,
            "status": "review-ready" if kind.startswith("repair-") else "ready",
            "stage": "authoring",
            "next_action": kind,
            "main_action": action,
            "dispatches": [],
            "prepared_inputs": [],
            "authoritative_input": None,
            "available_candidate_slots": self._available_slots(state),
            "state": str(self.dependencies.state_path(project)),
        }
        if reused_suffix_pages:
            payload["reused_suffix_pages"] = reused_suffix_pages
        return Transition.complete(payload)

    def advance(self, project: Path) -> Transition:
        dependencies = self.dependencies
        dependencies.sync_timing(project, "authoring")
        state = dependencies.load_state(project, create=True)
        assert state is not None
        dependencies.reconcile(project, state)
        page_blocker = dependencies.page_blocker(project)
        if page_blocker is not None:
            dependencies.write_json(dependencies.state_path(project), state)
            return Transition.complete({
                "schema": dependencies.schema,
                "status": "blocked",
                "stage": "authoring",
                "next_action": "stop-page-hard-blocker",
                "main_action": page_blocker,
                "dispatches": [],
                "prepared_inputs": [],
                "authoritative_input": None,
                "available_candidate_slots": 0,
                "state": str(dependencies.state_path(project)),
            })
        closeout_blocker = state.get("closeout_quality_blocker")
        if isinstance(closeout_blocker, dict):
            dependencies.write_json(dependencies.state_path(project), state)
            return Transition(
                value={
                    "state": str(dependencies.state_path(project)),
                    "closeout_blocker": closeout_blocker,
                },
                continuation="closeout",
            )
        candidates = state["candidates"]
        assert isinstance(candidates, dict)
        blocked_candidates = [
            item
            for item in candidates.values()
            if isinstance(item, dict) and item.get("status") == "hard-blocked"
        ]
        if blocked_candidates:
            blocked = sorted(
                blocked_candidates,
                key=lambda item: (
                    str(item.get("page") or ""),
                    str(item.get("candidate_id") or ""),
                ),
            )[0]
            terminal_action = blocked.get("terminal_action")
            if not isinstance(terminal_action, dict):
                raise RuntimeError("hard-blocked candidate has no terminal action")
            dependencies.write_json(dependencies.state_path(project), state)
            return Transition.complete({
                "schema": dependencies.schema,
                "status": "blocked",
                "stage": "authoring",
                "next_action": "stop-candidate-hard-blocker",
                "main_action": terminal_action,
                "dispatches": [],
                "prepared_inputs": [],
                "authoritative_input": None,
                "available_candidate_slots": 0,
                "state": str(dependencies.state_path(project)),
            })
        density_action = dependencies.density_action(project)
        if density_action is not None:
            return self._density_transition(project, state, density_action)
        reused_suffix_pages = dependencies.authority.rebind_unchanged_repair_suffix(project)
        if reused_suffix_pages:
            dependencies.reconcile(project, state)
            density_action = dependencies.density_action(project)
            if density_action is not None:
                return self._density_transition(
                    project,
                    state,
                    density_action,
                    reused_suffix_pages=reused_suffix_pages,
                )
        missing = dependencies.missing_input_pages(project, state)
        prepared_inputs = (
            dependencies.prepare_candidate_inputs(project, missing) if missing else []
        )
        dependencies.allocate_candidates(project, state)
        ready = dependencies.candidate_work_ready(project, state)
        # The first authoring wave is one main + N delegated work items.  Keep
        # P01 visible in the same transition as the candidate dispatches so the
        # caller cannot mistake candidate startup for a join barrier.
        main_action = dependencies.sequential_action(project, state)
        authoritative_input = None
        if isinstance(main_action, dict) and main_action.get("kind") == "integrate-candidate":
            authoritative_input = dependencies.prepare_authoritative_inputs(
                project,
                str(main_action["page"]),
            )
        elif (
            isinstance(main_action, dict)
            and main_action.get("kind") == "author-main-page"
            and isinstance(main_action.get("page"), str)
            and main_action.get("page") != "P01"
            and not dependencies.authoritative_scaffold_path(
                project,
                str(main_action["page"]),
            ).is_file()
        ):
            authoritative_input = dependencies.prepare_authoritative_inputs(
                project,
                str(main_action["page"]),
            )
        pages = state["pages"]
        assert isinstance(pages, dict)
        if all(
            isinstance(item, dict) and item.get("status") == "completed"
            for item in pages.values()
        ):
            dependencies.write_json(dependencies.state_path(project), state)
            return Transition(
                value={
                    "state": str(dependencies.state_path(project)),
                    "reused_suffix_pages": reused_suffix_pages,
                },
                continuation="closeout",
            )
        if ready:
            next_action, status = "complete-authoring-candidates", "ready"
        elif main_action is not None:
            next_action, status = "run-authoring-wave", "ready"
        else:
            next_action, status = "complete-active-candidate-work", "waiting"
        dependencies.write_json(dependencies.state_path(project), state)
        return Transition.complete({
            "schema": dependencies.schema,
            "status": status,
            "stage": "authoring",
            "next_action": next_action,
            "main_action": main_action,
            "dispatches": ready,
            "prepared_inputs": prepared_inputs,
            "authoritative_input": authoritative_input,
            "reused_suffix_pages": reused_suffix_pages,
            "available_candidate_slots": self._available_slots(state),
            "state": str(dependencies.state_path(project)),
        })


def configure_runtime(**dependencies: object) -> None:
    """Inject existing deterministic authorities without importing the façade."""
    globals().update(dependencies)


def page_count(project: Path) -> int:
    spec = read_object(project / "presentation_spec.json")
    plan = read_object(project / "deck_plan.json")
    counts: list[int] = []
    if spec is not None:
        length = spec.get("length")
        slides = length.get("slides") if isinstance(length, dict) else None
        if isinstance(slides, int) and slides > 0:
            counts.append(slides)
    if plan is not None:
        slides = plan.get("slides")
        if isinstance(slides, list) and slides:
            counts.append(len(slides))
    if not counts:
        raise RuntimeError("cannot determine locked page count from spec and deck plan")
    if len(set(counts)) != 1:
        raise RuntimeError(f"locked page count mismatch: {counts}")
    return counts[0]


def initialize_state(project: Path) -> dict[str, object]:
    count = page_count(project)
    pages = {
        f"P{index:02d}": {
            "page": f"P{index:02d}",
            "status": "pending",
            "candidate_id": None,
        }
        for index in range(1, count + 1)
    }
    return {
        "schema": SCHEMA,
        "project": str(project),
        "page_count": count,
        "max_candidate_slots": MAX_CANDIDATE_SLOTS,
        "created_at_ns": time.time_ns(),
        "updated_at_ns": time.time_ns(),
        "pages": pages,
        "candidates": {},
    }


def load_state(project: Path, *, create: bool) -> dict[str, object] | None:
    path = state_path(project)
    state = read_object(path)
    if state is None and create:
        state = initialize_state(project)
        write_json(path, state)
    if state is not None:
        if state.get("schema") != SCHEMA or state.get("project") != str(project):
            raise RuntimeError("workflow state does not belong to this project")
        if state.get("max_candidate_slots") != MAX_CANDIDATE_SLOTS:
            raise RuntimeError("workflow candidate slot contract changed")
        count = page_count(project)
        expected_pages = {f"P{index:02d}" for index in range(1, count + 1)}
        pages = state.get("pages")
        if state.get("page_count") is None and isinstance(pages, dict):
            state["page_count"] = count
            write_json(path, state)
        if (
            state.get("page_count") != count
            or not isinstance(pages, dict)
            or set(pages) != expected_pages
        ):
            raise RuntimeError(
                "workflow state is stale because the locked page count changed"
            )
    return state


def _persisted_dispatch_engine_entry(
    project: Path,
    candidate: dict[str, object],
) -> Path | None:
    dispatch_value = candidate.get("dispatch_path")
    if not isinstance(dispatch_value, str):
        return None
    dispatch_path = (project / dispatch_value).resolve()
    try:
        dispatch_path.relative_to(project)
    except ValueError:
        return None
    dispatch = read_object(dispatch_path)
    argv = dispatch.get("start_argv") if isinstance(dispatch, dict) else None
    if (
        not isinstance(argv, list)
        or len(argv) < 2
        or not isinstance(argv[1], str)
        or not argv[1]
    ):
        return None
    return Path(argv[1])


def _restore_candidate_with_missing_output(
    state: dict[str, object],
    candidate: dict[str, object],
    *,
    reason: str,
    now_ns: int,
) -> None:
    """Return an unlanded Authoring candidate to the same work queue."""
    pages = state["pages"]
    assert isinstance(pages, dict)
    current_status = str(candidate.get("status") or "")
    interrupted_from = str(candidate.get("in_flight_from") or "")
    repair_origin = current_status == "repair-ready" or interrupted_from == "repair-ready"
    candidate["status"] = "work-ready"
    candidate["resume_reason"] = reason
    candidate["resumed_at_ns"] = now_ns
    candidate.pop("validation_attempt", None)
    candidate.pop("in_flight_from", None)
    candidate.pop("started_at_ns", None)
    if repair_origin:
        candidate.pop("repair", None)
        candidate.pop("failure_fingerprint", None)
        candidate.pop("repairs_issued_for_fingerprint", None)
    page = str(candidate.get("page") or "")
    page_record = pages.get(page)
    if isinstance(page_record, dict):
        page_record["status"] = "candidate-work"


def reconcile(project: Path, state: dict[str, object]) -> None:
    pages = state["pages"]
    candidates = state["candidates"]
    assert isinstance(pages, dict) and isinstance(candidates, dict)
    authoring = project / "analysis" / "page-authoring"
    now_ns = time.time_ns()
    for candidate in candidates.values():
        if not isinstance(candidate, dict):
            continue
        if candidate.get("status") == "in-flight":
            output_value = candidate.get("output_path")
            prior_status = str(candidate.get("in_flight_from") or "")
            persisted_entry = _persisted_dispatch_engine_entry(project, candidate)
            output = project / output_value if isinstance(output_value, str) else None
            if (
                prior_status in {"work-ready", "repair-ready"}
                and output is not None
                and not output.is_file()
                and persisted_entry is not None
                and persisted_entry != ENGINE_ENTRY
                and not persisted_entry.is_file()
            ):
                _restore_candidate_with_missing_output(
                    state,
                    candidate,
                    reason=(
                        "persisted dispatch entry is unavailable before candidate "
                        "output landed"
                    ),
                    now_ns=now_ns,
                )
                continue
        if candidate.get("status") != "validating":
            continue
        attempt = candidate.get("validation_attempt")
        if not isinstance(attempt, dict) or attempt.get("status") != "running":
            continue
        deadline_ns = attempt.get("deadline_ns")
        if isinstance(deadline_ns, int) and deadline_ns <= now_ns:
            candidate["status"] = str(attempt.get("prior_status") or "work-ready")
            attempt["status"] = "expired"
            attempt["expired_at_ns"] = now_ns
    for page, record in pages.items():
        if not isinstance(record, dict):
            continue
        receipt = authoring / f"{page}.receipt.json"
        lease = authoring / f"{page}.lease.json"
        if receipt.is_file():
            record["status"] = "completed"
            continue
        if not lease.is_file():
            continue
        payload = read_object(lease)
        if payload is None or payload.get("page") != page:
            raise RuntimeError(f"workflow lease is invalid for {page}")
        lease_status = payload.get("status")
        events = AUTHORING.EXECUTION_JOURNAL.page_events(project, page)
        stages = [event.get("stage") for event in events]
        if lease_status == "active":
            if stages != ["context", "scaffold"]:
                raise RuntimeError(
                    f"workflow state contradicts active lease for {page}: {stages}"
                )
            record["status"] = "authoring"
        elif lease_status == "frozen":
            expected_prefix = ["context", "scaffold", "author"]
            if stages[:3] != expected_prefix or len(stages) not in {3, 4, 5}:
                raise RuntimeError(
                    f"workflow state contradicts frozen lease for {page}: {stages}"
                )
            if len(stages) == 3:
                record["status"] = "render-pending"
            elif stages[-1] == "render":
                record["status"] = "review-ready"
            elif stages[-1] == "review":
                record["status"] = "completion-pending"
            else:
                raise RuntimeError(
                    f"workflow state contradicts frozen lease for {page}: {stages}"
                )
        elif lease_status == "completed":
            raise RuntimeError(
                f"workflow lease is completed but receipt is missing for {page}"
            )
        else:
            raise RuntimeError(
                f"workflow lease has unsupported status for {page}: {lease_status!r}"
            )
    state["updated_at_ns"] = time.time_ns()


def page_context_path(project: Path, page: str) -> Path:
    return project / "analysis" / "page-context" / f"{page}.usage.json"


def authoritative_scaffold_path(project: Path, page: str) -> Path:
    return project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"


def candidate_scaffold_path(project: Path, page: str) -> Path:
    return project / "analysis" / "layout-geometry" / f"{page}.candidate-scaffold.json"


def page_inputs(project: Path, page: str) -> tuple[Path, Path]:
    """Return inputs used by a parallel page candidate, never a formal lease."""
    return (
        page_context_path(project, page),
        (
            authoritative_scaffold_path(project, page)
            if page == "P01"
            else candidate_scaffold_path(project, page)
        ),
    )


def missing_input_pages(project: Path, state: dict[str, object]) -> list[str]:
    pages = state["pages"]
    assert isinstance(pages, dict)
    pending = [
        page
        for page, record in sorted(pages.items())
        if isinstance(record, dict) and record.get("status") == "pending"
    ]
    desired = pending[: MAX_CANDIDATE_SLOTS + 1]
    return [page for page in desired if not all(path.is_file() for path in page_inputs(project, page))]


def command_timeout_receipt_dir(argv: list[str]) -> Path | None:
    for value in argv:
        if value.startswith("-"):
            continue
        candidate = Path(value).expanduser().resolve()
        if candidate.is_dir() and (candidate / "analysis").is_dir():
            return candidate / "analysis" / "process-timeouts"
    return None


def run_checked(argv: list[str], *, label: str) -> None:
    result = PROCESS.run(
        argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        category="validator",
        label=label,
        receipt_dir=command_timeout_receipt_dir(argv),
    )
    if result.returncode != 0:
        detail = " ".join(result.stdout.strip().split())[-2000:]
        raise RuntimeError(f"{label} failed: {detail}")


def prepare_candidate_inputs(project: Path, pages: list[str]) -> list[dict[str, object]]:
    """Prepare P01 formal inputs and P02+ provisional candidate inputs internally."""
    prepared: list[dict[str, object]] = []
    for page in pages:
        inputs = page_inputs(project, page)
        if all(path.is_file() for path in inputs):
            continue
        argv = [
            sys.executable,
            str(PAGE_SCAFFOLD_SCRIPT),
            str(project),
            page,
            "--bundle",
            "--record-usage",
        ]
        kind = "authoritative" if page == "P01" else "candidate-provisional"
        if page != "P01":
            argv.append("--candidate-provisional")
        compat_run_checked(argv, label=f"prepare {kind} inputs for {page}")
        if not all(path.is_file() for path in inputs):
            raise RuntimeError(f"prepare inputs for {page} did not produce {inputs}")
        prepared.append(
            {
                "page": page,
                "kind": kind,
                "page_context": str(inputs[0]),
                "page_scaffold": str(inputs[1]),
            }
        )
    return prepared


def prepare_authoritative_inputs(project: Path, page: str) -> dict[str, object]:
    """Refresh the formal scaffold against the latest prior-page actual geometry."""
    number = int(page[1:])
    if number > 1:
        previous_page = f"P{number - 1:02d}"
        report = project / "analysis" / "layout-diversity" / f"{previous_page}.report.json"
        compat_run_checked(
            [
                sys.executable,
                str(LAYOUT_DIVERSITY_SCRIPT),
                str(project),
                "--current-page",
                previous_page,
                "--output",
                str(report),
                "--json",
            ],
            label=f"refresh actual composition through {previous_page}",
        )
    compat_run_checked(
        [
            sys.executable,
            str(PAGE_SCAFFOLD_SCRIPT),
            str(project),
            page,
            "--bundle",
            "--record-usage",
        ],
        label=f"prepare authoritative inputs for {page}",
    )
    context = page_context_path(project, page)
    scaffold = authoritative_scaffold_path(project, page)
    if not context.is_file() or not scaffold.is_file():
        raise RuntimeError(f"authoritative inputs for {page} were not produced")
    return {
        "page": page,
        "kind": "authoritative",
        "page_context": str(context),
        "page_scaffold": str(scaffold),
    }


def candidate_id() -> str:
    return "cand_" + secrets.token_hex(8)


def dispatch_payload(project: Path, page: str, identifier: str) -> dict[str, object]:
    output = project / "analysis" / "page-candidates" / page / identifier / f"{page}.svg"
    context, scaffold = page_inputs(project, page)
    completion_argv = [
        sys.executable,
        str(ENGINE_ENTRY),
        "workflow",
        str(project),
        "candidate-ready",
        identifier,
    ]
    start_argv = [
        sys.executable,
        str(ENGINE_ENTRY),
        "workflow",
        str(project),
        "candidate-work-started",
        identifier,
    ]
    resume_argv = [
        sys.executable,
        str(ENGINE_ENTRY),
        "workflow",
        str(project),
        "candidate-work-resume",
        identifier,
    ]
    required_files = [
        str(project / "deck_plan.json"),
        str(project / "design_spec.md"),
        str(project / "spec_lock.md"),
        str(context),
        str(scaffold),
    ]
    work_instruction = (
        f"Author only the {page} SVG candidate for this Catalyst PPT project. "
        "This is an independent bounded PPT authoring item. "
        "Read exactly these five absolute paths, in order:\n"
        + "\n".join(f"{index}. {path}" for index, path in enumerate(required_files, 1))
        + "\nThe page_context and page_scaffold contain the complete page-specific "
        "mechanical contract; preserve the model-authored facts, hierarchy, style, "
        f"and composition decisions, then write exactly {output}. Do not read "
        "SKILL.md, generation-main-chain.md, other Skill references, parent-task "
        "history, validators, or parser source. Do not create or inspect Goals, "
        "plan unrelated work, or build output infrastructure. "
        "Make the final SVG write and the completion handoff one uninterrupted final "
        "step: immediately after the write succeeds, execute this completion argv "
        "exactly as a JSON argv array, with no extra analysis, waiting, or unrelated "
        f"tool call between them: {json.dumps(completion_argv, ensure_ascii=False)}. If it returns "
        "repair-required, edit only the listed targets in the same SVG and execute "
        "repair.retry_argv exactly once; do not create another candidate or redraw "
        "unrelated elements. If the same Hard failure fingerprint remains, the "
        "controller returns a typed terminal blocker; stop for main-Agent or user "
        "decision instead of retrying or silently downgrading Hard."
    )
    return {
        "schema": DISPATCH_SCHEMA,
        "candidate_id": identifier,
        "page": page,
        "work_mode": "delegated",
        "project": str(project),
        "output_path": str(output),
        "inputs": {
            "deck_plan": str(project / "deck_plan.json"),
            "design_spec": str(project / "design_spec.md"),
            "spec_lock": str(project / "spec_lock.md"),
            "page_context": str(context),
            "page_scaffold": str(scaffold),
        },
        "instruction": work_instruction,
        "start_argv": start_argv,
        "resume_argv": resume_argv,
        "work_policy": {
            "required_files": required_files,
            "forbidden_actions": [
                "create_goal",
                "get_goal",
                "update_goal",
                "skill_tree_scan",
                "validator_source_inspection",
                "output_infrastructure_creation",
            ],
            "stop_conditions": [
                "the assigned SVG exists at output_path",
                "completion.argv returns ready",
            ],
        },
        "completion": {
            "author_write_only": [str(output)],
            "workflow_outputs": [
                str(output.with_name(f"{page}.candidate-check.json"))
            ],
            "authoritative_check": (
                f"workflow {project} candidate-ready {identifier}"
            ),
            "argv": completion_argv,
            "must_not_write": [
                str(project / "svg_output"),
                str(project / "analysis" / "page-authoring"),
            ],
        },
    }


def _rebind_dispatch_runtime(
    project: Path,
    page: str,
    identifier: str,
    payload: dict[str, object],
) -> dict[str, object]:
    """Bind persisted logical work to the currently materialized Skill runtime."""
    current = dispatch_payload(project, page, identifier)
    rebound = dict(payload)
    rebound["instruction"] = current["instruction"]
    rebound["start_argv"] = current["start_argv"]
    rebound["resume_argv"] = current["resume_argv"]
    completion = dict(payload.get("completion") or {})
    current_completion = current.get("completion")
    if isinstance(current_completion, dict):
        completion["argv"] = current_completion["argv"]
    rebound["completion"] = completion
    return rebound


def allocate_candidates(project: Path, state: dict[str, object]) -> list[dict[str, object]]:
    pages = state["pages"]
    candidates = state["candidates"]
    assert isinstance(pages, dict) and isinstance(candidates, dict)
    active = sum(
        1
        for item in candidates.values()
        if isinstance(item, dict) and item.get("status") in {"work-ready", "repair-ready", "in-flight", "validating"}
    )
    available = MAX_CANDIDATE_SLOTS - active
    if available <= 0:
        return []
    allocated: list[dict[str, object]] = []
    for page, record in sorted(pages.items()):
        if available <= 0:
            break
        if (
            page == "P01"
            or not isinstance(record, dict)
            or record.get("status") != "pending"
            or not AUTHORING.requires_page_candidate(project, page)
        ):
            continue
        if not all(path.is_file() for path in page_inputs(project, page)):
            continue
        identifier = candidate_id()
        payload = dispatch_payload(project, page, identifier)
        output = Path(str(payload["output_path"]))
        output.parent.mkdir(parents=True, exist_ok=False)
        dispatch_path = output.with_name(f"{page}.dispatch.json")
        write_json(dispatch_path, payload)
        candidate = {
            "candidate_id": identifier,
            "page": page,
            "status": "work-ready",
            "attempts": 0,
            "output_path": output.relative_to(project).as_posix(),
            "dispatch_path": dispatch_path.relative_to(project).as_posix(),
            "dispatch_sha256": sha256(dispatch_path),
            "created_at_ns": time.time_ns(),
        }
        candidates[identifier] = candidate
        record["status"] = "candidate-work"
        record["candidate_id"] = identifier
        start_candidate_timing(project, identifier, page)
        allocated.append({**candidate, "dispatch": payload})
        available -= 1
    state["updated_at_ns"] = time.time_ns()
    return allocated


def candidate_work_ready(
    project: Path,
    state: dict[str, object],
) -> list[dict[str, object]]:
    candidates = state["candidates"]
    assert isinstance(candidates, dict)
    ready: list[dict[str, object]] = []
    for _identifier, item in sorted(candidates.items()):
        if not isinstance(item, dict) or item.get("status") not in {
            "work-ready",
            "repair-ready",
        }:
            continue
        dispatch_value = item.get("dispatch_path")
        if not isinstance(dispatch_value, str):
            raise RuntimeError("candidate dispatch path is missing")
        dispatch_path = (project / dispatch_value).resolve()
        try:
            dispatch_path.relative_to(project)
        except ValueError as exc:
            raise RuntimeError("candidate dispatch path escapes the project") from exc
        if not dispatch_path.is_file():
            raise RuntimeError("candidate dispatch payload is missing or stale")
        current_dispatch_sha256 = sha256(dispatch_path)
        recorded_dispatch_sha256 = item.get("dispatch_sha256")
        if (
            isinstance(recorded_dispatch_sha256, str)
            and recorded_dispatch_sha256 != current_dispatch_sha256
        ):
            raise RuntimeError("candidate dispatch payload is missing or stale")
        payload = read_object(dispatch_path)
        if (
            payload is None
            or payload.get("schema") != DISPATCH_SCHEMA
            or payload.get("candidate_id") != item.get("candidate_id")
            or payload.get("page") != item.get("page")
            or payload.get("output_path")
            != str(project / str(item.get("output_path")))
        ):
            raise RuntimeError("candidate dispatch payload does not match workflow state")
        if recorded_dispatch_sha256 is None:
            item["dispatch_sha256"] = current_dispatch_sha256
        start_candidate_timing(
            project,
            str(item.get("candidate_id")),
            str(item.get("page")),
        )
        identifier = str(item.get("candidate_id"))
        page = str(item.get("page"))
        work_item = _rebind_dispatch_runtime(
            project,
            page,
            identifier,
            payload,
        )
        if item.get("status") == "repair-ready":
            repair = item.get("repair")
            if not isinstance(repair, dict):
                raise RuntimeError("repair-ready candidate has no typed repair work")
            runtime_repair = dict(repair)
            completion = work_item.get("completion")
            if isinstance(completion, dict) and isinstance(completion.get("argv"), list):
                runtime_repair["retry_argv"] = list(completion["argv"])
            work_item.update(
                {
                    "candidate_id": item.get("candidate_id"),
                    "repair": runtime_repair,
                    "instruction": (
                        "Repair only the typed Hard targets in the existing candidate SVG, "
                        "then execute repair.retry_argv exactly once. This remains a "
                        "work_mode=delegated item; the current Agent may take it over only "
                        "after host-native spawn_agent explicitly reports unsupported or "
                        "permission-denied."
                    ),
                }
            )
        ready.append({**item, "work_item": work_item})
    return ready


def mark_candidate_work_started(
    project: Path,
    identifier: str,
) -> dict[str, object]:
    """Acknowledge that native execution accepted one candidate work item."""
    project = project.resolve()
    state = load_state(project, create=False)
    if state is None:
        raise RuntimeError("workflow state is missing")
    candidate = candidate_record(state, identifier)
    current_status = str(candidate.get("status") or "")
    if current_status == "in-flight":
        return {
            "schema": SCHEMA,
            "status": "in-flight",
            "candidate_id": identifier,
            "page": candidate.get("page"),
            "idempotent": True,
        }
    if current_status not in {"work-ready", "repair-ready"}:
        if current_status in {"validating", "ready", "integrated", "completed"}:
            return {
                "schema": SCHEMA,
                "status": current_status,
                "candidate_id": identifier,
                "page": candidate.get("page"),
                "idempotent": True,
            }
        raise RuntimeError(
            f"candidate work cannot start from {candidate.get('status')}"
        )
    started_at_ns = time.time_ns()
    candidate["in_flight_from"] = current_status
    candidate["status"] = "in-flight"
    candidate["started_at_ns"] = started_at_ns
    candidate.pop("resume_reason", None)
    state["updated_at_ns"] = started_at_ns
    write_json(state_path(project), state)
    return {
        "schema": SCHEMA,
        "status": "in-flight",
        "candidate_id": identifier,
        "page": candidate.get("page"),
    }


def resume_candidate_work(
    project: Path,
    identifier: str,
    reason: str,
) -> dict[str, object]:
    """Make one explicitly failed or cancelled native work item dispatchable again."""
    project = project.resolve()
    reason = " ".join(reason.split())
    if not reason:
        raise ValueError("candidate work resume requires a concrete reason")
    state = load_state(project, create=False)
    if state is None:
        raise RuntimeError("workflow state is missing")
    candidate = candidate_record(state, identifier)
    if candidate.get("status") != "in-flight":
        raise RuntimeError(
            f"candidate work cannot resume from {candidate.get('status')}"
        )
    prior_status = str(candidate.get("in_flight_from") or "work-ready")
    if prior_status not in {"work-ready", "repair-ready"}:
        raise RuntimeError(f"candidate work has invalid prior status: {prior_status}")
    resumed_at_ns = time.time_ns()
    candidate["status"] = prior_status
    candidate["resume_reason"] = reason
    candidate["resumed_at_ns"] = resumed_at_ns
    candidate.pop("in_flight_from", None)
    candidate.pop("started_at_ns", None)
    state["updated_at_ns"] = resumed_at_ns
    write_json(state_path(project), state)
    return {
        "schema": SCHEMA,
        "status": prior_status,
        "candidate_id": identifier,
        "page": candidate.get("page"),
        "reason": reason,
    }


def first_content_density_action(project: Path) -> dict[str, object] | None:
    """Return the density action after the first ordinary content page completes."""
    number = AUTHORING.first_content_page_number(project)
    page = f"P{number:02d}"
    receipt = project / "analysis" / "page-authoring" / f"{page}.receipt.json"
    if not receipt.is_file():
        return None
    svg = project / "svg_output" / f"{page}.svg"
    report_path = project / "analysis" / "content_density_first_content_report.json"
    report = read_object(report_path)
    report_current = (
        isinstance(report, dict)
        and report.get("schema") == "catalyst.content-density-report.v1"
        and report.get("page") == page
        and report.get("status")
        in {"passed", "not-applicable", "failed", "warning-passed"}
        and (
            report.get("status") == "not-applicable"
            or (svg.is_file() and report.get("svg_sha256") == sha256(svg))
        )
    )
    if not report_current:
        return {
            "kind": "run-first-content-density",
            "page": page,
            "argv": [
                sys.executable,
                str(ENGINE_ENTRY),
                "content-density-check",
                str(project),
                "--page",
                page,
            ],
            "output_path": str(report_path),
        }
    if report.get("status") == "failed":
        lease = read_object(
            project / "analysis" / "page-authoring" / f"{page}.lease.json"
        )
        revision = lease.get("revision") if isinstance(lease, dict) else None
        if (
            isinstance(revision, int)
            and revision >= 2
            and lease.get("schema") == AUTHORING.LEASE_SCHEMA
            and lease.get("page") == page
            and lease.get("status") == "frozen"
        ):
            return {
                "kind": "complete-first-content-density-warning",
                "page": page,
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "complete-first-content-density-warning",
                ],
                "read_paths": [str(report_path)],
                "input_paths": [],
                "output_paths": [
                    str(report_path),
                    str(
                        project
                        / "analysis"
                        / "page-authoring"
                        / f"{page}.repair-cap.json"
                    ),
                ],
                "instruction": (
                    "The page has consumed its one visible repair. Record the remaining "
                    "density concern as a delivery warning and continue; do not reopen it."
                ),
            }
        later_receipts = sorted(
            path
            for path in (project / "analysis" / "page-authoring").glob("P*.receipt.json")
            if path.name > f"{page}.receipt.json"
        )
        reopen_argv = [
            sys.executable,
            str(ENGINE_ENTRY),
            "author-page",
            str(project),
            page,
            "reopen",
        ]
        if later_receipts:
            reopen_argv.append("--cascade")
        reopen_argv.extend(
            [
                "--repair-reason",
                "first-content density Hard gate failed on the current authored SVG",
            ]
        )
        render = project / "analysis" / "renders" / f"{page}.png"
        return {
            "kind": "repair-first-content-density",
            "page": page,
            "argv": [],
            "read_paths": [
                str(path) for path in (report_path, render) if path.is_file()
            ],
            "input_paths": [str(svg)],
            "output_paths": [str(svg)],
            "decision_argv": {"reopen": reopen_argv},
            "instruction": (
                "Read the current density report and render. Execute decision_argv.reopen "
                "before editing, repair only the reported Hard density defect on input_paths, "
                "then submit/review the same page through the returned workflow actions."
            ),
        }
    return None


def complete_first_content_density_warning(project: Path) -> dict[str, object]:
    """Consume the page-level repair budget without hiding the remaining concern."""
    project = project.resolve()
    number = AUTHORING.first_content_page_number(project)
    page = f"P{number:02d}"
    report_path = project / "analysis" / "content_density_first_content_report.json"
    report = read_object(report_path)
    if report is None or report.get("schema") != "catalyst.content-density-report.v1":
        raise RuntimeError("first-content density report is missing or invalid")
    if report.get("status") == "warning-passed":
        return {
            "schema": SCHEMA,
            "status": "completed-with-warnings",
            "page": page,
            "existing": True,
            "report": str(report_path),
        }
    if report.get("status") != "failed" or report.get("page") != page:
        raise RuntimeError("first-content density warning requires the current failed report")
    svg = project / "svg_output" / f"{page}.svg"
    if not svg.is_file() or report.get("svg_sha256") != sha256(svg):
        raise RuntimeError("first-content density warning cannot bind a stale SVG")
    receipt = project / "analysis" / "page-authoring" / f"{page}.receipt.json"
    if not receipt.is_file():
        raise RuntimeError("first-content density warning requires a completed page receipt")
    lease_path = project / "analysis" / "page-authoring" / f"{page}.lease.json"
    lease = read_object(lease_path)
    revision = lease.get("revision") if isinstance(lease, dict) else None
    if (
        lease is None
        or lease.get("schema") != AUTHORING.LEASE_SCHEMA
        or lease.get("page") != page
        or lease.get("status") != "frozen"
        or not isinstance(revision, int)
        or revision < 2
    ):
        raise RuntimeError(
            "first-content density warning is only legal after one visible page repair"
        )
    failures = report.get("failures")
    normalized_failures = (
        [str(item) for item in failures]
        if isinstance(failures, list)
        else ["first-content density Hard gate remains failed"]
    )
    failure_fingerprint = hashlib.sha256(
        json.dumps(
            {
                "page": page,
                "gate_family": "first-content-density",
                "failures": normalized_failures,
            },
            ensure_ascii=False,
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    cap_path = project / "analysis" / "page-authoring" / f"{page}.repair-cap.json"
    cap = {
        "schema": "catalyst.page-authoring-repair-cap.v1",
        "page": page,
        "revision": revision,
        "status": "delivered-with-warning",
        "gate_family": "first-content-density",
        "svg_sha256": sha256(svg),
        "requested_reason": "; ".join(normalized_failures),
        "failure_fingerprint": failure_fingerprint,
        "basis": (
            "one visible page repair has already been consumed; the remaining "
            "density concern is disclosed for manual adjustment instead of looping"
        ),
        "manual_adjustment_recommended": True,
        "decided_at_ns": time.time_ns(),
    }
    write_json(cap_path, cap)
    report["original_status"] = "failed"
    report["status"] = "warning-passed"
    report["repair_cap_report"] = str(cap_path.relative_to(project))
    report["manual_adjustment_recommended"] = True
    report["delivery_warning"] = {
        "page": page,
        "gate_family": "first-content-density",
        "failure_fingerprint": failure_fingerprint,
        "reason": cap["requested_reason"],
        "manual_adjustment_recommended": True,
    }
    write_json(report_path, report)
    return {
        "schema": SCHEMA,
        "status": "completed-with-warnings",
        "page": page,
        "report": str(report_path),
        "repair_cap_report": str(cap_path),
        "delivery_warning": report["delivery_warning"],
    }


def _contains_sha256(value: object, expected: str) -> bool:
    if isinstance(value, dict):
        return any(
            candidate == expected
            if key == "sha256" or key.endswith("_sha256")
            else _contains_sha256(candidate, expected)
            for key, candidate in value.items()
        )
    if isinstance(value, list):
        return any(_contains_sha256(item, expected) for item in value)
    return False


def _mechanical_report_failed(payload: dict[str, object]) -> bool:
    """Normalize the existing validator report families without changing them."""
    if payload.get("status") == "failed":
        return True
    if payload.get("schema") not in SVG_QUALITY_REPORT_SCHEMAS:
        return False
    summary = payload.get("summary")
    errors = summary.get("errors") if isinstance(summary, dict) else None
    categories = payload.get("categories")
    blocking = categories.get("blocking") if isinstance(categories, dict) else None
    blocking_count = blocking.get("count") if isinstance(blocking, dict) else None
    return (
        isinstance(errors, int)
        and not isinstance(errors, bool)
        and errors > 0
    ) or (
        isinstance(blocking_count, int)
        and not isinstance(blocking_count, bool)
        and blocking_count > 0
    )


def _precomplete_repair_targets(
    payload: dict[str, object],
    family: str,
) -> list[dict[str, object]]:
    """Return stable Hard-failure targets without source hashes or timestamps."""
    raw_targets: list[object] = []
    failures = payload.get("failures")
    if isinstance(failures, list):
        raw_targets.extend(failures)
    categories = payload.get("categories")
    blocking = categories.get("blocking") if isinstance(categories, dict) else None
    blocking_issues = blocking.get("issues") if isinstance(blocking, dict) else None
    if isinstance(blocking_issues, list):
        raw_targets.extend(blocking_issues)
    if not raw_targets:
        files = payload.get("files")
        for record in files if isinstance(files, list) else []:
            if not isinstance(record, dict):
                continue
            errors = record.get("errors")
            for message in errors if isinstance(errors, list) else []:
                raw_targets.append(
                    {
                        "file": record.get("file"),
                        "message": message,
                    }
                )

    targets: list[dict[str, object]] = []
    for failure in raw_targets:
        if isinstance(failure, dict):
            target = {
                key: failure[key]
                for key in sorted(REPAIR_FAILURE_KEYS)
                if key in failure
            }
            if not target:
                target["message"] = json.dumps(
                    failure,
                    ensure_ascii=False,
                    sort_keys=True,
                )
        else:
            target = {"message": " ".join(str(failure).split())}
        target["gate"] = family
        targets.append(target)

    if not targets:
        summary = payload.get("summary")
        targets.append(
            {
                "gate": family,
                "message": "failed precomplete report without structured issues",
                "summary": summary if isinstance(summary, dict) else None,
            }
        )
    canonical = {
        json.dumps(item, ensure_ascii=False, sort_keys=True): item for item in targets
    }
    return [canonical[key] for key in sorted(canonical)]


def _precomplete_failure_fingerprint(
    page: str,
    family: str,
    payload: dict[str, object],
) -> tuple[str, list[dict[str, object]]]:
    targets = _precomplete_repair_targets(payload, family)

    def stable_identity(target: dict[str, object]) -> dict[str, object]:
        semantic_keys = (
            "code",
            "id",
            "kind",
            "container",
            "element",
            "text",
            "token",
        )
        identity = {
            key: target[key]
            for key in (
                "gate",
                "file",
                "scope",
                *semantic_keys,
            )
            if key in target
        }
        has_semantic_discriminator = any(key in target for key in semantic_keys)
        for side in ("left", "right"):
            value = target.get(side)
            if isinstance(value, dict):
                side_identity = {
                    key: value[key]
                    for key in ("element", "text", "locator")
                    if key in value
                }
                if side_identity:
                    identity[side] = side_identity
                    has_semantic_discriminator = True
        anchors = target.get("anchors")
        if isinstance(anchors, list):
            anchor_identities = [
                {
                    key: anchor[key]
                    for key in ("element", "anchor")
                    if key in anchor
                }
                for anchor in anchors
                if isinstance(anchor, dict)
            ]
            anchor_identities = [item for item in anchor_identities if item]
            if anchor_identities:
                identity["anchors"] = anchor_identities
                has_semantic_discriminator = True
        if not has_semantic_discriminator:
            message = target.get("message")
            identity["message"] = (
                " ".join(message.split()) if isinstance(message, str) else message
            )
        return identity

    identities = [stable_identity(target) for target in targets]
    fingerprint = hashlib.sha256(
        json.dumps(
            {"page": page, "family": family, "targets": identities},
            ensure_ascii=False,
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    return fingerprint, targets


def _precomplete_budget_attempts(
    budget: dict[str, object] | None,
) -> list[dict[str, object]]:
    """Read repair attempts; legacy entries remain diagnostic and never block."""
    attempts = budget.get("attempts") if isinstance(budget, dict) else None
    if not isinstance(attempts, list):
        return []
    return [item for item in attempts if isinstance(item, dict)]


def _precomplete_budget_payload(
    page: str,
    family: str,
    attempts: list[dict[str, object]],
    previous: dict[str, object] | None = None,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "schema": PRECOMPLETE_REPAIR_BUDGET_SCHEMA,
        "page": page,
        "family": family,
        "repairs_issued": len(
            [item for item in attempts if item.get("status") != "legacy-unverified"]
        ),
        "repairs_applied": len(
            [
                item
                for item in attempts
                if item.get("status")
                in {"applied", "validated", "retry-authorized"}
            ]
        ),
        "repairs_validated": len(
            [
                item
                for item in attempts
                if item.get("status") in {"validated", "retry-authorized"}
            ]
        ),
        "attempts": attempts,
    }
    previous_schema = previous.get("schema") if isinstance(previous, dict) else None
    if (
        isinstance(previous_schema, str)
        and previous_schema != PRECOMPLETE_REPAIR_BUDGET_SCHEMA
    ):
        payload["migrated_from_schema"] = previous_schema
    elif isinstance(previous, dict) and isinstance(
        previous.get("migrated_from_schema"),
        str,
    ):
        payload["migrated_from_schema"] = previous["migrated_from_schema"]
    return payload


def _migrate_precomplete_attempts(
    budget: dict[str, object] | None,
) -> list[dict[str, object]]:
    attempts: list[dict[str, object]] = []
    for raw in _precomplete_budget_attempts(budget):
        item = dict(raw)
        if not isinstance(item.get("status"), str):
            item["status"] = "legacy-unverified"
        attempts.append(item)
    return attempts


def _mark_precomplete_repairs_applied(
    project: Path,
    page: str,
    svg: Path,
) -> None:
    """Record a repair as applied only after the authorized SVG bytes changed."""
    if not svg.is_file():
        return
    current_svg_sha256 = sha256(svg)
    root = project / "analysis" / "page-authoring"
    for family in ("financial-text", "quality", "geometry"):
        budget_path = root / f"{page}.precomplete-{family}-budget.json"
        budget = read_object(budget_path)
        if budget is None:
            continue
        attempts = _migrate_precomplete_attempts(budget)
        changed = budget.get("schema") != PRECOMPLETE_REPAIR_BUDGET_SCHEMA
        for item in attempts:
            if (
                item.get("status") == "issued"
                and isinstance(item.get("source_svg_sha256"), str)
                and item.get("source_svg_sha256") != current_svg_sha256
            ):
                item["status"] = "applied"
                item["applied_svg_sha256"] = current_svg_sha256
                item["applied_at_ns"] = time.time_ns()
                changed = True
        if changed:
            write_json(
                budget_path,
                _precomplete_budget_payload(page, family, attempts, budget),
            )


def _validate_applied_precomplete_repairs(
    page: str,
    family: str,
    report: Path,
    report_payload: dict[str, object],
    failure_fingerprint: str,
    budget_path: Path,
    budget: dict[str, object] | None,
    current_svg_sha256: str,
) -> tuple[dict[str, object], list[dict[str, object]]]:
    """Consume repair budget only after changed bytes received a fresh gate result."""
    attempts = _migrate_precomplete_attempts(budget)
    changed = (
        budget is None
        or budget.get("schema") != PRECOMPLETE_REPAIR_BUDGET_SCHEMA
    )
    if _contains_sha256(report_payload, current_svg_sha256):
        for item in attempts:
            if (
                item.get("status") == "applied"
                and item.get("applied_svg_sha256") == current_svg_sha256
            ):
                item["status"] = "validated"
                item["validation_failure_fingerprint"] = failure_fingerprint
                item["validation_report"] = str(report)
                item["validation_report_sha256"] = sha256(report)
                item["validated_at_ns"] = time.time_ns()
                changed = True
    payload = _precomplete_budget_payload(page, family, attempts, budget)
    if changed:
        write_json(budget_path, payload)
    return payload, attempts


def _target_match_values(targets: list[dict[str, object]]) -> set[str]:
    values: set[str] = set()

    def collect(value: object, key: str | None = None) -> None:
        if isinstance(value, dict):
            for nested_key, nested_value in value.items():
                collect(nested_value, nested_key)
        elif isinstance(value, list):
            for nested_value in value:
                collect(nested_value, key)
        elif key in {"container", "element", "token"} and isinstance(value, str):
            values.add(value)

    collect(targets)
    return values


def _precomplete_related_warnings(
    payload: dict[str, object],
    targets: list[dict[str, object]],
) -> list[dict[str, object]]:
    warnings = payload.get("warnings")
    rows = [item for item in warnings if isinstance(item, dict)] if isinstance(warnings, list) else []
    match_values = _target_match_values(targets)
    if not match_values:
        return []
    related: list[dict[str, object]] = []
    for warning in rows:
        warning_values = _target_match_values([warning])
        if match_values.intersection(warning_values):
            related.append(warning)
    return related


def _write_precomplete_repair_view(
    project: Path,
    page: str,
    family: str,
    report: Path,
    payload: dict[str, object],
    targets: list[dict[str, object]],
    current_svg_sha256: str,
) -> Path:
    """Write a model-facing view containing Hard targets and only related context."""
    view_path = (
        project
        / "analysis"
        / "page-authoring"
        / f"{page}.precomplete-{family}-repair.json"
    )
    write_json(
        view_path,
        {
            "schema": PRECOMPLETE_REPAIR_VIEW_SCHEMA,
            "page": page,
            "family": family,
            "status": "repair-required",
            "source_svg_sha256": current_svg_sha256,
            "source_report": str(report.relative_to(project)),
            "source_report_sha256": sha256(report),
            "hard_failures": targets,
            "related_warnings": _precomplete_related_warnings(payload, targets),
        },
    )
    return view_path


def _preserved_authoring_paths(project: Path) -> list[str]:
    paths: list[Path] = []
    for pattern in (
        "svg_output/P*.svg",
        "analysis/renders/P*.png",
        "analysis/page-authoring/P*.receipt.json",
    ):
        paths.extend(sorted(project.glob(pattern)))
    return [str(path) for path in dict.fromkeys(paths) if path.is_file()]


def current_failed_authoring_reports(
    project: Path,
    page: str,
    svg: Path,
) -> list[Path]:
    """Return only failed mechanical reports bound to the current SVG bytes."""
    if not svg.is_file():
        return []
    expected = sha256(svg)
    root = project / "analysis" / "page-authoring"
    reports: list[Path] = []
    for suffix in (
        "precomplete-financial-text.json",
        "precomplete-quality.json",
        "precomplete-geometry.json",
        "precomplete-density.json",
    ):
        path = root / f"{page}.{suffix}"
        payload = read_object(path)
        if (
            payload is not None
            and _mechanical_report_failed(payload)
            and _contains_sha256(payload, expected)
        ):
            reports.append(path)
    return reports


def active_authoring_action(project: Path, page: str) -> dict[str, object]:
    """Separate model-visible SVG work from the deterministic submit chain."""
    lease_path = project / "analysis" / "page-authoring" / f"{page}.lease.json"
    lease = read_object(lease_path)
    if (
        lease is None
        or lease.get("schema") != AUTHORING.LEASE_SCHEMA
        or lease.get("page") != page
        or lease.get("status") != "active"
    ):
        raise RuntimeError(f"active authoring lease is invalid for {page}")
    svg = project / "svg_output" / f"{page}.svg"
    _mark_precomplete_repairs_applied(project, page, svg)
    submit_argv = [
        sys.executable,
        str(ENGINE_ENTRY),
        "author-page",
        str(project),
        page,
        "submit",
    ]
    repair_source = lease.get("repair_source")
    candidate_sources = lease.get("candidate_sources_at_begin")
    if repair_source is None and isinstance(candidate_sources, list) and candidate_sources:
        first = candidate_sources[0]
        candidate_path = first.get("path") if isinstance(first, dict) else None
        if not isinstance(candidate_path, str):
            raise RuntimeError(f"candidate authoring source is invalid for {page}")
        submit_argv.extend(["--candidate-source", str(project / candidate_path)])
    prototype_seed = lease.get("prototype_seed")
    prototype_seed_sha256 = lease.get("prototype_seed_sha256")
    if (
        svg.is_file()
        and isinstance(prototype_seed, str)
        and isinstance(prototype_seed_sha256, str)
        and sha256(svg) == prototype_seed_sha256
    ):
        return {
            "kind": "author-page-content",
            "page": page,
            "argv": [],
            "read_paths": [
                str(project / "deck_plan.json"),
                str(project / "design_spec.md"),
                str(project / "spec_lock.md"),
                str(project / "templates/design_spec.md"),
                str(project / "analysis/template_brand_profile.json"),
                str(project / "analysis/template_inheritance_plan.json"),
                str(page_context_path(project, page)),
                str(authoritative_scaffold_path(project, page)),
                str(project / prototype_seed),
            ],
            "input_paths": [str(svg)],
            "output_paths": [str(svg)],
            "completion_command": submit_argv,
            "instruction": (
                "Author the current page by editing the preseeded native prototype. "
                "Preserve its root Master/Layout identity and inherited structure, replace "
                "all example business content with the current page evidence, use only "
                "element-level SVG presentation attributes, then call workflow drive."
            ),
        }
    reports = current_failed_authoring_reports(project, page, svg)
    same_as_repair_source = (
        svg.is_file()
        and isinstance(lease.get("repair_source_sha256"), str)
        and sha256(svg) == lease.get("repair_source_sha256")
    )
    if reports or same_as_repair_source:
        read_paths: list[str] = []
        if same_as_repair_source and isinstance(repair_source, str):
            read_paths.append(str(project / repair_source))
        report_families = {
            "precomplete-financial-text.json": "financial-text",
            "precomplete-quality.json": "quality",
            "precomplete-geometry.json": "geometry",
            "precomplete-density.json": "density",
        }
        pending_repairs: list[
            tuple[
                Path,
                Path,
                str,
                Path,
                dict[str, object],
                str,
                list[dict[str, object]],
            ]
        ] = []
        repeated_failure: tuple[str, Path, Path, list[dict[str, object]]] | None = None
        current_svg_sha256 = sha256(svg)
        for report in reports:
            family = next(
                (
                    value
                    for suffix, value in report_families.items()
                    if report.name.endswith(suffix)
                ),
                "mechanical",
            )
            budget_path = (
                project
                / "analysis"
                / "page-authoring"
                / f"{page}.precomplete-{family}-budget.json"
            )
            budget = read_object(budget_path)
            payload = read_object(report)
            if payload is None:
                raise RuntimeError(f"precomplete report became unreadable: {report}")
            failure_fingerprint, targets = _precomplete_failure_fingerprint(
                page,
                family,
                payload,
            )
            budget, attempts = _validate_applied_precomplete_repairs(
                page,
                family,
                report,
                payload,
                failure_fingerprint,
                budget_path,
                budget,
                current_svg_sha256,
            )
            repair_view = _write_precomplete_repair_view(
                project,
                page,
                family,
                report,
                payload,
                targets,
                current_svg_sha256,
            )
            if any(
                item.get("status") == "validated"
                and item.get("failure_fingerprint") == failure_fingerprint
                and item.get("validation_failure_fingerprint") == failure_fingerprint
                for item in attempts
            ):
                repeated_failure = (family, budget_path, repair_view, targets)
                break
            pending_repairs.append(
                (
                    report,
                    repair_view,
                    family,
                    budget_path,
                    budget or {},
                    failure_fingerprint,
                    targets,
                )
            )
            read_paths.extend([str(repair_view), str(budget_path)])
        if repeated_failure is not None:
            family, budget_path, repair_view, targets = repeated_failure
            blocked_state = (
                project
                / "analysis"
                / "page-authoring"
                / f"{page}.precomplete-{family}-blocked.json"
            )
            write_json(
                blocked_state,
                {
                    "schema": "catalyst.page-precomplete-blocked.v1",
                    "status": "page-blocked",
                    "page": page,
                    "family": family,
                    "failure_fingerprint": _precomplete_failure_fingerprint(
                        page,
                        family,
                        read_object(report) or {},
                    )[0],
                    "source_svg": str(svg.relative_to(project)),
                    "source_svg_sha256": current_svg_sha256,
                    "repair_view": str(repair_view.relative_to(project)),
                    "hard_failures": targets,
                    "preserved_paths": [
                        str(Path(path).relative_to(project))
                        for path in _preserved_authoring_paths(project)
                    ],
                    "blocked_at_ns": time.time_ns(),
                },
            )
            return {
                "kind": f"page-precomplete-{family}-blocked",
                "page": page,
                "argv": [],
                "read_paths": [str(repair_view), str(budget_path), str(blocked_state)],
                "input_paths": [],
                "output_paths": [],
                "boundary": "model-input",
                "failure_type": f"precomplete-{family}-repeated-failure",
                "delivery_blocked": True,
                "recoverable": True,
                "formal_delivery": False,
                "preserved_paths": _preserved_authoring_paths(project),
                "recovery_command": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "workflow",
                    str(project),
                    "resume-page-repair",
                    page,
                ],
                "reason": (
                    f"The same precomplete {family} failure signature remained after "
                    "an applied and revalidated repair. Final export stays blocked, but "
                    "the page and all completed work remain recoverable."
                ),
                "instruction": (
                    f"Report the recoverable {family} page blocker and preserved work. "
                    "Do not export or deliver any PPTX while the Hard gate is unresolved. "
                    "A later turn may execute recovery_command to authorize one materially "
                    "different local strategy."
                ),
            }
        for (
            report,
            repair_view,
            family,
            budget_path,
            previous_budget,
            failure_fingerprint,
            targets,
        ) in pending_repairs:
            attempts = _migrate_precomplete_attempts(previous_budget)
            already_issued = any(
                item.get("status") == "issued"
                and item.get("failure_fingerprint") == failure_fingerprint
                and item.get("source_svg_sha256") == current_svg_sha256
                for item in attempts
            )
            if not already_issued:
                attempts.append(
                    {
                        "status": "issued",
                        "failure_fingerprint": failure_fingerprint,
                        "targets": targets,
                        "report": str(report.relative_to(project)),
                        "report_sha256": sha256(report),
                        "repair_view": str(repair_view.relative_to(project)),
                        "repair_view_sha256": sha256(repair_view),
                        "source_svg_sha256": current_svg_sha256,
                        "issued_at_ns": time.time_ns(),
                    }
                )
            write_json(
                budget_path,
                _precomplete_budget_payload(
                    page,
                    family,
                    attempts,
                    previous_budget,
                ),
            )
        return {
            "kind": "repair-authored-page",
            "page": page,
            "argv": [],
            "read_paths": list(dict.fromkeys(read_paths)),
            "input_paths": [str(svg)],
            "output_paths": [str(svg)],
            "completion_command": submit_argv,
            "instruction": (
                "Repair only the current SVG using every bound Hard report in one pass and the "
                "recorded visible repair reason. Treat overlapping runs in one text object, "
                "or adjacent overlap targets in one local layout container, as one repair "
                "cluster and reflow that cluster together; do not move one run by the minimum "
                "delta if that would create a new neighbor collision. Preserve all unrelated "
                "content, hierarchy, and composition; do not call workflow drive until all "
                "listed targets are addressed. The same "
                "precomplete failure signature is repairable once; a changed signature "
                "is evidence of progress and may receive another repair."
            ),
        }
    if not svg.is_file():
        return {
            "kind": "author-page-content",
            "page": page,
            "argv": [],
            "read_paths": [
                str(project / "deck_plan.json"),
                str(project / "design_spec.md"),
                str(project / "spec_lock.md"),
                str(page_context_path(project, page)),
                str(authoritative_scaffold_path(project, page)),
            ],
            "input_paths": [str(svg)],
            "output_paths": [str(svg)],
            "completion_command": submit_argv,
            "instruction": (
                "Author only the declared SVG from the model-authored page plan and "
                "mechanical scaffold, then call workflow drive."
            ),
        }
    return {
        "kind": "submit-authored-page",
        "page": page,
        "argv": submit_argv,
        "read_paths": [str(svg)],
        "input_paths": [],
        "output_paths": [
            str(project / "analysis" / "renders" / f"{page}.png"),
        ],
    }


def sequential_main_action(project: Path, state: dict[str, object]) -> dict[str, object] | None:
    pages = state["pages"]
    candidates = state["candidates"]
    assert isinstance(pages, dict) and isinstance(candidates, dict)
    for index, (page, record) in enumerate(sorted(pages.items()), start=1):
        if not isinstance(record, dict) or record.get("status") == "completed":
            continue
        if index > 1:
            previous = pages.get(f"P{index - 1:02d}")
            if not isinstance(previous, dict) or previous.get("status") != "completed":
                return None
        if record.get("status") == "authoring":
            return active_authoring_action(project, page)
        if record.get("status") == "render-pending":
            return {
                "kind": "resume-submit",
                "page": page,
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "author-page",
                    str(project),
                    page,
                    "submit",
                ],
                "output_path": str(project / "analysis" / "renders" / f"{page}.png"),
            }
        if record.get("status") == "review-ready":
            return {
                "kind": "review-page",
                "page": page,
                "render": str(project / "analysis" / "renders" / f"{page}.png"),
                "argv": [],
                "decision_argv": {
                    "pass": [
                        sys.executable,
                        str(ENGINE_ENTRY),
                        "author-page",
                        str(project),
                        page,
                        "decide",
                        "--decision",
                        "pass",
                    ],
                    "repair": [
                        sys.executable,
                        str(ENGINE_ENTRY),
                        "author-page",
                        str(project),
                        page,
                        "decide",
                        "--decision",
                        "repair",
                        "--repair-reason",
                        "<concrete-visible-issue>",
                    ],
                },
            }
        if record.get("status") == "completion-pending":
            return {
                "kind": "complete-reviewed-page",
                "page": page,
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "author-page",
                    str(project),
                    page,
                    "decide",
                    "--decision",
                    "pass",
                ],
            }
        if (
            record.get("status") == "pending"
            and not AUTHORING.requires_page_candidate(project, page)
        ):
            return {
                "kind": "author-main-page",
                "page": page,
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "author-page",
                    str(project),
                    page,
                    "begin",
                ],
                "output_path": str(project / "svg_output" / f"{page}.svg"),
            }
        identifier = record.get("candidate_id")
        candidate = candidates.get(identifier) if isinstance(identifier, str) else None
        if isinstance(candidate, dict) and candidate.get("status") == "ready":
            candidate_source = project / str(candidate["output_path"])
            return {
                "kind": "integrate-candidate",
                "page": page,
                "candidate_id": identifier,
                "candidate_source": str(candidate_source),
                "check": str(candidate_source.with_name(f"{page}.candidate-check.json")),
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "author-page",
                    str(project),
                    page,
                    "submit",
                    "--candidate-source",
                    str(candidate_source),
                ],
            }
        if isinstance(candidate, dict) and candidate.get("status") == "fallback-ready":
            return {
                "kind": "serial-fallback",
                "page": page,
                "reason": candidate.get("last_error"),
            }
        return None
    return None


def page_hard_blocker_action(project: Path) -> dict[str, object] | None:
    """Recover a stable page terminal action after a capped visual repair."""
    root = project / "analysis" / "page-authoring"
    for path in sorted(root.glob("P*.repair-cap.json")):
        report = read_object(path)
        if report is None or report.get("status") != "terminal-hard-blocker":
            continue
        page = str(report.get("page") or path.name.split(".", 1)[0])
        return {
            "kind": "stop-page-hard-blocker",
            "argv": [],
            "read_paths": [str(path)],
            "input_paths": [],
            "output_paths": [],
            "boundary": "terminal",
            "page": page,
            "failure_fingerprint": report.get("failure_fingerprint"),
            "reason": report.get("requested_reason"),
            "instruction": (
                "The page still has a visible Hard concern after its one targeted repair. "
                "Stop for main-Agent or user decision; do not pass or reopen automatically."
            ),
        }
    return None


def candidate_record(state: dict[str, object], identifier: str) -> dict[str, object]:
    candidates = state.get("candidates")
    candidate = candidates.get(identifier) if isinstance(candidates, dict) else None
    if not isinstance(candidate, dict):
        raise RuntimeError(f"unknown candidate id: {identifier}")
    return candidate


def _repair_targets(report: dict[str, object]) -> list[dict[str, object]]:
    targets: list[dict[str, object]] = []
    for section_name in ("quality", "geometry", "financial_text"):
        section = report.get(section_name)
        if not isinstance(section, dict):
            continue
        failures = section.get("failures")
        if not isinstance(failures, list):
            continue
        for failure in failures:
            if isinstance(failure, dict):
                target = {
                    key: value
                    for key, value in failure.items()
                    if key in REPAIR_FAILURE_KEYS
                }
                target["gate"] = section_name.replace("_", "-")
            else:
                target = {
                    "gate": section_name.replace("_", "-"),
                    "id": "gate-failure",
                    "message": " ".join(str(failure).split()),
                }
            targets.append(target)
    if not targets:
        failures = report.get("failures")
        for failure in failures if isinstance(failures, list) else []:
            targets.append(
                {
                    "gate": "candidate-check",
                    "id": "candidate-check-failure",
                    "message": " ".join(str(failure).split()),
                }
            )
    deduplicated: list[dict[str, object]] = []
    seen: set[str] = set()
    for target in targets:
        fingerprint = json.dumps(target, ensure_ascii=False, sort_keys=True)
        if fingerprint not in seen:
            seen.add(fingerprint)
            deduplicated.append(target)
    return deduplicated


def _candidate_repair_result(
    project: Path,
    candidate: dict[str, object],
    report: dict[str, object],
) -> dict[str, object]:
    page = str(candidate["page"])
    identifier = str(candidate["candidate_id"])
    attempts = int(candidate.get("validation_attempts") or 0) + 1
    candidate["validation_attempts"] = attempts
    output = project / str(candidate["output_path"])
    targets = _repair_targets(report)
    failure_fingerprint = hashlib.sha256(
        json.dumps(
            {"page": page, "targets": targets},
            ensure_ascii=False,
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    same_failure = candidate.get("failure_fingerprint") == failure_fingerprint
    prior_repairs = int(candidate.get("repairs_issued_for_fingerprint") or 0)
    output.with_name(f"{page}.delivery-warning.json").unlink(missing_ok=True)
    candidate.pop("delivery_warning", None)
    repair = {
        "attempt": attempts,
        "targets": targets,
        "failure_fingerprint": failure_fingerprint,
        "preserve": {
            "candidate_id": identifier,
            "candidate_source": str(output),
            "candidate_check": str(output.with_name(f"{page}.candidate-check.json")),
        },
        "instruction": (
            "Repair only the listed Hard elements/metadata in the same SVG, preserve all "
            "other content and composition, then execute retry_argv. Treat overlapping "
            "runs in one text object, or adjacent overlap targets in one local layout "
            "container, as one repair cluster: reflow, merge, or compress that cluster "
            "together instead of moving one run by the minimum delta and creating a new "
            "neighbor collision. Soft and Advisory findings follow the existing quality "
            "contract and do not enter this repair loop."
        ),
        "retry_argv": [
            sys.executable,
            str(ENGINE_ENTRY),
            "workflow",
            str(project),
            "candidate-ready",
            identifier,
        ],
    }
    candidate["status"] = "repair-ready"
    candidate.pop("in_flight_from", None)
    candidate.pop("started_at_ns", None)
    candidate["failure_fingerprint"] = failure_fingerprint
    candidate["repairs_issued_for_fingerprint"] = (
        prior_repairs + 1 if same_failure else 1
    )
    candidate["failures"] = report.get("failures")
    candidate["repair"] = repair
    return {
        "schema": SCHEMA,
        "status": "repair-required",
        "candidate_id": identifier,
        "page": page,
        "candidate_source": str(output),
        "check": str(output.with_name(f"{page}.candidate-check.json")),
        "repair": repair,
    }


def begin_candidate_validation(project: Path, identifier: str) -> dict[str, object]:
    """Claim one candidate under the caller's short project-state lock."""
    project = project.resolve()
    AUTHORING.require_no_terminal_deterministic_failure(
        project, f"validate candidate {identifier}"
    )
    state = load_state(project, create=False)
    if state is None:
        raise RuntimeError("workflow state is missing")
    candidate = candidate_record(state, identifier)
    current_status = candidate.get("status")
    prior_attempt = candidate.get("validation_attempt")
    if current_status == "validating":
        if not isinstance(prior_attempt, dict) or prior_attempt.get("status") == "running":
            raise RuntimeError(f"candidate validation is already running: {identifier}")
        current_status = prior_attempt.get("prior_status") or "work-ready"
    if current_status not in {"work-ready", "repair-ready", "in-flight", "ready"}:
        raise RuntimeError(f"candidate cannot become ready from {candidate.get('status')}")
    output = project / str(candidate["output_path"])
    if not output.is_file():
        resumed_at_ns = time.time_ns()
        _restore_candidate_with_missing_output(
            state,
            candidate,
            reason="candidate output is not landed; Authoring work must resume",
            now_ns=resumed_at_ns,
        )
        state["updated_at_ns"] = resumed_at_ns
        write_json(state_path(project), state)
        return {
            "schema": SCHEMA,
            "status": "work-ready",
            "stage": "authoring",
            "next_action": "workflow-drive",
            "candidate_id": identifier,
            "page": str(candidate["page"]),
            "reason": "candidate-output-not-landed",
        }
    generation = int(candidate.get("validation_generation") or 0) + 1
    started_at_ns = time.time_ns()
    claim = {
        "candidate_id": identifier,
        "page": str(candidate["page"]),
        "output_path": str(candidate["output_path"]),
        "token": secrets.token_hex(16),
        "generation": generation,
        "prior_status": str(current_status),
        "started_at_ns": started_at_ns,
        "deadline_ns": started_at_ns + CANDIDATE_VALIDATION_LEASE_NS,
    }
    candidate["status"] = "validating"
    candidate["validation_generation"] = generation
    candidate["validation_attempt"] = {**claim, "status": "running"}
    state["updated_at_ns"] = started_at_ns
    write_json(state_path(project), state)
    return claim


def _validate_candidate_contract(
    project: Path,
    claim: dict[str, object],
    result: object,
) -> tuple[dict[str, object], dict[str, object]]:
    identifier = str(claim["candidate_id"])
    page = str(claim["page"])
    output = project / str(claim["output_path"])
    if not isinstance(result, tuple) or len(result) != 2:
        raise TypeError("validator result must be a (record, report) tuple")
    record, report = result
    if not isinstance(record, dict) or not isinstance(report, dict):
        raise TypeError("validator record and report must both be objects")
    expected_path = output.relative_to(project).as_posix()
    expected_sha256 = sha256(output)
    expected_record = {
        "candidate_id": identifier,
        "path": expected_path,
        "sha256": expected_sha256,
    }
    for key, expected in expected_record.items():
        if record.get(key) != expected:
            raise ValueError(f"validator record {key} does not match the claimed candidate")
    if report.get("schema") != CANDIDATE_CHECK_SCHEMA:
        raise ValueError("validator report schema is missing or unsupported")
    status_value = report.get("status")
    if status_value not in {"passed", "failed"}:
        raise ValueError("validator report status must be passed or failed")
    expected_report = {
        "page": page,
        "candidate_id": identifier,
        "candidate_source": expected_path,
        "candidate_source_sha256": expected_sha256,
    }
    for key, expected in expected_report.items():
        if report.get(key) != expected:
            raise ValueError(f"validator report {key} does not match the claimed candidate")
    inputs = report.get("inputs")
    if not isinstance(inputs, dict) or set(inputs) != CANDIDATE_CHECK_INPUT_KEYS:
        raise ValueError("validator report inputs do not match the required contract")
    if inputs.get("candidate_source_sha256") != expected_sha256:
        raise ValueError("validator report input hash does not match the candidate")
    if not isinstance(report.get("mechanical_repairs"), list):
        raise ValueError("validator report mechanical_repairs must be a list")
    for section in ("quality", "geometry", "financial_text"):
        section_report = report.get(section)
        if not isinstance(section_report, dict):
            raise ValueError(f"validator report {section} section must be an object")
        if section_report.get("status") not in {"passed", "failed"}:
            raise ValueError(f"validator report {section} status is invalid")
        if not isinstance(section_report.get("failures"), list):
            raise ValueError(f"validator report {section} failures must be a list")
    failures = report.get("failures")
    if not isinstance(failures, list):
        raise ValueError("validator report failures must be a list")
    if status_value == "passed" and failures:
        raise ValueError("passed validator report cannot contain failures")
    if status_value == "failed" and not failures:
        raise ValueError("failed validator report must contain failures")
    return record, report


def validate_candidate_claim(
    project: Path,
    claim: dict[str, object],
) -> tuple[dict[str, object], dict[str, object]]:
    """Execute and validate the external gate contract outside the project lock."""
    project = project.resolve()
    identifier = str(claim["candidate_id"])
    page = str(claim["page"])
    output = project / str(claim["output_path"])
    try:
        result = AUTHORING.check_candidate_source(project, page, output)
        return _validate_candidate_contract(project, claim, result)
    except Exception as exc:
        raise CandidateValidationInfrastructureError(
            identifier,
            page,
            f"{type(exc).__name__}: {exc}",
        ) from exc


def _claimed_candidate(
    state: dict[str, object],
    claim: dict[str, object],
) -> dict[str, object]:
    candidate = candidate_record(state, str(claim["candidate_id"]))
    attempt = candidate.get("validation_attempt")
    if (
        candidate.get("status") != "validating"
        or not isinstance(attempt, dict)
        or attempt.get("status") != "running"
        or attempt.get("token") != claim.get("token")
        or attempt.get("generation") != claim.get("generation")
    ):
        raise CandidateValidationClaimStale(
            f"candidate validation claim is stale: {claim.get('candidate_id')}"
        )
    return candidate


def fail_candidate_validation(project: Path, claim: dict[str, object]) -> None:
    """Persist a retryable failed attempt under the caller's short state lock."""
    state = load_state(project.resolve(), create=False)
    if state is None:
        raise RuntimeError("workflow state is missing")
    candidate = _claimed_candidate(state, claim)
    attempt = candidate["validation_attempt"]
    assert isinstance(attempt, dict)
    attempt["status"] = "failed"
    attempt["failed_at_ns"] = time.time_ns()
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)


def commit_candidate_validation(
    project: Path,
    claim: dict[str, object],
    record: dict[str, object],
    report: dict[str, object],
) -> dict[str, object]:
    """Commit a successful validator transaction under a short project-state lock."""
    project = project.resolve()
    state = load_state(project, create=False)
    if state is None:
        raise RuntimeError("workflow state is missing")
    candidate = _claimed_candidate(state, claim)
    page = str(claim["page"])
    identifier = str(claim["candidate_id"])
    output = project / str(claim["output_path"])
    if report.get("status") != "passed":
        result = _candidate_repair_result(
            project,
            candidate,
            report,
        )
        state["pages"][page]["status"] = "candidate-repair"
        state["updated_at_ns"] = time.time_ns()
        candidate.pop("validation_attempt", None)
        write_json(state_path(project), state)
        return result
    candidate["status"] = "ready"
    candidate.pop("in_flight_from", None)
    candidate.pop("started_at_ns", None)
    candidate["repair"] = None
    candidate["candidate_source_sha256"] = record["sha256"]
    candidate["validated_at_ns"] = time.time_ns()
    candidate.pop("validation_attempt", None)
    state["pages"][page]["status"] = "candidate-ready"
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    complete_candidate_timing(project, identifier)
    return {
        "schema": SCHEMA,
        "status": "ready",
        "candidate_id": identifier,
        "page": page,
        "candidate_source": str(output),
        "check": str(output.with_name(f"{page}.candidate-check.json")),
    }


def mark_candidate_ready(
    project: Path,
    identifier: str,
    *,
    state_lock: Callable[[], Any] | None = None,
    infrastructure_failure: Callable[
        [CandidateValidationInfrastructureError], dict[str, object]
    ] | None = None,
) -> dict[str, object]:
    """Run a fenced validation transaction with the expensive gate outside the lock."""
    if state_lock is None:
        claim = begin_candidate_validation(project, identifier)
        if claim.get("status") == "work-ready":
            return claim
        record, report = validate_candidate_claim(project, claim)
        return commit_candidate_validation(project, claim, record, report)
    with state_lock():
        claim = begin_candidate_validation(project, identifier)
    if claim.get("status") == "work-ready":
        return claim
    try:
        record, report = validate_candidate_claim(project, claim)
    except CandidateValidationInfrastructureError as exc:
        with state_lock():
            fail_candidate_validation(project, claim)
            if infrastructure_failure is None:
                raise
            return infrastructure_failure(exc)
    with state_lock():
        return commit_candidate_validation(project, claim, record, report)


def status(project: Path) -> dict[str, object]:
    state = load_state(project, create=False)
    if state is not None:
        reconcile(project, state)
    return {
        "schema": SCHEMA,
        "status": "available",
        "project": str(project),
        "pre_authoring": None,
        "state": state,
    }


def abort_workflow(project: Path, reason: str) -> dict[str, object]:
    normalized = " ".join(reason.split())
    if not normalized:
        raise ValueError("workflow abort requires a non-empty reason")
    timing = AUTHORING.WORKFLOW_TIMING
    payload = timing.load(project, "create")
    stages = payload.get("stages")
    active = next(
        (
            item
            for item in reversed(stages if isinstance(stages, list) else [])
            if isinstance(item, dict) and item.get("status") == "inProgress"
        ),
        None,
    )
    if active is None:
        if payload.get("status") == "aborted":
            return {
                "schema": SCHEMA,
                "status": "aborted",
                "existing": True,
                "reason": payload.get("abort_reason"),
            }
        raise RuntimeError("workflow abort requires one active timing stage")
    stage = str(active.get("stage"))
    result = timing.record(project, "create", stage, "abort", normalized)
    state = load_state(project, create=False)
    if state is not None:
        state["status"] = "aborted"
        state["abort_reason"] = normalized
        state["updated_at_ns"] = time.time_ns()
        write_json(state_path(project), state)
    return {
        "schema": SCHEMA,
        "status": "aborted",
        "stage": stage,
        "reason": normalized,
        "timing": result.get("artifact"),
    }


def resume_page_repair(project: Path, page: str) -> dict[str, object]:
    """Authorize a new local strategy without weakening or clearing the Hard gate."""
    normalized = page.strip().upper()
    if re.fullmatch(r"P\d{2}", normalized) is None:
        raise ValueError("resume-page-repair requires a P<NN> page")
    svg = project / "svg_output" / f"{normalized}.svg"
    if not svg.is_file():
        raise RuntimeError(f"resume-page-repair source SVG is missing: {svg}")
    root = project / "analysis" / "page-authoring"
    blocked_paths = sorted(root.glob(f"{normalized}.precomplete-*-blocked.json"))
    blocked = next(
        (
            (path, payload)
            for path in blocked_paths
            if isinstance((payload := read_object(path)), dict)
            and payload.get("status") == "page-blocked"
            and payload.get("source_svg_sha256") == sha256(svg)
        ),
        None,
    )
    if blocked is None:
        raise RuntimeError(
            "resume-page-repair requires a current page-blocked receipt bound to the SVG"
        )
    blocked_path, blocked_payload = blocked
    family = str(blocked_payload.get("family") or "")
    budget_path = root / f"{normalized}.precomplete-{family}-budget.json"
    budget = read_object(budget_path) or {}
    attempts = _migrate_precomplete_attempts(budget)
    fingerprint = blocked_payload.get("failure_fingerprint")
    matching = [
        item
        for item in attempts
        if item.get("status") == "validated"
        and item.get("failure_fingerprint") == fingerprint
        and item.get("validation_failure_fingerprint") == fingerprint
    ]
    if not matching:
        raise RuntimeError(
            "resume-page-repair requires an applied and revalidated repair attempt"
        )
    latest = matching[-1]
    latest["status"] = "retry-authorized"
    latest["retry_authorized_at_ns"] = time.time_ns()
    write_json(
        budget_path,
        _precomplete_budget_payload(normalized, family, attempts, budget),
    )
    blocked_payload["status"] = "recovery-authorized"
    blocked_payload["recovery_authorized_at_ns"] = time.time_ns()
    write_json(blocked_path, blocked_payload)
    return {
        "schema": SCHEMA,
        "status": "ready",
        "stage": "authoring",
        "next_action": "resume-page-local-repair",
        "page": normalized,
        "family": family,
        "delivery_blocked": True,
        "preserved_paths": _preserved_authoring_paths(project),
        "instruction": (
            "The prior applied repair was revalidated and remains Hard. Use a materially "
            "different local strategy on the same SVG; final export stays blocked until "
            "the normal precomplete gate passes."
        ),
    }
