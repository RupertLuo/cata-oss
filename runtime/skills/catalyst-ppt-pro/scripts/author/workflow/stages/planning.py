"""Boundary: PPT Pro Planning lifecycle Stage; owns semantic completion and Storyboard approval orchestration only."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import sys
from typing import Any, Callable

from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.model import Transition


DETERMINISTIC_ACTION_KINDS = frozenset(
    {
        "compile-planning-contract",
        "complete-storyboard-draft",
        "complete-scale-readiness",
    }
)
STAGE_NAME = "planning"
IDEMPOTENT_RECOVERY_KINDS = frozenset()
PROCESS_CATEGORIES = {
    "compile-planning-contract": "conversion",
    "complete-storyboard-draft": "validator",
    "complete-scale-readiness": "validator",
}
RESOURCE_POLICIES = {
    "planning": {
        "resources": {
            "direct-create": [
                "references/scale-readiness-contract.md",
                "references/financial-density-contract.md",
                "references/financial-layout-grammar.md",
            ],
            "full-create": [
                "references/strategist-contract.md",
                "references/deck-storyboard-contract.md",
                "references/scale-readiness-contract.md",
                "references/financial-density-contract.md",
                "references/financial-layout-grammar.md",
            ],
        },
        "project_inputs": [
            "presentation_spec.json",
            "analysis/context_package_report.json",
            "facts.json",
            "evidence_map.json",
            "analysis/planning_semantic_input.json",
        ],
    }
}
STORYBOARD_APPROVAL_OPTION = "确认并制作 (Recommended)"


def default_action_argv(project: Path, engine_entry: Path) -> list[str]:
    return [
        sys.executable,
        str(engine_entry),
        "project",
        "compile-planning-contract",
        str(project),
    ]


def default_action_output_paths(project: Path) -> list[str]:
    return [
        str(project / "deck_plan.json"),
        str(project / "analysis" / "scale_readiness_report.json"),
    ]


@dataclass(frozen=True)
class PlanningDependencies:
    engine_entry: Path
    planning: Any
    storyboard: Any
    write_json: Callable[[Path, object], None]
    read_object: Callable[[Path], dict[str, object] | None]
    sha256: Callable[[Path], str]
    resume_confirmation: Callable[[Path], None]
    pause_confirmation: Callable[[Path], None]
    locked_write: Callable[[Path, object], None]


class PlanningStage:
    def __init__(self, context: WorkflowContext, dependencies: PlanningDependencies) -> None:
        self.context = context
        self.dependencies = dependencies

    def action_contract(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object] | None:
        if payload.get("next_action") != "await-storyboard-approval":
            return None
        self.dependencies.pause_confirmation(project)
        return {
            "kind": "await-storyboard-approval",
            "argv": [],
            "input_paths": [],
            "display_paths": [str(project / "deck_storyboard.md")],
            "output_paths": [str(project / "analysis" / "storyboard_approval_report.json")],
            "boundary": "user-approval",
            "user_input": {
                "tool": "request_user_input",
                "arguments": {
                    "questions": [
                        {
                            "id": "storyboard_approval",
                            "header": "逐页方案",
                            "question": "以上逐页内容方案是否确认，可以开始制作？",
                            "options": [
                                {
                                    "label": STORYBOARD_APPROVAL_OPTION,
                                    "description": "按当前逐页方案继续制作演示文稿。",
                                },
                                {
                                    "label": "调整内容",
                                    "description": "说明需要修改的页面或观点，修改后重新确认。",
                                },
                            ],
                        }
                    ]
                },
            },
            "completion_schema": {
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "type": "object",
                "required": ["user_response", "presented_at", "user_response_received_at"],
                "properties": {
                    "user_response": {"const": STORYBOARD_APPROVAL_OPTION},
                    "presented_at": {"type": "string", "format": "date-time"},
                    "user_response_received_at": {"type": "string", "format": "date-time"},
                },
                "additionalProperties": False,
            },
            "completion_command": [sys.executable, str(self.dependencies.engine_entry), "workflow", str(project), "complete-storyboard-approval", "--completion-json", "<JSON matching completion_schema>"],
            "approval_fingerprint": self.dependencies.storyboard.approval_fingerprint(project),
            "instruction": (
                "Display the complete deck_storyboard.md, then call user_input.tool with "
                "user_input.arguments and wait for the actual answer. Only the approval option "
                "may be submitted to completion_command with the two real timestamps. If the "
                "user chooses adjustment or enters other text, do not approve; revise Planning, "
                "redisplay the affected Storyboard, and ask this QA again. "
                "Code owns approval schema, page roster, hashes, fingerprint, timestamp, "
                "report, and the next workflow drive."
            ),
            "forbidden": ["approval-reuse", "agent-self-approval", "get_goal", "file-polling", "sleep-loop", "empty-command"],
        }

    def repair_failed_input(
        self,
        project: Path,
        kind: str,
        action: dict[str, object],
        failure_fingerprint: str,
        output: object,
        engine_entry: Path,
    ) -> dict[str, object] | None:
        if kind not in {
            "compile-planning-contract",
            "complete-storyboard-draft",
            "complete-scale-readiness",
        }:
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
                "completion_schema": self.dependencies.planning.planning_completion_schema(project),
                "completion_command": [
                    sys.executable,
                    str(engine_entry),
                    "workflow",
                    str(project),
                    "complete-planning",
                    "--completion-json",
                    "<JSON matching completion_schema>",
                ],
            }
        )
        return action

    def advance(self, project: Path) -> Transition | None:
        spec = self.dependencies.read_object(project / "presentation_spec.json")
        if spec is None:
            return None
        route = spec.get("workflow_route")
        if route == "direct-create" and not self._report_passed(
            project / "analysis" / "scale_readiness_report.json"
        ):
            return Transition.complete(planning_action(
                project,
                ready_next_action="compile-planning-contract",
                output_paths=[
                    str(project / "deck_plan.json"),
                    str(project / "design_spec.md"),
                    str(project / "spec_lock.md"),
                    str(project / "analysis" / "scale_readiness_report.json"),
                ],
            ))
        if route == "full-create":
            if not self._draft_ready(project):
                return Transition.complete(planning_action(
                    project,
                    ready_next_action="complete-storyboard-draft",
                    output_paths=[
                        str(project / "deck_plan.json"),
                        str(project / "design_spec.md"),
                        str(project / "spec_lock.md"),
                        str(project / "analysis" / "strategist_decision.json"),
                        str(project / "deck_storyboard.md"),
                        str(project / "analysis" / "storyboard_draft_report.json"),
                        str(project / "analysis" / "scale_readiness_draft_report.json"),
                    ],
                ))
            if not self._report_passed(
                project / "analysis" / "storyboard_approval_report.json"
            ):
                return Transition.complete({
                    "stage": STAGE_NAME,
                    "next_action": "await-storyboard-approval",
                    "argv": [],
                    "output_paths": [
                        str(project / "analysis" / "storyboard_approval_report.json")
                    ],
                })
            if not self._report_passed(
                project / "analysis" / "scale_readiness_report.json"
            ):
                return Transition.complete({
                    "stage": STAGE_NAME,
                    "next_action": "complete-scale-readiness",
                    "argv": [
                        sys.executable,
                        str(self.dependencies.engine_entry),
                        "scale-gate",
                        str(project),
                        "--json",
                    ],
                    "output_paths": [
                        str(project / "analysis" / "scale_readiness_report.json")
                    ],
                })
        return None

    def _report_passed(self, path: Path) -> bool:
        value = self.dependencies.read_object(path)
        return value is not None and value.get("status") == "passed"

    def _draft_ready(self, project: Path) -> bool:
        if not self._report_passed(
            project / "analysis" / "storyboard_draft_report.json"
        ):
            return False
        report = self.dependencies.read_object(
            project / "analysis" / "scale_readiness_draft_report.json"
        )
        semantic = project / "analysis" / "planning_semantic_input.json"
        fingerprints = report.get("source_fingerprints") if isinstance(report, dict) else None
        return bool(
            isinstance(report, dict)
            and report.get("status") == "passed"
            and semantic.is_file()
            and isinstance(fingerprints, dict)
            and fingerprints.get("planning_semantic_input")
            == self.dependencies.sha256(semantic)
        )

    def complete(self, project: Path, completion: dict[str, object]) -> Transition:
        project = project.resolve()
        if not isinstance(completion, dict):
            raise ValueError("Planning completion JSON must be an object")
        self.dependencies.locked_write(
            project / "analysis" / "planning_semantic_input.json",
            completion,
        )
        return Transition.continue_with("drive")

    def approve_storyboard(
        self,
        project: Path,
        completion: dict[str, object],
    ) -> Transition:
        project = project.resolve()
        expected = {"user_response", "presented_at", "user_response_received_at"}
        if not isinstance(completion, dict) or set(completion) != expected:
            raise ValueError(
                "Storyboard approval completion must contain exactly user_response, "
                "presented_at, and user_response_received_at"
            )
        user_response = completion.get("user_response")
        if not isinstance(user_response, str) or not user_response.strip():
            raise ValueError("Storyboard approval user_response must be non-empty")
        storyboard_path = project / "deck_storyboard.md"
        plan = self.dependencies.read_object(project / "deck_plan.json")
        slides = plan.get("slides") if isinstance(plan, dict) else None
        if not storyboard_path.is_file() or not isinstance(slides, list) or not slides:
            raise RuntimeError("Storyboard approval requires the current compiled Storyboard")
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        approval = {
            "schema": self.dependencies.storyboard.APPROVAL_SCHEMA,
            "status": "approved",
            "approved_by": "user",
            "approved_at": now,
            "approval_source": "conversation",
            "user_response": user_response.strip(),
            "user_response_scope": "current-storyboard",
            "user_response_received_at": completion["user_response_received_at"],
            "approved_pages": [f"P{index:02d}" for index in range(1, len(slides) + 1)],
            "storyboard_sha256": self.dependencies.sha256(storyboard_path),
            "approval_fingerprint": self.dependencies.storyboard.approval_fingerprint(project),
            "conversation_presentation": {
                "format": "markdown",
                "storyboard_sha256": self.dependencies.sha256(storyboard_path),
                "presented_at": completion["presented_at"],
            },
        }
        approval_path = project / "analysis" / "storyboard_approval.json"
        report_path = project / "analysis" / "storyboard_approval_report.json"
        self.dependencies.write_json(approval_path, approval)
        report = self.dependencies.storyboard.validate_project(project)
        self.dependencies.write_json(report_path, report)
        if report.get("status") != "passed":
            approval_path.unlink(missing_ok=True)
            raise ValueError(
                "Storyboard approval is invalid: "
                + " | ".join(str(item) for item in report.get("failures", []))
            )
        self.dependencies.resume_confirmation(project)
        return Transition.continue_with("drive")


def configure_runtime(**dependencies: object) -> None:
    globals().update(dependencies)


def planning_action(
    project: Path,
    *,
    ready_next_action: str,
    output_paths: list[str],
) -> dict[str, object]:
    """Return one typed model completion or one synchronous compiler action."""
    semantic_path = project / "analysis" / "planning_semantic_input.json"
    issues = planning_semantic_input_issues(project)
    if issues:
        read_paths = [
            project / "presentation_spec.json",
            project / "analysis" / "context_package_report.json",
            project / "facts.json",
            project / "evidence_map.json",
        ]
        if semantic_path.is_file():
            read_paths.append(semantic_path)
        return {
            "stage": "planning",
            "next_action": "complete-planning",
            "argv": [],
            "read_paths": [str(path) for path in read_paths],
            "input_paths": [],
            "output_paths": output_paths,
            "semantic_input_issues": issues,
            "completion_schema": PLANNING.planning_completion_schema(project),
            "completion_command": [
                sys.executable,
                str(ENGINE_ENTRY),
                "workflow",
                str(project),
                "complete-planning",
                "--completion-json",
                "<JSON matching completion_schema>",
            ],
        }
    return {
        "stage": "planning",
        "next_action": ready_next_action,
        "argv": _project_argv(project, "compile-planning-contract"),
        "read_paths": [str(semantic_path)],
        "input_paths": [],
        "output_paths": output_paths,
        "semantic_input_issues": [],
        "instruction": (
            "Planning semantic input is valid; workflow drive compiles it once and "
            "continues directly to the next domain action."
        ),
    }
