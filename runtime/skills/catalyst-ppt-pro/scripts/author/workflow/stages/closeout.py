"""Boundary: PPT Pro Closeout lifecycle Stage; owns review, repair, receipt-bound delivery, and Closeout recovery only."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any

from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.model import Transition


DETERMINISTIC_ACTION_KINDS = frozenset(
    {
        "prepare-closeout-review",
        "repair-closeout-failure",
        "run-closeout",
        "resume-closeout",
        "recover-deterministic-command",
        "recover-closeout-step",
    }
)
STAGE_NAME = "closeout"
IDEMPOTENT_RECOVERY_KINDS = frozenset(
    {
        "prepare-closeout-review",
        "repair-closeout-failure",
        "run-closeout",
        "resume-closeout",
    }
)
PROCESS_CATEGORIES = {kind: "export" for kind in DETERMINISTIC_ACTION_KINDS}
RESOURCE_POLICIES = {
    "closeout": {
        "resources": {"direct-create": [], "full-create": []},
        "project_inputs": [
            "deck_plan.json",
            "analysis/page-authoring",
            "analysis/renders",
        ],
    }
}


def default_action_argv(project: Path, engine_entry: Path) -> list[str]:
    return [
        sys.executable,
        str(engine_entry),
        "refinement-closeout",
        str(project),
        "--prepare-review",
    ]


def default_action_output_paths(project: Path) -> list[str]:
    return [str(project / "analysis" / "refinement_closeout_report.json")]


@dataclass(frozen=True)
class CloseoutDependencies:
    """Existing PPT authorities injected into Closeout by the facade."""

    schema: str
    engine_entry: Path
    svg_to_pptx_script: Path
    authoring: Any
    visual_review: Any
    refinement_closeout: Any
    geometry_compatibility: Any
    process: Any


class CloseoutStage:
    def __init__(
        self,
        context: WorkflowContext,
        dependencies: CloseoutDependencies,
    ) -> None:
        self.context = context
        self.dependencies = dependencies

    @property
    def store(self):
        return self.context.store

    def recovery_path(self, project: Path) -> Path:
        return project / "analysis" / "workflow-control" / "closeout_step_recovery.json"

    def action_contract(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object] | None:
        """Translate a completed Closeout transition into its frozen delivery action."""
        main_action = payload.get("main_action")
        if not isinstance(main_action, dict):
            return None
        if main_action.get("kind") != "closeout-completed":
            return None
        return {
            "kind": "deliver-completed-pptx",
            "argv": [],
            "read_paths": list(main_action.get("read_paths") or []),
            "input_paths": [],
            "output_paths": [],
            "preview_paths": list(main_action.get("preview_paths") or []),
            "receipt_paths": list(main_action.get("receipt_paths") or []),
            "acceptance_paths": list(main_action.get("acceptance_paths") or []),
            "output": main_action.get("output"),
            "output_sha256": main_action.get("output_sha256"),
            "delivery_status": main_action.get("delivery_status"),
            "delivery_warnings": list(main_action.get("delivery_warnings") or []),
            "boundary": "terminal",
            "instruction": (
                "Deliver the receipt-bound editable PPTX, acceptance evidence, previews, "
                "and disclosed warnings. The workflow is complete; do not exec, drive, "
                "advance, or reread the Skill."
            ),
            "forbidden": [
                "exec",
                "drive",
                "advance",
                "skill-reread",
                "restart",
                "file-polling",
            ],
        }

    def handoff(
        self,
        project: Path,
        value: dict[str, object],
        *,
        main_action: dict[str, object] | None = None,
        max_candidate_slots: int,
    ) -> dict[str, object]:
        blocker = value.get("closeout_blocker")
        if isinstance(blocker, dict):
            return {
                "schema": self.dependencies.schema,
                "status": "blocked",
                "stage": "closeout",
                "next_action": "stop-closeout-hard-blocker",
                "main_action": blocker,
                "dispatches": [],
                "prepared_inputs": [],
                "authoritative_input": None,
                "available_candidate_slots": 0,
                "state": value["state"],
            }
        if main_action is None:
            main_action = self.main_action(project)
        kind = str(main_action.get("kind"))
        if kind == "closeout-completed":
            next_action, status = "deliver-completed-pptx", "completed"
        elif kind.startswith("review-"):
            next_action, status = kind, "review-ready"
        else:
            next_action, status = kind, "ready"
        return {
            "schema": self.dependencies.schema,
            "status": status,
            "stage": "closeout",
            "next_action": next_action,
            "main_action": main_action,
            "dispatches": [],
            "prepared_inputs": [],
            "authoritative_input": None,
            "reused_suffix_pages": value.get("reused_suffix_pages", []),
            "available_candidate_slots": max_candidate_slots,
            "state": value["state"],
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
        return None

    def pending_recovery(self, project: Path) -> dict[str, object] | None:
        path = self.recovery_path(project)
        receipt = self.store.read_object(path)
        if receipt is None or receipt.get("status") == "recovered":
            return None
        if receipt.get("status") == "recovery-running":
            receipt["status"] = "terminal"
            receipt["message"] = "closeout step recovery was interrupted"
            self.store.write_json(path, receipt)
        if receipt.get("status") != "terminal":
            return None
        if receipt.get("failed_step") == "live-execution-fidelity":
            next_action = self.dependencies.refinement_closeout.closeout_failure_next_action(
                "live-execution-fidelity",
                [],
                project=project,
            )
            if next_action.get("kind") == "review-pre-export-receipt":
                report_path = project / "analysis" / "refinement_closeout_report.json"
                report = self.store.read_object(report_path)
                if isinstance(report, dict) and report.get("status") == "failed":
                    report["next_action"] = next_action
                    self.store.write_json(report_path, report)
                    receipt["status"] = "recovered"
                    receipt["superseded_by"] = "review-pre-export-receipt"
                    self.store.write_json(path, receipt)
                    return None
        export_receipt_path = project / "exports" / "current_export_receipt.json"
        export_receipt = self.store.read_object(export_receipt_path)
        editable_draft: dict[str, object] | None = None
        if isinstance(export_receipt, dict) and export_receipt.get("status") == "passed":
            output = export_receipt.get("output")
            raw_path = output.get("path") if isinstance(output, dict) else None
            expected_sha256 = output.get("sha256") if isinstance(output, dict) else None
            if isinstance(raw_path, str) and isinstance(expected_sha256, str):
                candidate = Path(raw_path)
                candidate = candidate if candidate.is_absolute() else project / candidate
                candidate = candidate.resolve()
                try:
                    candidate.relative_to(project.resolve())
                except ValueError:
                    candidate = Path()
                if candidate.is_file() and self.store.sha256(candidate) == expected_sha256:
                    editable_draft = {
                        "output": str(candidate),
                        "output_sha256": expected_sha256,
                        "export_receipt": str(export_receipt_path),
                        "formal_delivery": False,
                        "delivery_status": "closeout-blocked-editable-draft",
                    }
        draft_paths = [str(editable_draft["output"])] if editable_draft else []
        read_paths = [str(path), *([str(export_receipt_path)] if editable_draft else [])]
        return {
            "schema": self.dependencies.schema,
            "status": "failed",
            "stage": "closeout",
            "next_action": "stop-closeout-mechanical-blocker",
            "action": {
                "kind": "stop-closeout-mechanical-blocker",
                "argv": [],
                "read_paths": read_paths,
                "input_paths": [],
                "output_paths": draft_paths,
                "boundary": "terminal",
                "failure_fingerprint": receipt.get("failure_fingerprint"),
                "reason": receipt.get("message"),
                "draft_paths": draft_paths,
                "editable_draft": editable_draft,
                "delivery_status": "closeout-blocked-editable-draft" if editable_draft else "blocked",
                "formal_delivery": False,
                "instruction": (
                    "Report the exact Closeout blocker. If editable_draft is present, deliver "
                    "editable_draft.output as the current receipt-verified editable version, "
                    "clearly labeled as non-final because full Closeout acceptance did not pass."
                ),
            },
        }

    def delivery_warnings(self, project: Path) -> list[dict[str, object]]:
        warnings: list[dict[str, object]] = []
        for path in sorted((project / "analysis" / "page-authoring").glob("P*.repair-cap.json")):
            report = self.store.read_object(path)
            if report is None or report.get("status") != "delivered-with-warning":
                continue
            warnings.append({
                "page": report.get("page"),
                "gate_family": report.get("gate_family") or "page-visual-review",
                "reason": report.get("requested_reason"),
                "failure_fingerprint": report.get("failure_fingerprint"),
                "manual_adjustment_recommended": True,
                "report": str(path),
            })
        return warnings

    def _review_completion_command(self, project: Path, stage: str) -> list[str]:
        return [
            sys.executable,
            str(self.dependencies.engine_entry),
            "workflow",
            str(project),
            "complete-closeout-review",
            stage,
            "--completion-json",
            "<JSON matching completion_schema>",
        ]

    def _pre_export_review_action(self, project: Path) -> dict[str, object]:
        review_paths = [
            project / "analysis" / "visual_diversity_review.json",
            project / "analysis" / "visible_acceptance_report.json",
        ]
        surfaces = [
            project / "analysis" / "renders" / "contact-sheet.png",
            *sorted((project / "analysis" / "renders").glob("P*.png")),
            *review_paths,
        ]
        return {
            "kind": "review-pre-export-surfaces", "argv": [],
            "review_paths": [str(path) for path in review_paths],
            "read_paths": [str(path) for path in surfaces if path.is_file()],
            "input_paths": [], "output_paths": [str(path) for path in review_paths],
            "completion_command": self._review_completion_command(project, "pre-export"),
            "completion_schema": {
                "reviewer": "non-empty reviewer identity",
                "diversity_checks": {name: "passed or failed" for name in self.dependencies.visual_review.REQUIRED_CHECKS},
                "diversity_findings": "array of model-authored finding objects; use [] when none",
                "font_substitutions": "array of blocking visible font substitutions; use [] when none",
                "unresolved_warnings": "array of unresolved hard visible warnings; use [] when none",
                "soft_warnings": "array of disclosed non-blocking visible differences; use [] when none",
                "advisory_warnings": "array of disclosed informational observations; use [] when none",
                "page_reviews": "one object per canonical page with page, density_status, font_status, craft_status, language_naturalness_status, and template_fidelity_status",
            },
            "instruction": (
                "Inspect the current contact sheet and only specifically named full-size pages. "
                "Submit perceptual judgments to completion_command; classify only unresolved hard "
                "issues as unresolved_warnings, and disclose non-blocking observations under "
                "soft_warnings or advisory_warnings. For Chinese pages reject avoidable English "
                "metric prose and formulaic abstract wording; for structured templates confirm "
                "the blank content area retains the same composition ambition as an untemplated "
                "page. The compiler owns status, timestamp, page roster, render paths/hashes, and "
                "report binding. Do not write the review JSON files directly."
            ),
        }

    def main_action(self, project: Path) -> dict[str, object]:
        project = project.resolve()
        self.dependencies.authoring.require_no_terminal_deterministic_failure(
            project,
            "route closeout",
        )
        command = [
            sys.executable,
            str(self.dependencies.engine_entry),
            "refinement-closeout",
            str(project),
        ]
        report_path = project / "analysis" / "refinement_closeout_report.json"
        report = self.store.read_object(report_path)
        if report is None:
            return {"kind": "prepare-closeout-review", "argv": [*command, "--prepare-review"], "output_path": str(report_path)}
        if report.get("status") == "quality-blocked":
            blocker = report.get("quality_blocker")
            blocker = blocker if isinstance(blocker, dict) else {}
            return {
                "kind": "stop-closeout-quality-blocker",
                "argv": [],
                "read_paths": [str(report_path)],
                "input_paths": [],
                "output_paths": [],
                "boundary": "terminal",
                "page": blocker.get("page"),
                "failure_fingerprint": blocker.get("failure_fingerprint"),
                "reason": blocker.get("reason"),
                "delivery_status": "quality-blocked",
                "formal_delivery": False,
                "instruction": (
                    "Report the exact Closeout blocker and preserve the project for repair. "
                    "Do not export or deliver any PPTX until the normal quality gates pass."
                ),
            }
        if report.get("status") in {"passed", "completed-with-warnings"}:
            delivery_warnings = [
                *(report.get("delivery_warnings", []) if isinstance(report.get("delivery_warnings"), list) else []),
                *self.delivery_warnings(project),
            ]
            export_receipt_path = project / "exports" / "current_export_receipt.json"
            export_receipt = self.store.read_object(export_receipt_path)
            export = self.dependencies.refinement_closeout.receipt_bound_export_path(project)
            output_sha256 = None
            if export is not None and export.is_file() and isinstance(export_receipt, dict) and export_receipt.get("status") == "passed":
                evidence = export_receipt.get("output")
                if isinstance(evidence, dict):
                    expected = evidence.get("sha256")
                    if isinstance(expected, str) and expected == self.store.sha256(export):
                        output_sha256 = expected
                    else:
                        export = None
            preview_paths = [str(path) for path in (
                project / "analysis" / "export-renders" / "contact-sheet.png",
                project / "analysis" / "renders" / "contact-sheet.png",
            ) if path.is_file()]
            receipt_paths = [str(path) for path in (
                export_receipt_path,
                project / "exports" / "generation_route_proof.json",
                *sorted((project / "analysis" / "refinement-closeout").glob("*.json")),
            ) if path.is_file()]
            acceptance_paths = [str(path) for path in (
                project / "analysis" / "visible_acceptance_report.json",
                project / "analysis" / "export_visible_acceptance_report.json",
                project / "analysis" / "export_visible_acceptance_gate_report.json",
            ) if path.is_file()]
            return {
                "kind": "closeout-completed", "argv": [], "output_path": str(report_path),
                "output": str(export) if export is not None else report.get("output"),
                "output_sha256": output_sha256,
                "read_paths": [str(report_path), *receipt_paths, *acceptance_paths],
                "preview_paths": preview_paths, "receipt_paths": receipt_paths,
                "acceptance_paths": acceptance_paths,
                "delivery_status": "completed-with-warnings" if delivery_warnings else report.get("status"),
                "delivery_warnings": delivery_warnings,
            }
        if report.get("status") == "failed":
            next_action = report.get("next_action")
            if isinstance(next_action, dict) and str(next_action.get("reason") or "").strip():
                if next_action.get("kind") == "review-pre-export-receipt":
                    review_paths = [
                        project / "analysis" / "visual_diversity_review.json",
                        project / "analysis" / "visible_acceptance_report.json",
                    ]
                    if all(
                        isinstance(payload := self.store.read_object(path), dict)
                        and payload.get("status") == "passed"
                        for path in review_paths
                    ):
                        return {
                            "kind": "run-closeout",
                            "argv": command,
                            "output_path": str(report_path),
                        }
                    return self._pre_export_review_action(project)
                if next_action.get("kind") == "repair-closeout-step":
                    return {
                        "kind": "recover-closeout-step", "page": None,
                        "reason": next_action.get("reason"),
                        "failed_step": next_action.get("failed_step") or report.get("failed_step"),
                        "argv": [sys.executable, str(self.dependencies.engine_entry), "workflow", str(project), "recover-closeout-step"],
                        "output_path": str(report_path),
                    }
                return {
                    "kind": "repair-closeout-failure", "page": next_action.get("page"),
                    "reason": next_action.get("reason"),
                    "failed_step": next_action.get("failed_step") or report.get("failed_step"),
                    "targets": list(next_action.get("targets") or []),
                    "argv": [sys.executable, str(self.dependencies.engine_entry), "workflow", str(project), "repair-closeout-page"],
                    "output_path": str(report_path),
                }
        if report.get("status") == "repair-in-progress":
            return {"kind": "prepare-closeout-review", "argv": [*command, "--prepare-review"], "output_path": str(report_path)}
        mode = str(report.get("mode") or "closeout")
        if report.get("status") == "review-ready":
            if mode == "prepare-review":
                review_paths = [project / "analysis" / "visual_diversity_review.json", project / "analysis" / "visible_acceptance_report.json"]
                if any((payload := self.store.read_object(path)) is None or payload.get("status") == "pending" for path in review_paths):
                    return self._pre_export_review_action(project)
                return {"kind": "run-closeout", "argv": command, "output_path": str(report_path)}
            if report.get("review_stage") == "post-export-office-sample":
                review_path = project / "analysis" / "export_visible_acceptance_report.json"
                review = self.store.read_object(review_path)
                if review is None or review.get("status") == "pending":
                    render_root = project / "analysis" / "export-renders"
                    surfaces = [render_root / "contact-sheet.png", *sorted(render_root.glob("P*.png")), review_path]
                    return {
                        "kind": "review-post-export-office-sample", "argv": [],
                        "review_paths": [str(review_path)],
                        "read_paths": [str(path) for path in surfaces if path.is_file()],
                        "input_paths": [], "output_paths": [str(review_path)],
                        "completion_command": self._review_completion_command(project, "post-export"),
                        "completion_schema": {
                            "reviewer": "non-empty reviewer identity",
                            "unresolved_hard_issues": "array of material export blockers; use [] when none",
                            "soft_warnings": "array of non-blocking visible export differences; use [] when none",
                            "page_reviews": "one object per canonical sample page with page, visual_fidelity_status, geometry_status, and text_status",
                        },
                        "instruction": (
                            "Inspect only the receipt-bound exported PPTX contact sheet and sample pages. "
                            "Submit perceptual judgments to completion_command; the compiler owns status, "
                            "timestamp, PPTX/export receipt identity, page roster, and render paths/hashes. "
                            "Do not write the review JSON files directly."
                        ),
                    }
                return {"kind": "resume-closeout", "argv": command, "output_path": str(report_path)}
        retry = [*command, "--prepare-review"] if mode == "prepare-review" else command
        return {"kind": "resume-closeout", "argv": retry, "output_path": str(report_path)}

    @staticmethod
    def _text_array(value: object, label: str) -> list[str]:
        if not isinstance(value, list) or any(not isinstance(item, str) or not item.strip() for item in value):
            raise RuntimeError(f"{label} must be an array of non-empty strings")
        return [item.strip() for item in value]

    @staticmethod
    def _bind_pages(prepared_pages: object, page_reviews: object, *, fields: tuple[str, ...], template_required: bool = False) -> tuple[list[dict[str, object]], bool]:
        if not isinstance(prepared_pages, list) or not isinstance(page_reviews, list):
            raise RuntimeError("closeout page reviews must be arrays")
        prepared_roster = [str(item.get("page")) if isinstance(item, dict) else "" for item in prepared_pages]
        review_roster = [str(item.get("page")) if isinstance(item, dict) else "" for item in page_reviews]
        if review_roster != prepared_roster or any(not page for page in prepared_roster):
            raise RuntimeError("closeout page review roster must exactly match the current review surface")
        bound: list[dict[str, object]] = []
        all_passed = True
        expected_keys = {"page", *fields}
        for prepared, judgment in zip(prepared_pages, page_reviews, strict=True):
            if not isinstance(prepared, dict) or not isinstance(judgment, dict):
                raise RuntimeError("closeout page review entries must be objects")
            if set(judgment) != expected_keys:
                raise RuntimeError(f"closeout page review {judgment.get('page')} must contain exactly " + ", ".join(sorted(expected_keys)))
            item = dict(prepared)
            for field in fields:
                value = judgment.get(field)
                allowed = {"passed", "failed"}
                if field == "template_fidelity_status" and not template_required:
                    allowed = {"not-applicable"}
                if value not in allowed:
                    raise RuntimeError(f"closeout page review {judgment.get('page')} {field} is invalid")
                item[field] = value
                expected = "not-applicable" if field == "template_fidelity_status" and not template_required else "passed"
                all_passed = all_passed and value == expected
            bound.append(item)
        return bound, all_passed

    def complete_review(self, project: Path, stage: str, completion: dict[str, object]) -> Transition:
        project = project.resolve()
        self.dependencies.authoring.require_no_terminal_deterministic_failure(
            project,
            "complete closeout review",
        )
        if not isinstance(completion, dict):
            raise RuntimeError("closeout review completion must be an object")
        reviewer = completion.get("reviewer")
        if not isinstance(reviewer, str) or not reviewer.strip():
            raise RuntimeError("closeout review reviewer must be non-empty text")
        completed_at = datetime.now().astimezone().isoformat(timespec="seconds")
        if stage == "pre-export":
            required = {"reviewer", "diversity_checks", "diversity_findings", "font_substitutions", "unresolved_warnings", "page_reviews"}
            allowed = {*required, "soft_warnings", "advisory_warnings"}
            if not required.issubset(completion) or not set(completion).issubset(allowed):
                raise RuntimeError(
                    "pre-export closeout completion must contain required fields "
                    + ", ".join(sorted(required))
                    + " and only optional fields soft_warnings, advisory_warnings"
                )
            checks = completion["diversity_checks"]
            check_names = set(self.dependencies.visual_review.REQUIRED_CHECKS)
            if not isinstance(checks, dict) or set(checks) != check_names:
                raise RuntimeError("pre-export diversity_checks must contain the exact required checks")
            if any(value not in {"passed", "failed"} for value in checks.values()):
                raise RuntimeError("pre-export diversity check status is invalid")
            findings = completion["diversity_findings"]
            if not isinstance(findings, list) or any(not isinstance(item, dict) for item in findings):
                raise RuntimeError("pre-export diversity_findings must be an array of objects")
            font_substitutions = self._text_array(completion["font_substitutions"], "pre-export font_substitutions")
            unresolved_warnings = self._text_array(completion["unresolved_warnings"], "pre-export unresolved_warnings")
            soft_warnings = self._text_array(completion.get("soft_warnings", []), "pre-export soft_warnings")
            advisory_warnings = self._text_array(completion.get("advisory_warnings", []), "pre-export advisory_warnings")
            visual_path = project / "analysis" / "visual_diversity_review.json"
            visible_path = project / "analysis" / "visible_acceptance_report.json"
            visual = self.dependencies.visual_review.prepare_review(project, visual_path)
            visible = self.dependencies.visual_review.prepare_visible_acceptance(
                project,
                visible_path,
            )
            readiness = self.store.read_object(project / "analysis" / "scale_readiness_report.json")
            template = readiness.get("template") if isinstance(readiness, dict) else None
            template_required = bool(isinstance(template, dict) and template.get("required"))
            pages, pages_passed = self._bind_pages(visible.get("pages"), completion["page_reviews"], fields=("density_status", "font_status", "craft_status", "language_naturalness_status", "template_fidelity_status"), template_required=template_required)
            findings_resolved = all(
                item.get("status")
                in self.dependencies.visual_review.FINDING_STATUS_VALUES
                for item in findings
            )
            visual.update({"status": "passed" if all(value == "passed" for value in checks.values()) and findings_resolved else "failed", "reviewer": reviewer.strip(), "completed_at": completed_at, "checks": checks, "findings": findings})
            visible.update({"status": "passed" if pages_passed and not font_substitutions and not unresolved_warnings else "failed", "reviewer": reviewer.strip(), "completed_at": completed_at, "font_substitutions": font_substitutions, "unresolved_warnings": unresolved_warnings, "soft_warnings": soft_warnings, "advisory_warnings": advisory_warnings, "pages": pages})
            self.store.write_json(visual_path, visual)
            self.store.write_json(visible_path, visible)
        elif stage == "post-export":
            required = {"reviewer", "unresolved_hard_issues", "soft_warnings", "page_reviews"}
            if set(completion) != required:
                raise RuntimeError("post-export closeout completion must contain exactly " + ", ".join(sorted(required)))
            hard_issues = self._text_array(completion["unresolved_hard_issues"], "post-export unresolved_hard_issues")
            soft_warnings = self._text_array(completion["soft_warnings"], "post-export soft_warnings")
            review_path = project / "analysis" / "export_visible_acceptance_report.json"
            review = self.dependencies.visual_review.prepare_export_visible_acceptance(
                project,
                review_path,
            )
            pages, pages_passed = self._bind_pages(review.get("pages"), completion["page_reviews"], fields=("visual_fidelity_status", "geometry_status", "text_status"))
            review.update({"status": "passed" if pages_passed and not hard_issues else "failed", "reviewer": reviewer.strip(), "completed_at": completed_at, "unresolved_hard_issues": hard_issues, "soft_warnings": soft_warnings, "pages": pages})
            self.store.write_json(review_path, review)
        else:
            raise RuntimeError("closeout review stage must be pre-export or post-export")
        return Transition.continue_with("drive")

    @staticmethod
    def failure_identity(page: str, failed_step: object, reason: str, targets: list[object]) -> tuple[str, list[str]]:
        def normalized(value: object) -> object:
            if isinstance(value, str):
                return " ".join(value.split())
            if isinstance(value, list):
                return [normalized(item) for item in value]
            if isinstance(value, dict):
                return {str(key): normalized(item) for key, item in sorted(value.items(), key=lambda pair: str(pair[0]))}
            return value
        identities: list[dict[str, object]] = []
        for raw in targets:
            if not isinstance(raw, dict):
                continue
            identity = {key: normalized(raw[key]) for key in ("id", "code", "kind", "role", "slot", "element", "expected", "actual", "minimum", "minimum_median", "target") if key in raw}
            if not identity:
                identity["message"] = normalized(raw.get("message") or reason)
            if identity not in identities:
                identities.append(identity)
        if not identities:
            identities.append({"reason": normalized(reason)})
        identities.sort(key=lambda item: json.dumps(item, ensure_ascii=False, sort_keys=True))
        prefix = {"page": page, "failed_step": normalized(failed_step or "closeout")}
        target_fingerprints = [hashlib.sha256(json.dumps({**prefix, "target": identity}, ensure_ascii=False, sort_keys=True).encode()).hexdigest() for identity in identities]
        failure_fingerprint = hashlib.sha256(json.dumps({**prefix, "target_families": identities}, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        return failure_fingerprint, target_fingerprints

    def repair_page(self, project: Path) -> dict[str, object]:
        project = project.resolve()
        self.dependencies.authoring.require_no_terminal_deterministic_failure(
            project,
            "repair closeout page",
        )
        report_path = project / "analysis" / "refinement_closeout_report.json"
        report = self.store.read_object(report_path)
        if report is None:
            raise RuntimeError("closeout repair requires refinement_closeout_report.json")
        if report.get("status") == "repair-in-progress":
            context = report.get("repair_context")
            if not isinstance(context, dict):
                raise RuntimeError("closeout repair-in-progress report has no repair context")
            return {"schema": self.dependencies.schema, "status": "repair-in-progress", "page": context.get("page"), "existing": True}
        if report.get("status") != "failed":
            raise RuntimeError("closeout repair requires a failed closeout report")
        next_action = report.get("next_action")
        page = next_action.get("page") if isinstance(next_action, dict) else None
        reason = next_action.get("reason") if isinstance(next_action, dict) else None
        targets = list(next_action.get("targets") or []) if isinstance(next_action, dict) else []
        failed_step = (next_action.get("failed_step") or report.get("failed_step")) if isinstance(next_action, dict) else report.get("failed_step")
        if not isinstance(page, str) or re.fullmatch(r"P\d{2,3}", page) is None:
            raise RuntimeError("closeout repair has no structured page target")
        if not isinstance(reason, str) or not reason.strip():
            raise RuntimeError("closeout repair has no structured repair reason")
        failure_fingerprint, target_fingerprints = self.failure_identity(page, failed_step, reason, targets)
        state = self.store.load_state(project, create=True)
        assert state is not None
        repairs = state.setdefault("quality_repair_fingerprints", {})
        if not isinstance(repairs, dict):
            raise RuntimeError("workflow quality repair ledger is invalid")
        repair_kind = next_action.get("kind") if isinstance(next_action, dict) else None
        failure_family = next_action.get("failure_family") if isinstance(next_action, dict) else None
        if repair_kind == "repair-export-geometry":
            family = str(failure_family or "export-geometry-compatibility-v1")
            family_key = f"closeout-family:{page}:{family}"
            if int(repairs.get(family_key) or 0) >= 1:
                export = self.dependencies.refinement_closeout.receipt_bound_export_path(project)
                if export is not None and export.is_file():
                    warning = (
                        f"{page}: deterministic Office export-geometry compatibility "
                        f"repair was already consumed; manual adjustment may remain: {reason.strip()}"
                    )
                    delivery_warnings = report.setdefault("delivery_warnings", [])
                    if not isinstance(delivery_warnings, list):
                        delivery_warnings = []
                        report["delivery_warnings"] = delivery_warnings
                    if warning not in delivery_warnings:
                        delivery_warnings.append(warning)
                    report["status"] = "completed-with-warnings"
                    report["output"] = str(export)
                    report.pop("next_action", None)
                    report.pop("repair_context", None)
                    self.store.write_json(report_path, report)
                    state["updated_at_ns"] = time.time_ns()
                    self.store.write_json(self.store.state_path(project), state)
                    return {
                        "schema": self.dependencies.schema,
                        "status": "completed-with-warnings",
                        "page": page,
                        "repair_mode": "deterministic-export-geometry",
                        "warning": warning,
                        "output": str(export),
                    }
                blocker = {
                    "page": page,
                    "reason": reason.strip(),
                    "failed_step": failed_step,
                    "failure_fingerprint": failure_fingerprint,
                    "failure_family": family,
                    "targets": targets,
                }
                report["status"] = "quality-blocked"
                report["quality_blocker"] = blocker
                report.pop("next_action", None)
                report.pop("repair_context", None)
                self.store.write_json(report_path, report)
                state["closeout_quality_blocker"] = blocker
                state["updated_at_ns"] = time.time_ns()
                self.store.write_json(self.store.state_path(project), state)
                return {
                    "schema": self.dependencies.schema,
                    "status": "quality-blocked",
                    "page": page,
                    "repair_mode": "deterministic-export-geometry",
                    "failure_family": family,
                }
            enabled = self.dependencies.geometry_compatibility.enable_project_page(
                project,
                page,
                reason.strip(),
            )
            repairs[family_key] = 1
            state["updated_at_ns"] = time.time_ns()
            self.store.write_json(self.store.state_path(project), state)
            repair_context = {
                "page": page,
                "reason": reason.strip(),
                "targets": targets,
                "failure_fingerprint": failure_fingerprint,
                "failure_family": family,
                "failed_step": failed_step,
                "repair_mode": "deterministic-export-geometry",
                "compatibility_receipt": enabled.get("receipt"),
                "started_at": datetime.now().astimezone().isoformat(timespec="seconds"),
            }
            report["status"] = "repair-in-progress"
            report["repair_context"] = repair_context
            report.pop("next_action", None)
            self.store.write_json(report_path, report)
            return {
                "schema": self.dependencies.schema,
                "status": "repair-in-progress",
                **repair_context,
            }
        ledger_keys = [f"closeout-target:{item}" for item in target_fingerprints]
        if any(int(repairs.get(key) or 0) >= 1 for key in ledger_keys):
            blocker = {"page": page, "reason": reason.strip(), "failed_step": failed_step, "failure_fingerprint": failure_fingerprint, "target_fingerprints": target_fingerprints, "targets": targets}
            report["status"] = "quality-blocked"
            report["quality_blocker"] = blocker
            report.pop("next_action", None)
            self.store.write_json(report_path, report)
            state["closeout_quality_blocker"] = blocker
            state["updated_at_ns"] = time.time_ns()
            self.store.write_json(self.store.state_path(project), state)
            return {"schema": self.dependencies.schema, "status": "quality-blocked", "page": page, "failure_fingerprint": failure_fingerprint, "targets": targets}
        reopened = self.dependencies.authoring.reopen(
            project,
            page,
            cascade=True,
            repair_reason=reason.strip(),
        )
        for key in ledger_keys:
            repairs[key] = 1
        state["updated_at_ns"] = time.time_ns()
        self.store.write_json(self.store.state_path(project), state)
        repair_context = {"page": page, "reason": reason.strip(), "targets": targets, "failure_fingerprint": failure_fingerprint, "failed_step": failed_step, "started_at": datetime.now().astimezone().isoformat(timespec="seconds"), "reopen_result": reopened}
        report["status"] = "repair-in-progress"
        report["repair_context"] = repair_context
        report.pop("next_action", None)
        self.store.write_json(report_path, report)
        return {"schema": self.dependencies.schema, "status": "repair-in-progress", **repair_context}

    def recover_step(self, project: Path) -> Transition:
        project = project.resolve()
        self.dependencies.authoring.require_no_terminal_deterministic_failure(
            project,
            "recover closeout step",
        )
        report_path = project / "analysis" / "refinement_closeout_report.json"
        report = self.store.read_object(report_path)
        if report is None or report.get("status") != "failed":
            raise RuntimeError("closeout step recovery requires a failed report")
        next_action = report.get("next_action")
        if not isinstance(next_action, dict) or next_action.get("kind") != "repair-closeout-step":
            raise RuntimeError("closeout step recovery cannot repair a page failure")
        label = str(next_action.get("failed_step") or report.get("failed_step") or "")
        output_value = report.get("output")
        output = Path(str(output_value)).resolve() if output_value else None
        closeout = self.dependencies.refinement_closeout
        steps = closeout.build_prepare_review_steps(project) if report.get("mode") == "prepare-review" else closeout.build_steps(project, output)
        command = next((argv for step, argv in steps if step == label), None)
        if command is None:
            raise RuntimeError(f"closeout failed step is unknown: {label}")
        inputs, _outputs = closeout.step_paths(label, project, output)
        current_input = closeout.content_tree_fingerprint(inputs)
        current_command = closeout.command_fingerprint(command)
        failure_fingerprint = hashlib.sha256(json.dumps({"label": label, "input": report.get("failed_input_fingerprint"), "command": report.get("failed_command_fingerprint")}, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        receipt_path = self.recovery_path(project)
        prior = self.store.read_object(receipt_path)
        if prior is not None and prior.get("failure_fingerprint") == failure_fingerprint:
            if prior.get("status") == "terminal":
                terminal = self.pending_recovery(project)
                assert terminal is not None
                return Transition.complete(terminal)
            prior["status"] = "terminal"
            prior["message"] = "closeout mechanical recovery limit exhausted"
            self.store.write_json(receipt_path, prior)
            terminal = self.pending_recovery(project)
            assert terminal is not None
            return Transition.complete(terminal)
        receipt = {"schema": "catalyst.ppt-closeout-step-recovery.v1", "status": "recovery-running", "failed_step": label, "failure_fingerprint": failure_fingerprint, "attempts": 1}
        if current_input != report.get("failed_input_fingerprint") or current_command != report.get("failed_command_fingerprint"):
            receipt["status"] = "terminal"
            receipt["message"] = "closeout recovery input or command fingerprint changed"
            self.store.write_json(receipt_path, receipt)
            terminal = self.pending_recovery(project)
            assert terminal is not None
            return Transition.complete(terminal)
        self.store.write_json(receipt_path, receipt)
        retry_argv = [
            sys.executable,
            str(self.dependencies.engine_entry),
            "refinement-closeout",
            str(project),
        ]
        if report.get("mode") == "prepare-review":
            retry_argv.append("--prepare-review")
        elif output is not None:
            retry_argv.extend(["--output", str(output)])
        try:
            process = self.dependencies.process.run(retry_argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", check=False, category="export", label=f"closeout-recovery-{label}", receipt_dir=project / "analysis" / "process-timeouts")
        except self.dependencies.process.ProcessDeadlineExceeded as exc:
            process = subprocess.CompletedProcess(retry_argv, 124, str(exc), None)
        receipt["returncode"] = process.returncode
        receipt["message"] = " ".join(process.stdout.strip().split())[-2000:]
        if process.returncode != 0:
            if label in closeout.OPTIONAL_MECHANICAL_WARNING_STEPS:
                _inputs, outputs = closeout.step_paths(label, project, output)
                closeout.atomic_write_json(closeout.receipt_path(project, label), {"schema": closeout.RECEIPT_SCHEMA, "status": "warning-passed", "label": label, "command": list(command), "command_fingerprint": current_command, "input_fingerprint": current_input, "output_fingerprint": closeout.content_tree_fingerprint(outputs), "warning": receipt["message"], "completed_at": datetime.now().astimezone().isoformat(timespec="seconds")})
                receipt["status"] = "recovered"
                receipt["delivery_warning"] = True
                self.store.write_json(receipt_path, receipt)
                try:
                    self.dependencies.process.run(retry_argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", check=False, category="export", label="closeout-warning-continuation", receipt_dir=project / "analysis" / "process-timeouts")
                except self.dependencies.process.ProcessDeadlineExceeded as exc:
                    receipt["status"] = "terminal"
                    receipt["message"] = str(exc)
                    self.store.write_json(receipt_path, receipt)
                    terminal = self.pending_recovery(project)
                    assert terminal is not None
                    return Transition.complete(terminal)
                return Transition.continue_with("drive")
            receipt["status"] = "terminal"
            self.store.write_json(receipt_path, receipt)
            terminal = self.pending_recovery(project)
            assert terminal is not None
            return Transition.complete(terminal)
        receipt["status"] = "recovered"
        self.store.write_json(receipt_path, receipt)
        return Transition.continue_with("drive")
