"""Boundary: PPT Pro Context lifecycle Stage; owns Context completion and research-wave transitions only."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import sys
import time
from typing import Any, Callable

from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.model import Transition


DETERMINISTIC_ACTION_KINDS = frozenset(
    {
        "compile-context-plan",
        "compile-context-receipts",
        "compile-context-package",
    }
)
STAGE_NAME = "context"
IDEMPOTENT_RECOVERY_KINDS = frozenset()
PROCESS_CATEGORIES = {kind: "conversion" for kind in DETERMINISTIC_ACTION_KINDS}
RESOURCE_POLICIES = {
    "context": {
        "resources": {
            "direct-create": [
                "references/context-orchestration.md",
                "references/evidence-status-contract.md",
            ],
            "full-create": [
                "references/context-orchestration.md",
                "references/evidence-status-contract.md",
            ],
        },
        "project_inputs": [
            "presentation_spec.json",
            "analysis/context_contract.json",
            "analysis/context_package_contract.json",
        ],
    }
}


def default_action_argv(project: Path, engine_entry: Path) -> list[str]:
    return [
        sys.executable,
        str(engine_entry),
        "project",
        "compile-context-package",
        str(project),
    ]


def default_action_output_paths(project: Path) -> list[str]:
    return [str(project / "analysis" / "context_package_report.json")]


def research_wave_state_path(project: Path) -> Path:
    return (
        project
        / "analysis"
        / "context-orchestration"
        / "research_wave_state.json"
    )


@dataclass(frozen=True)
class ContextDependencies:
    research_wave_schema: str
    context_authority: Any
    load_research_wave: Callable[[Path], dict[str, object]]
    write_json: Callable[[Path, object], None]
    sha256: Callable[[Path], str]


class ContextStage:
    def __init__(self, context: WorkflowContext, dependencies: ContextDependencies) -> None:
        self.context = context
        self.dependencies = dependencies

    def action_contract(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object] | None:
        if payload.get("stage") != STAGE_NAME:
            return None
        return context_action_contract(project)

    def advance(self, project: Path) -> Transition | None:
        report = project / "analysis" / "context_package_report.json"
        payload = self.context.store.read_object(report)
        if isinstance(payload, dict) and payload.get("status") == "passed":
            return None
        return Transition.complete(
            {"stage": STAGE_NAME, "next_action": "complete-context"}
        )

    def complete_plan(self, project: Path, completion: dict[str, object]) -> Transition:
        project = project.resolve()
        self.dependencies.write_json(
            project / "analysis" / "context_contract.json",
            self.dependencies.context_authority.canonical_context_plan_completion(completion),
        )
        return Transition.continue_with("drive")

    def repair_failed_input(
        self,
        project: Path,
        kind: str,
        action: dict[str, object],
        failure_fingerprint: str,
        output: object,
        engine_entry: Path,
    ) -> dict[str, object] | None:
        supported = {
            "compile-context-plan",
            "compile-context-receipts",
            "compile-context-package",
        }
        if kind not in supported:
            return None
        action.update(
            {
                "kind": f"repair-{kind}-input",
                "argv": [],
                "boundary": "model-input",
                "failure_fingerprint": failure_fingerprint,
                "semantic_input_issues": [
                    f"{kind}: compiler or quality gate rejected the current semantic input: {output}"
                ],
            }
        )
        if kind == "compile-context-receipts":
            action["input_paths"] = list(action.get("read_paths") or [])
            action["instruction"] = (
                "Repair only the rejected member research artifacts and exact question IDs "
                "named in semantic_input_issues. Preserve already traceable facts and sources, "
                "do not broaden the research scope or restart the dispatch, then call drive "
                "again. Changed research bytes are a semantic correction, not a mechanical retry."
            )
            return action
        package = kind == "compile-context-package"
        action["completion_schema"] = (
            self.dependencies.context_authority.context_package_completion_schema(project)
            if package
            else self.dependencies.context_authority.context_plan_completion_schema(project)
        )
        action["completion_command"] = [
            sys.executable,
            str(engine_entry),
            "workflow",
            str(project),
            "complete-context-package" if package else "complete-context-plan",
            "--completion-json",
            "<JSON matching completion_schema>",
        ]
        return action

    def complete_package(self, project: Path, completion: dict[str, object]) -> Transition:
        project = project.resolve()
        manuscript, contract = (
            self.dependencies.context_authority.canonical_context_package_completion(completion)
        )
        (project / "research_manuscript.md").write_text(
            manuscript + ("\n" if manuscript else ""),
            encoding="utf-8",
        )
        self.dependencies.write_json(
            project / "analysis" / "context_package_contract.json",
            contract,
        )
        return Transition.continue_with("drive")

    def mark_main_completed(self, project: Path, dispatch_id: str) -> dict[str, object]:
        state = self.dependencies.load_research_wave(project)
        dispatches = state.get("dispatches")
        item = dispatches.get(dispatch_id) if isinstance(dispatches, dict) else None
        if not isinstance(item, dict):
            raise RuntimeError(f"unknown Context research dispatch: {dispatch_id}")
        if item.get("work_mode") != "main":
            raise RuntimeError(f"Context research dispatch is not main-owned: {dispatch_id}")
        outputs = [Path(value) for value in item.get("expected_outputs", [])]
        if not outputs:
            raise RuntimeError(f"main Context research dispatch has no outputs: {dispatch_id}")
        missing = [str(output) for output in outputs if not output.is_file()]
        if missing:
            return {
                "schema": self.dependencies.research_wave_schema,
                "status": "incomplete",
                "dispatch_id": dispatch_id,
                "missing_outputs": missing,
            }
        if item.get("status") not in {"main-ready", "delivered"}:
            raise RuntimeError(f"main Context research dispatch is not completable: {dispatch_id}")
        hashes = {str(output): self.dependencies.sha256(output) for output in outputs}
        existing = item.get("status") == "delivered"
        if existing and item.get("output_sha256") != hashes:
            item["receipt_recompile_required"] = True
            item["outputs_rebound_at_ns"] = time.time_ns()
        item["status"] = "delivered"
        item["delivered_at_ns"] = int(item.get("delivered_at_ns") or time.time_ns())
        item["output_sha256"] = hashes
        state["updated_at_ns"] = time.time_ns()
        self.dependencies.write_json(
            research_wave_state_path(project),
            state,
        )
        return {
            "schema": self.dependencies.research_wave_schema,
            "status": "delivered",
            "dispatch_id": dispatch_id,
            "existing": existing,
            "output_sha256": hashes,
        }

    def mark_main_failed(
        self,
        project: Path,
        dispatch_id: str,
        reason: str,
    ) -> dict[str, object]:
        state = self.dependencies.load_research_wave(project)
        dispatches = state.get("dispatches")
        item = dispatches.get(dispatch_id) if isinstance(dispatches, dict) else None
        if not isinstance(item, dict):
            raise RuntimeError(f"unknown Context research dispatch: {dispatch_id}")
        if item.get("status") != "main-ready":
            raise RuntimeError(f"main Context research dispatch is not active: {dispatch_id}")
        if item.get("work_mode") != "main":
            raise RuntimeError(f"Context research dispatch is not main-owned: {dispatch_id}")
        normalized = " ".join(reason.split())
        if not normalized:
            raise RuntimeError("main research failure reason is empty")
        item["status"] = "failed"
        item["last_error"] = normalized
        item["main_failure_at_ns"] = time.time_ns()
        state["updated_at_ns"] = time.time_ns()
        self.dependencies.write_json(
            research_wave_state_path(project),
            state,
        )
        return {
            "schema": self.dependencies.research_wave_schema,
            "status": "blocked",
            "dispatch_id": dispatch_id,
            "reason": normalized,
        }


def configure_runtime(**dependencies: object) -> None:
    """Inject existing deterministic Context authorities without façade imports."""
    globals().update(dependencies)


def context_dispatch_records(
    project: Path,
    route_path: Path,
) -> list[dict[str, object]]:
    route = read_object(route_path)
    if route is None or route.get("route") != "research-build":
        return []
    selected = route.get("selected_tasks")
    if not isinstance(selected, list) or not selected:
        raise RuntimeError("research-build route has no selected tasks")
    selected_task_ids = {
        str(task.get("task_id"))
        for task in selected
        if isinstance(task, dict) and isinstance(task.get("task_id"), str)
    }
    if len(selected_task_ids) != len(selected):
        raise RuntimeError("research-build route contains invalid task IDs")
    dispatch_root = route_path.parent / "dispatches"
    paths = sorted(dispatch_root.glob("research-*.dispatch.json"))
    if not paths:
        raise RuntimeError("research-build route has no dispatch payloads")
    records: list[dict[str, object]] = []
    covered_tasks: set[str] = set()
    dispatch_ids: set[str] = set()
    for path in paths:
        payload = read_object(path)
        if payload is None or payload.get("schema") != CONTEXT_DISPATCH_SCHEMA:
            raise RuntimeError(f"Context research dispatch schema is invalid: {path}")
        dispatch_id = payload.get("dispatch_id")
        work_mode = payload.get("work_mode")
        work_instruction = payload.get("work_instruction")
        research_budget = payload.get("research_budget")
        tasks = payload.get("tasks")
        if (
            not isinstance(dispatch_id, str)
            or not dispatch_id.strip()
            or dispatch_id in dispatch_ids
            or work_mode not in {"main", "delegated"}
            or not isinstance(work_instruction, str)
            or not work_instruction.strip()
            or not isinstance(tasks, list)
            or not tasks
        ):
            raise RuntimeError(f"Context research dispatch is invalid: {path}")
        task_ids: list[str] = []
        expected_outputs: list[str] = []
        task_outputs: dict[str, list[str]] = {}
        for task in tasks:
            task_id = task.get("task_id") if isinstance(task, dict) else None
            required = task.get("required_outputs") if isinstance(task, dict) else None
            if (
                not isinstance(task_id, str)
                or task_id not in selected_task_ids
                or task_id in covered_tasks
                or not isinstance(required, dict)
            ):
                raise RuntimeError(f"Context research dispatch task is invalid: {path}")
            outputs = []
            for name in ("research", "facts", "sources"):
                output = project_artifact(
                    project,
                    required.get(name),
                    f"Context research {task_id} {name}",
                )
                outputs.append(str(output))
            task_ids.append(task_id)
            expected_outputs.extend(outputs)
            task_outputs[task_id] = outputs
            covered_tasks.add(task_id)
        dispatch_ids.add(dispatch_id)
        normalized_payload = {
            "schema": CONTEXT_DISPATCH_SCHEMA,
            "dispatch_id": dispatch_id,
            "work_mode": work_mode,
            "work_instruction": str(work_instruction),
            "research_budget": research_budget,
            "tasks": tasks,
        }
        if payload != normalized_payload:
            write_json(path, normalized_payload)
        records.append({
            "dispatch_id": dispatch_id,
            "dispatch_path": str(path.resolve()),
            "dispatch_sha256": sha256(path),
            "task_ids": task_ids,
            "expected_outputs": expected_outputs,
            "task_outputs": task_outputs,
            "work_mode": work_mode,
            "work_instruction": str(work_instruction),
            "research_budget": research_budget,
        })
    if covered_tasks != selected_task_ids:
        missing = sorted(selected_task_ids - covered_tasks)
        raise RuntimeError(
            "Context research dispatches do not cover selected tasks: "
            + ", ".join(missing)
        )
    return records


def validate_research_member_receipt(
    project: Path,
    receipt: Path,
    task_id: str,
    route_hash: str,
    expected_outputs: list[str],
    output_hashes: dict[str, object],
) -> None:
    """Verify a member receipt without inferring any research meaning."""
    payload = read_object(receipt)
    if (
        payload is None
        or payload.get("schema_version") != 1
        or payload.get("task_id") != task_id
        or payload.get("status") != "completed"
        or payload.get("route_plan_sha256") != route_hash
    ):
        raise RuntimeError(f"Context research receipt is missing or stale: {receipt}")
    records = payload.get("outputs")
    if not isinstance(records, list):
        raise RuntimeError(f"Context research receipt is missing or stale: {receipt}")
    expected = {
        Path(output).relative_to(project).as_posix(): output_hashes.get(output)
        for output in expected_outputs
    }
    actual: dict[str, object] = {}
    for record in records:
        if (
            not isinstance(record, dict)
            or not isinstance(record.get("path"), str)
            or not isinstance(record.get("sha256"), str)
            or record["path"] in actual
        ):
            raise RuntimeError(f"Context research receipt is missing or stale: {receipt}")
        actual[str(record["path"])] = record["sha256"]
    if actual != expected:
        raise RuntimeError(f"Context research receipt is missing or stale: {receipt}")


def sync_research_wave_state(
    project: Path,
    route_path: Path,
) -> dict[str, object]:
    records = context_dispatch_records(project, route_path)
    path = research_wave_state_path(project)
    state = read_object(path)
    route_hash = sha256(route_path)
    if state is None:
        state = {
            "schema": RESEARCH_WAVE_SCHEMA,
            "project": str(project),
            "route_plan": str(route_path),
            "route_plan_sha256": route_hash,
            "created_at_ns": time.time_ns(),
            "updated_at_ns": time.time_ns(),
            "dispatches": {
                str(record["dispatch_id"]): {
                    **record,
                    "status": (
                        "main-ready"
                        if record.get("work_mode") == "main"
                        else "work-ready"
                    ),
                }
                for record in records
            },
        }
    if (
        state.get("schema") != RESEARCH_WAVE_SCHEMA
        or state.get("project") != str(project)
        or state.get("route_plan_sha256") != route_hash
        or not isinstance(state.get("dispatches"), dict)
    ):
        raise RuntimeError("Context research wave state is stale")
    dispatches = state["dispatches"]
    assert isinstance(dispatches, dict)
    current = {str(record["dispatch_id"]): record for record in records}
    if set(dispatches) != set(current):
        raise RuntimeError("Context research wave dispatch roster is stale")
    changed = False
    for dispatch_id, record in current.items():
        item = dispatches.get(dispatch_id)
        if not isinstance(item, dict):
            raise RuntimeError("Context research wave dispatch state is invalid")
        for key in (
            "dispatch_path",
            "dispatch_sha256",
            "task_ids",
            "expected_outputs",
            "task_outputs",
            "work_mode",
            "work_instruction",
            "research_budget",
        ):
            if item.get(key) != record.get(key):
                raise RuntimeError(
                    f"Context research dispatch payload is missing or stale: {dispatch_id}"
                )
        outputs = [Path(value) for value in item["expected_outputs"]]
        status = item.get("status")
        if status in {"work-ready", "main-ready"} and all(
            output.is_file() for output in outputs
        ):
            item["status"] = "delivered"
            item["delivered_at_ns"] = time.time_ns()
            item["output_sha256"] = {
                str(output): sha256(output) for output in outputs
            }
            status = "delivered"
            changed = True
        if status in {"delivered", "receipt-issued", "consumed"}:
            if any(not output.is_file() for output in outputs):
                raise RuntimeError(
                    f"Context research delivered outputs are missing or stale: {dispatch_id}"
                )
            current_hashes = {str(output): sha256(output) for output in outputs}
            hashes = item.get("output_sha256")
            if status == "delivered" and hashes != current_hashes:
                hashes = current_hashes
                item["output_sha256"] = hashes
                item["receipt_recompile_required"] = True
                item["outputs_rebound_at_ns"] = time.time_ns()
                item.pop("receipt_sha256", None)
                changed = True
            elif not isinstance(hashes, dict) or hashes != current_hashes:
                raise RuntimeError(
                    f"Context research delivered outputs are missing or stale: {dispatch_id}"
                )
            receipt_root = route_path.parent / "member-receipts"
            receipts = [receipt_root / f"{task_id}.json" for task_id in item["task_ids"]]
            if status == "delivered" and all(receipt.is_file() for receipt in receipts):
                task_outputs = item.get("task_outputs")
                if not isinstance(task_outputs, dict):
                    raise RuntimeError(
                        f"Context research receipt is missing or stale: {dispatch_id}"
                    )
                receipt_expectations = []
                for task_id, receipt in zip(item["task_ids"], receipts, strict=True):
                    expected = task_outputs.get(task_id)
                    if not isinstance(expected, list):
                        raise RuntimeError(
                            f"Context research receipt is missing or stale: {dispatch_id}"
                        )
                    receipt_expectations.append((task_id, receipt, expected))
                receipts_valid = True
                try:
                    for task_id, receipt, expected in receipt_expectations:
                        validate_research_member_receipt(
                            project,
                            receipt,
                            str(task_id),
                            route_hash,
                            expected,
                            hashes,
                        )
                except (RuntimeError, ValueError):
                    if not item.get("receipt_recompile_required"):
                        raise
                    receipts_valid = False
                if receipts_valid:
                    item["status"] = "receipt-issued"
                    item["receipt_sha256"] = {
                        str(receipt): sha256(receipt) for receipt in receipts
                    }
                    item.pop("receipt_recompile_required", None)
                    status = "receipt-issued"
                    changed = True
            if status in {"receipt-issued", "consumed"}:
                receipt_hashes = item.get("receipt_sha256")
                task_outputs = item.get("task_outputs")
                if (
                    not isinstance(receipt_hashes, dict)
                    or not isinstance(task_outputs, dict)
                    or any(
                        not receipt.is_file()
                        or receipt_hashes.get(str(receipt)) != sha256(receipt)
                        for receipt in receipts
                    )
                ):
                    raise RuntimeError(
                        f"Context research receipt is missing or stale: {dispatch_id}"
                    )
                for task_id, receipt in zip(item["task_ids"], receipts, strict=True):
                    expected = task_outputs.get(task_id)
                    if not isinstance(expected, list):
                        raise RuntimeError(
                            f"Context research receipt is missing or stale: {dispatch_id}"
                        )
                    validate_research_member_receipt(
                        project,
                        receipt,
                        str(task_id),
                        route_hash,
                        expected,
                        hashes,
                    )
            if (
                status == "receipt-issued"
                and report_passed(project / "analysis/context_package_report.json")
            ):
                item["status"] = "consumed"
                item["consumed_at_ns"] = time.time_ns()
                changed = True
    if changed:
        state["updated_at_ns"] = time.time_ns()
    write_json(path, state)
    return state


def bounded_research_budget(project: Path) -> dict[str, object]:
    plan = read_object(project / "research_plan.json") or {}
    raw_questions = plan.get("questions")
    questions = [
        item
        for item in raw_questions
        if isinstance(item, dict) and isinstance(item.get("question_id"), str)
    ] if isinstance(raw_questions, list) else []
    question_count = max(1, len(questions))
    if question_count == 1:
        return {
            "max_questions": 1,
            "question_count": 1,
            "source_range": [0, 4],
            "fact_range": [0, 6],
            "target_seconds": 120,
            "hard_seconds": 180,
            "single_critical_extension_seconds": 120,
            "max_external_operations": 8,
        }
    if question_count == 2:
        return {
            "max_questions": 2,
            "question_count": 2,
            "source_range": [0, 6],
            "fact_range": [0, 10],
            "target_seconds": 120,
            "hard_seconds": 180,
            "single_critical_extension_seconds": 120,
            "max_external_operations": 8,
        }
    return {
        "max_questions": question_count,
        "question_count": question_count,
        "source_range": [0, 10],
        "fact_range": [0, 18],
        "target_seconds": 180,
        "hard_seconds": 300,
        "single_critical_extension_seconds": 120,
        "max_external_operations": 10,
    }


def context_model_work_action(
    project: Path,
    *,
    kind: str,
    route: str,
    read_paths: list[Path],
) -> dict[str, object]:
    manuscript = project / "research_manuscript.md"
    contract = project / "analysis" / "context_package_contract.json"
    issues = context_semantic_input_issues(project)
    instruction = (
        "Submit one minimal Context semantic payload to completion_command. Code owns "
        "schema, IDs, paths, indexes, hashes, and compilation."
    )
    payload: dict[str, object] = {
        "kind": "complete-context-package",
        "argv": [],
        "route": route,
        "read_paths": [str(path) for path in read_paths if path.is_file()],
        "input_paths": [],
        "output_paths": [str(manuscript), str(contract)],
        "boundary": "model-input",
        "semantic_input_issues": issues,
        "completion_schema": CONTEXT.context_package_completion_schema(project),
        "completion_command": [
            sys.executable,
            str(ENGINE_ENTRY),
            "workflow",
            str(project),
            "complete-context-package",
            "--completion-json",
            "<JSON matching completion_schema>",
        ],
        "instruction": instruction,
        "forbidden": [
            "get_goal",
            "write_stdin",
            "file-polling",
            "sleep-loop",
            "empty-command",
            "temporary-writer-script",
            "alternate-output-path",
        ],
    }
    if route == "bounded-research":
        payload["research_budget"] = {
            **bounded_research_budget(project),
            "max_web_operations_per_call": 3,
            "stop_when_core_page_evidence_is_sufficient": True,
            "normal_stop_condition": "critical-question-evidence-sufficient",
            "budget_semantics": "safety-ceilings-not-completion-targets",
            "stop_on_first_reached_limit": True,
            "deliver_available_evidence_on_budget_exhaustion": True,
            "expansion_requires": (
                "one unanswered critical question; at most the declared single extension"
            ),
        }
        payload["instruction"] = (
            "Answer only the canonical research questions in read_paths using native web "
            "search/read operations, with at most three web operations per call. After each "
            "batch, stop normally as soon as every critical question has a traceable fact, "
            "its completion criteria are substantively addressed, and no critical "
            "contradiction remains. Do not research toward time, source, fact, or operation "
            "quotas; those values are safety ceilings only. Stop at the first ceiling. Budget "
            "exhaustion is not failure: return available evidence and explicit supporting "
            "limitations. Only one unanswered critical question may use the single "
            "extension. Submit the available facts, evidence, limitations and synthesis "
            "through completion_command; do not run compilation or write formal files."
        )
    return payload


def research_wave_action(
    project: Path,
    route_path: Path,
) -> dict[str, object] | None:
    """Return research work as PPT-domain artifacts, never host Agent state."""
    state = sync_research_wave_state(project, route_path)
    dispatches = state.get("dispatches")
    if not isinstance(dispatches, dict):
        raise RuntimeError("Context research wave dispatch state is invalid")
    output_paths = sorted({
        str(path)
        for item in dispatches.values()
        if isinstance(item, dict)
        for path in item.get("expected_outputs", [])
        if isinstance(path, str)
    })
    ready = [
        item
        for _dispatch_id, item in sorted(dispatches.items())
        if isinstance(item, dict) and item.get("status") in {"work-ready", "main-ready"}
    ]
    if ready:
        main_ready = any(item.get("work_mode") == "main" for item in ready)
        work_items = [
            {
                "dispatch_id": str(item["dispatch_id"]),
                "read_paths": [str(item["dispatch_path"]), str(route_path)],
                "input_paths": list(item["expected_outputs"]),
                "output_paths": list(item["expected_outputs"]),
                "instruction": str(item["work_instruction"]),
                "work_mode": str(item["work_mode"]),
                "research_budget": item.get("research_budget"),
                "completion_command": (
                    [
                        sys.executable,
                        str(ENGINE_ENTRY),
                        "workflow",
                        str(project),
                        "research-main-completed",
                        str(item["dispatch_id"]),
                    ]
                    if item.get("work_mode") == "main"
                    else []
                ),
            }
            for item in ready
        ]
        if main_ready:
            execution_instruction = (
                "First call the host-native spawn_agent once for every work item whose "
                "work_mode is delegated, using its exact instruction, output, and "
                "completion contract. Then immediately execute the work_mode=main item "
                "in the current Agent without waiting for delegated work to finish. A "
                "capacity-full response must use the host's native wait/capacity mechanism "
                "and is not permission to run the delegated item serially. The current "
                "Agent may take over a delegated item only after spawn_agent explicitly "
                "reports that native delegation is unsupported or permission-denied. The "
                "main item must never write a delegated item's output paths. After the main "
                "completion command succeeds, call host-native wait_agent for the workers "
                "already spawned. As each final notification arrives, verify that worker's declared "
                "outputs and completion result, then immediately close or release the completed "
                "native worker through the host lifecycle operation when available; completed "
                "workers must not retain capacity. After all declared work items are complete, call "
                "workflow drive again. Do not shell-poll files, call drive before that join, or spawn "
                "the same dispatch twice when an action still shows work-ready. The next drive "
                "must observe the workers' final outputs and bind those hashes. The Skill "
                "observes only exact output paths, receipts, hashes, and evidence contracts; "
                "do not persist host executor identity or lifecycle state."
            )
        else:
            execution_instruction = (
                "Only delegated research remains. If these dispatches were already submitted "
                "with host-native spawn_agent in the current task context, do not spawn them "
                "again: call host-native wait_agent for those workers and wait for completed "
                "notifications. Verify each completed worker's declared outputs, then immediately "
                "close or release that native worker through the host lifecycle operation when "
                "available so it cannot retain capacity. Call workflow drive once after all declared "
                "work items are complete. Do not shell-poll files or "
                "call drive before that join. If no worker was started, call spawn_agent once "
                "per dispatch now; the current Agent may take over only after spawn_agent "
                "explicitly reports unsupported or permission-denied, never because capacity "
                "is full. Do not persist host executor identity or lifecycle state."
            )
        return {
            "kind": "complete-research-work-items",
            "argv": [],
            "boundary": "model-input",
            "read_paths": [str(route_path)],
            "input_paths": output_paths,
            "output_paths": output_paths,
            "work_items": work_items,
            "instruction": execution_instruction,
            "forbidden": [
                "get_goal",
                "write_stdin",
                "file-polling",
                "sleep-loop",
                "empty-command",
                "alternate-output-path",
            ],
        }
    failed = [
        item
        for item in dispatches.values()
        if isinstance(item, dict) and item.get("status") == "failed"
    ]
    if failed:
        return {
            "kind": "stop-research-wave",
            "argv": [],
            "boundary": "terminal",
            "read_paths": [str(research_wave_state_path(project))],
            "input_paths": [],
            "output_paths": output_paths,
            "failures": [
                str(item.get("last_error") or "research dispatch failed")
                for item in failed
            ],
            "instruction": "Report the recorded research content failure.",
            "forbidden": ["fallback", "restart", "get_goal", "sleep-loop"],
        }
    delivered = [
        item
        for item in dispatches.values()
        if isinstance(item, dict) and item.get("status") == "delivered"
    ]
    if delivered:
        receipt_root = route_path.parent / "member-receipts"
        return {
            "kind": "compile-context-receipts",
            "argv": _project_argv(project, "compile-context-receipts"),
            "boundary": "deterministic-command",
            "read_paths": output_paths,
            "input_paths": [],
            "output_paths": sorted({
                str(receipt_root / f"{task_id}.json")
                for item in dispatches.values()
                if isinstance(item, dict)
                for task_id in item.get("task_ids", [])
            }) + [str(route_path.parent / "member_normalized.json")],
            "instruction": "Compile hash-bound member receipts exactly once.",
            "forbidden": ["get_goal", "file-polling", "sleep-loop", "empty-command"],
        }
    if all(
        isinstance(item, dict) and item.get("status") in {"receipt-issued", "consumed"}
        for item in dispatches.values()
    ):
        return None
    raise RuntimeError("Context research wave has no legal next action")


def context_action_contract(project: Path) -> dict[str, object]:
    route_path = (
        project
        / "analysis"
        / "context-orchestration"
        / "context_route_plan.json"
    )
    forbidden = ["get_goal", "file-polling", "sleep-loop", "empty-command"]
    if not route_path.is_file():
        contract_path = project / "analysis" / "context_contract.json"
        issues = context_plan_semantic_input_issues(project)
        ready = not issues
        return {
            "kind": "compile-context-plan" if ready else "complete-context-plan",
            "argv": _project_argv(project, "compile-context-plan"),
            "read_paths": [str(contract_path)] if ready else [],
            "input_paths": [],
            "output_paths": [
                str(project / "context_assessment.json"),
                str(project / "research_plan.json"),
                str(route_path),
            ],
            "boundary": "deterministic-command" if ready else "model-input",
            "semantic_input_issues": issues,
            "completion_schema": CONTEXT.context_plan_completion_schema(project),
            "completion_command": [] if ready else [
                sys.executable,
                str(ENGINE_ENTRY),
                "workflow",
                str(project),
                "complete-context-plan",
                "--completion-json",
                "<JSON matching completion_schema>",
            ],
            "instruction": (
                "Semantic Context input is complete; workflow drive executes argv."
                if ready
                else (
                    "Submit topics, criticality, and substantive gaps to completion_command. "
                    "Use business_model only for one explicitly named target company; use "
                    "market_research for an industry-wide business-model question. "
                    "Code owns schema, IDs, route files, and compilation."
                )
            ),
            "forbidden": forbidden,
        }
    route = read_object(route_path) or {}
    selected = route.get("selected_tasks")
    tasks = [item for item in selected if isinstance(item, dict)] if isinstance(selected, list) else []
    if route.get("route") == "research-build":
        wave_action = research_wave_action(project, route_path)
        if wave_action is not None:
            return wave_action
        receipt_root = route_path.parent / "member-receipts"
        receipts = sorted(receipt_root.glob("*.json"))
        if not context_semantic_inputs_ready(project):
            normalized_members = route_path.parent / "member_normalized.json"
            if not normalized_members.is_file():
                raise RuntimeError(
                    "deterministically normalized Context member facts/sources are missing"
                )
            return context_model_work_action(
                project,
                kind="synthesize-context-package",
                route="research-build",
                read_paths=[route_path, normalized_members, *receipts],
            )
    elif route.get("route") == "bounded-research":
        if not context_semantic_inputs_ready(project):
            return context_model_work_action(
                project,
                kind="run-bounded-research",
                route="bounded-research",
                read_paths=[
                    route_path,
                    project / "context_assessment.json",
                    project / "research_plan.json",
                    project / "presentation_spec.json",
                ],
            )
    elif route.get("route") == "direct-transform":
        if not context_semantic_inputs_ready(project):
            return context_model_work_action(
                project,
                kind="synthesize-context-package",
                route="direct-transform",
                read_paths=[
                    route_path,
                    project / "context_assessment.json",
                    project / "presentation_spec.json",
                ],
            )
    else:
        raise RuntimeError(f"unsupported Context route: {route.get('route')}")
    manuscript_path = project / "research_manuscript.md"
    contract_path = project / "analysis" / "context_package_contract.json"
    return {
        "kind": "compile-context-package",
        "argv": _project_argv(project, "compile-context-package"),
        "read_paths": [str(manuscript_path), str(contract_path)],
        "input_paths": [],
        "output_paths": [
            str(project / "facts.json"),
            str(project / "evidence_map.json"),
            str(project / "coverage_report.json"),
            str(project / "analysis" / "context_package_report.json"),
        ],
        "boundary": "deterministic-command",
        "instruction": (
            "Semantic Context synthesis is complete; workflow drive executes argv and "
            "continues through deterministic gates."
        ),
        "forbidden": forbidden,
    }


def load_research_wave_for_transition(project: Path) -> dict[str, object]:
    route_path = (
        project
        / "analysis"
        / "context-orchestration"
        / "context_route_plan.json"
    )
    if not route_path.is_file():
        raise RuntimeError("Context route plan is missing")
    return sync_research_wave_state(project, route_path)
