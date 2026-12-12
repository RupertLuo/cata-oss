"""Boundary: generic workflow action-envelope assembly; contains no PPT lifecycle semantics."""

from __future__ import annotations

from pathlib import Path
from typing import Callable, Iterable


StageAction = Callable[[Path, dict[str, object]], dict[str, object] | None]
ActionDecorator = Callable[[Path, dict[str, object], dict[str, object]], None]


class ActionEnvelopeBuilder:
    def __init__(
        self,
        *,
        terminal_output: Callable[[Path], str],
        stage_actions: Iterable[StageAction],
        stage_argv: Callable[[Path, dict[str, object]], list[str]],
        read_paths: Callable[[dict[str, object]], list[str]],
        input_paths: Callable[[dict[str, object]], list[str]],
        output_paths: Callable[[Path, dict[str, object]], list[str]],
        decorators: Iterable[ActionDecorator] = (),
    ) -> None:
        self.terminal_output = terminal_output
        self.stage_actions = tuple(stage_actions)
        self.stage_argv = stage_argv
        self.read_paths = read_paths
        self.input_paths = input_paths
        self.output_paths = output_paths
        self.decorators = tuple(decorators)

    def build(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object]:
        if payload.get("status") in {"aborted", "failed"}:
            return {
                "kind": "stop",
                "argv": [],
                "input_paths": [],
                "output_paths": [self.terminal_output(project)],
                "boundary": "terminal",
                "instruction": "The workflow is terminal; report its recorded reason.",
                "forbidden": ["restart", "get_goal", "file-polling"],
            }
        for resolver in self.stage_actions:
            action = resolver(project, payload)
            if action is not None:
                return action
        main_action = payload.get("main_action")
        if (
            isinstance(main_action, dict)
            and main_action.get("kind") == "recover-deterministic-command"
        ):
            return {
                "kind": "recover-deterministic-command",
                "argv": list(main_action.get("argv") or []),
                "read_paths": list(main_action.get("read_paths") or []),
                "input_paths": [],
                "output_paths": list(main_action.get("output_paths") or []),
                "boundary": "deterministic-command",
                "instruction": "Workflow drive executes the single fingerprint-bound recovery.",
                "forbidden": ["manual-retry", "alternate-command", "input-mutation"],
            }
        payload_kind = str(payload.get("next_action") or "")
        if payload_kind.startswith("stop-"):
            return {
                "kind": payload_kind,
                "argv": [],
                "read_paths": list(payload.get("read_paths") or []),
                "input_paths": [],
                "output_paths": list(payload.get("output_paths") or []),
                "semantic_input_issues": list(
                    payload.get("semantic_input_issues") or []
                ),
                "boundary": "terminal",
                "instruction": str(
                    payload.get("instruction")
                    or "Report the typed blocker; do not retry or mutate unrelated inputs."
                ),
            }
        input_paths = self.input_paths(payload)
        read_paths = self.read_paths(payload)
        completion_command = payload.get("completion_command")
        if not (
            isinstance(completion_command, list)
            and all(isinstance(item, str) for item in completion_command)
        ):
            completion_command = []
        completion_schema = payload.get("completion_schema")
        if not isinstance(completion_schema, dict):
            completion_schema = None
        main_kind = (
            str(main_action.get("kind") or "")
            if isinstance(main_action, dict)
            else ""
        )
        has_model_inputs = bool(input_paths) or bool(completion_command)
        action = {
            "kind": main_kind or payload_kind or "unknown",
            "argv": self.stage_argv(project, payload),
            "read_paths": read_paths,
            "input_paths": input_paths,
            "output_paths": self.output_paths(project, payload),
            "boundary": "model-input" if has_model_inputs else "deterministic-command",
            "instruction": (
                "Complete only input_paths with the required semantic decisions, then call "
                "workflow drive. Do not run argv; drive owns deterministic execution."
                if has_model_inputs
                else "Call workflow drive; drive owns this deterministic argv and its exit status."
            ),
            "forbidden": ["get_goal", "file-polling", "sleep-loop", "empty-command"],
        }
        if completion_command:
            action["completion_command"] = completion_command
            action["completion_schema"] = completion_schema
            action["instruction"] = (
                "Read only read_paths, submit one JSON object matching completion_schema to "
                "completion_command, and follow the returned action. Do not write the formal "
                "domain contract or run its compiler."
            )
        for decorator in self.decorators:
            decorator(project, payload, action)
        issues = payload.get("semantic_input_issues")
        if isinstance(issues, list) and issues:
            action["semantic_input_issues"] = [str(issue) for issue in issues]
            action["instruction"] = (
                "Fix every semantic_input_issue in one JSON object matching completion_schema, "
                "submit it to completion_command once, and follow the returned action. Do not "
                "write the formal contract or run its compiler."
                if completion_command
                else "Complete only input_paths with model-authored semantic decisions. Use "
                "field_contract and fix every semantic_input_issue in one edit, then call "
                "workflow drive. Do not run argv; drive owns deterministic execution."
            )
        return action
