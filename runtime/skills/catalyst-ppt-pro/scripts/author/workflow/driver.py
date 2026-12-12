"""Boundary: generic workflow drive loop; executes declared actions and delegates all domain classification."""

from __future__ import annotations

from pathlib import Path
from typing import Callable

from scripts.author.workflow.executor import DeclaredCommandExecutor


class WorkflowDriver:
    def __init__(
        self,
        *,
        executor: DeclaredCommandExecutor,
        max_steps: int,
        allowed_kinds: frozenset[str],
        category: Callable[[str], str],
    ) -> None:
        self.executor = executor
        self.max_steps = max_steps
        self.allowed_kinds = allowed_kinds
        self.category = category

    def run(
        self,
        project: Path,
        *,
        advance: Callable[[Path], dict[str, object]],
        command_failed: Callable[
            [Path, dict[str, object], dict[str, object], dict[str, object]],
            tuple[dict[str, object] | None, bool],
        ],
    ) -> dict[str, object]:
        trace: list[dict[str, object]] = []
        for _ in range(self.max_steps):
            result = advance(project)
            action = result.get("action")
            main_action = result.get("main_action")
            main_kind = str(main_action.get("kind") or "") if isinstance(main_action, dict) else ""
            action_kind = str(action.get("kind") or "") if isinstance(action, dict) else ""
            argv = action.get("argv") if isinstance(action, dict) else None
            boundary = str(action.get("boundary") or "") if isinstance(action, dict) else ""
            input_paths = action.get("input_paths") if isinstance(action, dict) else None
            registered = main_kind in self.allowed_kinds or action_kind in self.allowed_kinds
            executable = isinstance(argv, list) and bool(argv) and all(isinstance(item, str) for item in argv)
            safe = registered and executable and boundary == "deterministic-command" and input_paths in (None, [])
            if not safe:
                if boundary == "deterministic-command" or boundary not in {"model-input", "user-approval", "terminal"}:
                    invalid_kind = main_kind or action_kind or "<missing>"
                    if boundary != "deterministic-command":
                        reason = f"unsupported action boundary: {boundary or '<missing>'}"
                    elif not registered:
                        reason = f"deterministic action kind is not registered for workflow drive: {invalid_kind}"
                    elif not executable:
                        reason = f"registered deterministic workflow action must expose one non-empty string argv: {invalid_kind}"
                    else:
                        reason = f"registered deterministic workflow action must not require model input: {invalid_kind}"
                    result.update({
                        "status": "failed",
                        "next_action": "stop-invalid-action-contract",
                        "action": {"kind": "stop-invalid-action-contract", "argv": [], "input_paths": [], "output_paths": [], "boundary": "terminal", "reason": reason, "invalid_action_kind": main_kind or action_kind, "instruction": "Report the invalid deterministic action contract."},
                        "deterministic_drive": {"status": "invalid-action-contract", "executed": trace},
                    })
                    return result
                result["deterministic_drive"] = {"status": "agent-boundary", "executed": trace}
                return result
            execution = self.executor.run(
                argv,
                category=self.category(main_kind or action_kind),
                label=f"workflow-{main_kind or action_kind}",
                receipt_dir=project / "analysis" / "process-timeouts",
            )
            step = {"kind": main_kind or action_kind, "argv": argv, "returncode": execution.returncode, "output_tail": execution.output_tail}
            trace.append(step)
            if execution.returncode != 0:
                assert isinstance(action, dict)
                post_failure, continue_drive = command_failed(project, result, action, step)
                if continue_drive:
                    continue
                assert post_failure is not None
                post_failure["deterministic_drive"] = {"status": "command-failed", "executed": trace}
                return post_failure
        result = advance(project)
        result["deterministic_drive"] = {"status": "step-limit", "executed": trace}
        return result
