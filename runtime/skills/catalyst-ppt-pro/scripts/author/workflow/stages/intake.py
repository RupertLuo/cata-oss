"""Boundary: PPT Pro Intake lifecycle Stage; owns template-profile and fallback-approval completions only."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sys
from typing import Any, Callable

from scripts.author.workflow.context import WorkflowContext
from scripts.author.workflow.model import Transition


CREATE_RECOMMENDATION_FIELDS = {
    "scenario",
    "core_request",
    "material_policy",
    "length",
    "consumption_mode",
    "information_density",
    "template_adherence",
    "visual_style",
    "image_policy",
}
STAGE_NAME = "intake"
MODEL_CREATE_RECOMMENDATION_FIELDS = (
    CREATE_RECOMMENDATION_FIELDS - {"template_adherence"}
)
DETERMINISTIC_ACTION_KINDS = frozenset(
    {
        "compile-create-contract",
        "install-template-frame-pack",
        "prepare-template-capability",
        "prepare-template-profile-input",
    }
)
IDEMPOTENT_RECOVERY_KINDS = frozenset()
PROCESS_CATEGORIES = {
    "compile-create-contract": "conversion",
    "install-template-frame-pack": "conversion",
    "prepare-template-capability": "validator",
    "prepare-template-profile-input": "validator",
}
RESOURCE_POLICIES = {
    "intake": {
        "resources": {
            "direct-create": [],
            "full-create": [
                "references/intake-guidance-contract.md",
                "references/preference-confirmation-contract.md",
            ],
        },
        "project_inputs": ["analysis/create_contract.json"],
    },
    "template": {
        "resources": {"direct-create": [], "full-create": []},
        "project_inputs": ["presentation_spec.json", "analysis/create_contract.json"],
    },
}


def workflow_route(project: Path) -> str:
    for path in (
        project / "presentation_spec.json",
        project / "analysis" / "create_contract.json",
    ):
        payload = read_object(path)
        route = payload.get("workflow_route") if payload is not None else None
        if route in {"direct-create", "full-create"}:
            return str(route)
    raise RuntimeError("cannot determine workflow route from project contracts")


def timing_enabled(project: Path) -> bool:
    return workflow_route(project) in {"direct-create", "full-create"}


def default_action_output_paths(project: Path) -> list[str]:
    return [str(project / "analysis" / "create_contract_receipt.json")]


def nonempty_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _lexical_enum(value: object, separator: str = "-") -> str:
    text = str(value or "").strip().casefold()
    return separator.join(part for part in re.split(r"[\s_-]+", text) if part)


def _timestamp_with_timezone(value: object) -> bool:
    if not nonempty_text(value):
        return False
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def _structured_template_required(spec: dict[str, object]) -> bool:
    return spec.get("template_adherence") in {"strict", "brand-recompose"}


def _canonical_template_capability_issues(project: Path) -> list[str]:
    manifest_path = project / "template_source/template_manifest.json"
    manifest = read_object(manifest_path)
    if manifest is None:
        return [f"template capability manifest is missing: {manifest_path}"]
    prototypes = manifest.get("prototypes")
    if not isinstance(prototypes, list) or not prototypes:
        return ["template capability manifest has no selectable prototypes"]
    issues: list[str] = []
    seen: set[str] = set()
    for index, item in enumerate(prototypes):
        if not isinstance(item, dict):
            issues.append(f"template.prototypes[{index}]: must be an object")
            continue
        identifier = item.get("id")
        if not nonempty_text(identifier):
            issues.append(f"template.prototypes[{index}].id: required non-empty text")
            continue
        identifier = str(identifier)
        if identifier in seen:
            issues.append(f"template.prototypes[{index}].id: duplicate value {identifier!r}")
        seen.add(identifier)
        source_slide = item.get("source_slide")
        has_source_slide = isinstance(source_slide, int) and source_slide > 0
        has_layout = nonempty_text(item.get("layout")) and nonempty_text(item.get("master"))
        if not has_source_slide and not has_layout:
            issues.append(
                f"template.prototypes[{index}]: requires source_slide or canonical master/layout"
            )
    return issues


@dataclass(frozen=True)
class IntakeDependencies:
    engine_entry: Path
    template_profile: Any
    project_manager_factory: Callable[[], Any]
    read_object: Callable[[Path], dict[str, object] | None]
    template_action: Callable[[Path, dict[str, object]], dict[str, object] | None]
    locked_apply_fallback: Callable[[Path, dict[str, object]], None]


class IntakeStage:
    def __init__(self, context: WorkflowContext, dependencies: IntakeDependencies) -> None:
        self.context = context
        self.dependencies = dependencies

    def action_contract(
        self,
        project: Path,
        payload: dict[str, object],
    ) -> dict[str, object] | None:
        if payload.get("next_action") != "await-template-style-fallback-approval":
            return None
        fingerprint = payload.get("approval_fingerprint")
        if not isinstance(fingerprint, str) or re.fullmatch(r"[0-9a-f]{64}", fingerprint) is None:
            raise RuntimeError("template style fallback approval fingerprint is missing")
        return {
            "kind": "await-template-style-fallback-approval",
            "argv": [],
            "read_paths": list(payload.get("read_paths") or []),
            "input_paths": [],
            "output_paths": [str(project / "analysis" / "template_style_fallback_approval.json")],
            "semantic_input_issues": list(payload.get("semantic_input_issues") or []),
            "boundary": "user-approval",
            "approval_fingerprint": fingerprint,
            "completion_schema": {
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "type": "object",
                "required": ["user_response", "presented_at", "user_response_received_at", "approval_fingerprint"],
                "properties": {
                    "user_response": {"type": "string", "minLength": 1},
                    "presented_at": {"type": "string", "format": "date-time"},
                    "user_response_received_at": {"type": "string", "format": "date-time"},
                    "approval_fingerprint": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
                },
                "additionalProperties": False,
            },
            "completion_command": [sys.executable, str(self.dependencies.engine_entry), "workflow", str(project), "complete-template-style-fallback", "--completion-json", "<JSON matching completion_schema>"],
            "instruction": (
                "Present the exact native-template compatibility issues and ask whether "
                "the user explicitly approves a style-only visual-reference fallback. "
                "Only after a new affirmative user turn, echo the supplied approval "
                "fingerprint and timestamps to completion_command. The compiler then "
                "rebinds the canonical Create artifacts and resumes the same project."
            ),
            "forbidden": ["agent-self-approval", "silent-downgrade", "approval-reuse", "spec-direct-edit", "project-rebuild"],
        }

    def decorate_action(
        self,
        project: Path,
        payload: dict[str, object],
        action: dict[str, object],
    ) -> None:
        if payload.get("stage") != STAGE_NAME:
            return
        create_contract = self.dependencies.read_object(
            project / "analysis" / "create_contract.json"
        )
        field_contract = (
            create_contract.get("field_contract")
            if isinstance(create_contract, dict)
            else None
        )
        if isinstance(field_contract, dict):
            action["field_contract"] = field_contract

    def advance(self, project: Path) -> Transition | None:
        contract_path = project / "analysis" / "create_contract.json"
        if contract_path.is_file() and not (
            project / "analysis" / "create_contract_receipt.json"
        ).is_file():
            issues = create_contract_semantic_input_issues(project)
            ready = not issues
            return Transition.complete({
                "stage": STAGE_NAME,
                "next_action": "compile-create-contract",
                "command": f"project compile-create-contract {project}",
                "read_paths": [str(contract_path)] if ready else [],
                "input_paths": [] if ready else [str(contract_path)],
                "semantic_input_issues": [] if ready else issues,
                "argv": [
                    sys.executable,
                    str(self.dependencies.engine_entry),
                    "project",
                    "compile-create-contract",
                    str(project),
                ],
            })
        spec = self.dependencies.read_object(project / "presentation_spec.json")
        if spec is None:
            return Transition.complete(
                {"stage": STAGE_NAME, "next_action": "create-contract-missing"}
            )
        action = template_pre_authoring_action(project, spec)
        return Transition.complete(action) if action is not None else None

    def repair_failed_input(
        self,
        project: Path,
        kind: str,
        action: dict[str, object],
        failure_fingerprint: str,
        output: object,
        engine_entry: Path,
    ) -> dict[str, object] | None:
        if kind != "compile-create-contract":
            return None
        action.update(
            {
                "kind": "repair-compile-create-contract-input",
                "argv": [],
                "boundary": "model-input",
                "failure_fingerprint": failure_fingerprint,
                "semantic_input_issues": [
                    f"{kind}: compiler or quality gate rejected the current semantic input: {output}"
                ],
                "input_paths": list(action.get("read_paths") or []),
            }
        )
        return action

    def complete_template_profile(
        self,
        project: Path,
        completion: dict[str, object],
    ) -> Transition:
        project = project.resolve()
        if not isinstance(completion, dict):
            raise ValueError("Template profile completion JSON must be an object")
        self.dependencies.template_profile.compile_profile(project, completion)
        return Transition.continue_with("drive")

    def complete_template_fallback(
        self,
        project: Path,
        completion: dict[str, object],
    ) -> Transition:
        project = project.resolve()
        expected = {
            "user_response",
            "presented_at",
            "user_response_received_at",
            "approval_fingerprint",
        }
        if not isinstance(completion, dict) or set(completion) != expected:
            raise ValueError("template style fallback completion has an invalid field contract")
        response = completion.get("user_response")
        if not isinstance(response, str) or not response.strip():
            raise ValueError("template style fallback user_response must be non-empty")
        spec = self.dependencies.read_object(project / "presentation_spec.json")
        if spec is None:
            raise RuntimeError("template style fallback requires presentation_spec.json")
        pending = self.dependencies.template_action(project, spec)
        if not isinstance(pending, dict) or pending.get("next_action") != "await-template-style-fallback-approval":
            raise RuntimeError("template style fallback approval is no longer pending")
        if completion.get("approval_fingerprint") != pending.get("approval_fingerprint"):
            raise ValueError("template style fallback approval is stale or mismatched")
        failure_evidence = pending.get("failure_evidence")
        if not isinstance(failure_evidence, dict):
            raise RuntimeError("template style fallback failure evidence is missing")
        self.dependencies.locked_apply_fallback(
            project,
            {**completion, "failure_evidence": failure_evidence},
        )
        return Transition.continue_with("drive")


def configure_runtime(**dependencies: object) -> None:
    """Inject existing deterministic Intake authorities without façade imports."""
    globals().update(dependencies)


def create_contract_semantic_input_issues(project: Path) -> list[str]:
    contract = read_object(project / "analysis" / "create_contract.json")
    if contract is None:
        return ["$: create contract must be a JSON object"]
    issues: list[str] = []
    if contract.get("schema") != "catalyst.ppt-create-contract.v1":
        issues.append("schema: must be catalyst.ppt-create-contract.v1")
    route = contract.get("workflow_route")
    slides = contract.get("slides")
    if route not in {"direct-create", "full-create"}:
        issues.append("workflow_route: must be one of direct-create, full-create")
    if not isinstance(slides, int) or slides <= 0:
        issues.append("slides: must be a positive integer")
    elif route in {"direct-create", "full-create"}:
        expected_route = "direct-create" if slides <= 4 else "full-create"
        if route != expected_route:
            issues.append(
                f"workflow_route: slides={slides} requires {expected_route}"
            )
    if contract.get("speaker_notes") not in {"disabled", "requested"}:
        issues.append("speaker_notes: must be one of disabled, requested")
    if contract.get("interaction_mode") not in {
        "chat-fallback",
        "catalyst-front-door",
    }:
        issues.append(
            "interaction_mode: must be one of catalyst-front-door, chat-fallback"
        )
    for field in ("user_request", "scenario", "core_request", "visual_style"):
        if not nonempty_text(contract.get(field)):
            issues.append(f"{field}: required model-authored non-empty text")

    def require_enum(path: str, value: object, allowed: set[str]) -> None:
        if value not in allowed:
            issues.append(f"{path}: must be one of {', '.join(sorted(allowed))}")

    material_policy = contract.get("material_policy")
    if not isinstance(material_policy, dict):
        issues.append("material_policy: must be an object")
    else:
        require_enum(
            "material_policy.transformation_scope",
            material_policy.get("transformation_scope"),
            {"faithful", "restructure", "expand"},
        )
        require_enum(
            "material_policy.external_research",
            material_policy.get("external_research"),
            {"prohibited", "allowed", "required"},
        )
    require_enum(
        "consumption_mode",
        contract.get("consumption_mode"),
        {"readable", "spoken", "balanced"},
    )
    require_enum(
        "information_density",
        contract.get("information_density"),
        {"finance-dense", "standard", "roadshow-lean", "custom"},
    )
    image_policy = _lexical_enum(contract.get("image_policy"))
    require_enum(
        "image_policy",
        image_policy,
        {"none", "user-only", "licensed-library", "ai-allowed", "mixed"},
    )
    rationales = contract.get("recommendation_rationales")
    if not isinstance(rationales, dict):
        issues.append("recommendation_rationales: must be an object")
    else:
        unexpected = sorted(set(rationales) - CREATE_RECOMMENDATION_FIELDS)
        if unexpected:
            issues.append(
                "recommendation_rationales: unexpected keys "
                + ", ".join(unexpected)
            )
        for field in sorted(MODEL_CREATE_RECOMMENDATION_FIELDS):
            if not nonempty_text(rationales.get(field)):
                issues.append(
                    f"recommendation_rationales.{field}: required model-authored non-empty text"
                )
    materials = contract.get("material_inventory")
    if not isinstance(materials, list):
        issues.append("material_inventory: must be an array")
    else:
        for index, item in enumerate(materials):
            prefix = f"material_inventory[{index}]"
            if not isinstance(item, dict):
                issues.append(f"{prefix}: must be an object")
                continue
            for field in ("display_name", "reference", "format", "role_basis"):
                if not nonempty_text(item.get(field)):
                    issues.append(
                        f"{prefix}.{field}: required model-authored non-empty text"
                    )
            require_enum(
                f"{prefix}.role",
                item.get("role"),
                {
                    "content-source",
                    "template",
                    "brand-asset",
                    "historical-reference",
                    "unclassified",
                },
            )
            require_enum(
                f"{prefix}.readability",
                item.get("readability"),
                {"readable", "unsupported", "missing"},
            )
            topics = item.get("supports_topics")
            if not isinstance(topics, list) or any(
                not nonempty_text(topic) for topic in topics
            ):
                issues.append(
                    f"{prefix}.supports_topics: must be an array of non-empty text"
                )
    preliminary = contract.get("preliminary_context")
    if not isinstance(preliminary, dict):
        issues.append("preliminary_context: must be an object")
    else:
        require_enum(
            "preliminary_context.material_richness",
            preliminary.get("material_richness"),
            {"sufficient", "partial", "insufficient"},
        )
        for field in ("audience", "decision_or_action"):
            if preliminary.get(field) is not None and not nonempty_text(
                preliminary.get(field)
            ):
                issues.append(
                    f"preliminary_context.{field}: must be null or non-empty text"
                )
        topics = preliminary.get("recognized_topics")
        if not isinstance(topics, list) or any(
            not nonempty_text(topic) for topic in topics
        ):
            issues.append(
                "preliminary_context.recognized_topics: must be an array of non-empty text"
            )
        gaps = preliminary.get("gaps")
        if not isinstance(gaps, list):
            issues.append("preliminary_context.gaps: must be an array")
        else:
            for index, gap in enumerate(gaps):
                prefix = f"preliminary_context.gaps[{index}]"
                if not isinstance(gap, dict):
                    issues.append(f"{prefix}: must be an object")
                    continue
                for field in ("gap", "reason"):
                    if not nonempty_text(gap.get(field)):
                        issues.append(
                            f"{prefix}.{field}: required model-authored non-empty text"
                        )
                require_enum(
                    f"{prefix}.criticality",
                    gap.get("criticality"),
                    {"critical", "supporting"},
                )
                require_enum(
                    f"{prefix}.resolution_owner",
                    gap.get("resolution_owner"),
                    {"background", "user"},
                )
    if not isinstance(contract.get("open_decisions"), list):
        issues.append("open_decisions: must be an array")
    if route == "full-create":
        confirmation = contract.get("confirmation")
        if not isinstance(confirmation, dict):
            issues.append("confirmation: full-create requires an object")
        else:
            require_enum(
                "confirmation.source",
                confirmation.get("source"),
                {"catalyst-front-door", "chat-fallback"},
            )
            if not _timestamp_with_timezone(confirmation.get("confirmed_at")):
                issues.append(
                    "confirmation.confirmed_at: requires ISO-8601 timestamp with timezone"
                )
    return issues


def create_contract_semantic_inputs_ready(project: Path) -> bool:
    return not create_contract_semantic_input_issues(project)


def template_style_fallback_evidence(
    project: Path,
    issues: list[str],
    read_paths: list[Path],
) -> dict[str, object]:
    """Bind one style-only approval request to current failure evidence and spec."""
    project = project.resolve()
    spec_path = project / "presentation_spec.json"
    if not spec_path.is_file() or not issues:
        raise RuntimeError("template fallback approval requires a spec and typed issues")
    files: list[dict[str, str]] = []
    for raw in read_paths:
        path = raw.resolve()
        try:
            relative = path.relative_to(project)
        except ValueError as exc:
            raise RuntimeError("template fallback evidence escapes the project") from exc
        if path.is_file():
            files.append(
                {
                    "path": relative.as_posix(),
                    "sha256": sha256(path),
                }
            )
    if not files:
        raise RuntimeError("template fallback approval requires file-bound evidence")
    failure_evidence: dict[str, object] = {
        "issues": list(issues),
        "files": files,
    }
    fingerprint = hashlib.sha256(
        json.dumps(
            {
                "presentation_spec_sha256": sha256(spec_path),
                "failure_evidence": failure_evidence,
            },
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()
    return {
        "approval_fingerprint": fingerprint,
        "failure_evidence": failure_evidence,
    }


def _task_template_input(project: Path) -> tuple[Path | None, Path, list[str]]:
    """Resolve one Workbench-materialized template through its task-local manifest."""
    create = read_object(project / "analysis/create_contract.json") or {}
    inventory = create.get("material_inventory")
    inventory_rows = inventory if isinstance(inventory, list) else []
    template_items = [
        item
        for item in inventory_rows
        if isinstance(item, dict) and item.get("role") == "template"
    ]
    input_manifest_path = project.parent.resolve() / "ppt-pro-inputs/manifest.json"
    if len(template_items) != 1:
        return None, input_manifest_path, [
            "material_inventory: structured template requires exactly one template item"
        ]
    reference = template_items[0].get("reference")
    if not nonempty_text(reference):
        return None, input_manifest_path, [
            "material_inventory[template].reference: required task-local relative path"
        ]
    relative = Path(str(reference))
    if relative.is_absolute():
        return None, input_manifest_path, [
            "material_inventory[template].reference: absolute paths are not accepted"
        ]
    workspace = project.parent.resolve()
    source = (workspace / relative).resolve()
    try:
        source.relative_to(workspace)
    except ValueError:
        return None, input_manifest_path, [
            "material_inventory[template].reference: path escapes the task workspace"
        ]
    input_manifest = read_object(input_manifest_path)
    inputs = input_manifest.get("inputs") if isinstance(input_manifest, dict) else None
    input_rows = inputs if isinstance(inputs, list) else []
    matches = [
        item
        for item in input_rows
        if isinstance(item, dict)
        and item.get("role") == "template"
        and item.get("relativePath") == relative.as_posix()
    ]
    issues: list[str] = []
    if not source.is_file() or source.suffix.casefold() != ".pptx":
        issues.append(f"template input is missing or is not PPTX: {source}")
    if len(matches) != 1:
        issues.append(
            "ppt-pro-inputs/manifest.json: expected one matching template identity for "
            f"{relative.as_posix()}"
        )
    elif source.is_file():
        expected_hash = matches[0].get("sha256")
        actual_hash = sha256(source)
        if not nonempty_text(expected_hash) or expected_hash != actual_hash:
            issues.append(
                "ppt-pro-inputs/manifest.json: template sha256 does not match the "
                f"materialized file; expected {expected_hash!r}, actual {actual_hash}"
            )
        identity = matches[0].get("templateIdentity")
        if identity is not None and (
            not isinstance(identity, dict)
            or not nonempty_text(identity.get("templateId"))
            or identity.get("kind") not in {"builtin", "personal"}
        ):
            issues.append(
                "ppt-pro-inputs/manifest.json: templateIdentity must contain a Core-owned "
                "templateId and builtin/personal kind"
            )
    return source if not issues else None, input_manifest_path, issues


def _task_template_frame_pack(
    project: Path,
) -> tuple[Path | None, Path, list[str], bool]:
    """Resolve a Core-materialized Frame Pack without exposing the source PPTX."""
    create = read_object(project / "analysis/create_contract.json") or {}
    inventory = create.get("material_inventory")
    rows = inventory if isinstance(inventory, list) else []
    templates = [
        item for item in rows
        if isinstance(item, dict) and item.get("role") == "template"
    ]
    input_manifest_path = project.parent.resolve() / "ppt-pro-inputs/manifest.json"
    if len(templates) != 1 or not nonempty_text(templates[0].get("reference")):
        return None, input_manifest_path, [], False
    relative = Path(str(templates[0]["reference"]))
    declared = relative.name == "frame-pack.json"
    if not declared:
        return None, input_manifest_path, [], False
    issues: list[str] = []
    if relative.is_absolute():
        issues.append("material_inventory[template].reference: absolute paths are not accepted")
        return None, input_manifest_path, issues, True
    workspace = project.parent.resolve()
    manifest_path = (workspace / relative).resolve()
    try:
        manifest_path.relative_to(workspace)
    except ValueError:
        issues.append("material_inventory[template].reference: path escapes the task workspace")
        return None, input_manifest_path, issues, True
    input_manifest = read_object(input_manifest_path)
    input_rows = input_manifest.get("inputs") if isinstance(input_manifest, dict) else None
    matches = [
        item
        for item in (input_rows if isinstance(input_rows, list) else [])
        if isinstance(item, dict)
        and item.get("role") == "template"
        and item.get("relativePath") == relative.as_posix()
    ]
    if len(matches) != 1:
        issues.append("ppt-pro-inputs/manifest.json: expected one matching Frame Pack input")
    if not manifest_path.is_file():
        issues.append(f"Frame Pack manifest is missing: {manifest_path}")
    else:
        try:
            pack = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            issues.append(f"Frame Pack manifest is invalid: {exc}")
        else:
            if not isinstance(pack, dict) or pack.get("schema") != "catalyst.ppt-template-frame-pack.v1":
                issues.append("Frame Pack manifest schema is invalid")
            elif matches:
                source = pack.get("source_pptx")
                expected = matches[0].get("sha256")
                actual = source.get("sha256") if isinstance(source, dict) else None
                if not nonempty_text(expected) or expected != actual:
                    issues.append("Frame Pack source identity does not match task input manifest")
                identity = matches[0].get("framePackIdentity")
                if not isinstance(identity, dict) or (
                    identity.get("sourceSha256") != actual
                    or identity.get("compilerVersion") != pack.get("compiler_version")
                ):
                    issues.append("Frame Pack compiler identity does not match task input manifest")
    return manifest_path.parent if not issues else None, input_manifest_path, issues, True


def template_pre_authoring_action(
    project: Path,
    spec: dict[str, object],
) -> dict[str, object] | None:
    if not _structured_template_required(spec):
        return None
    report_path = project / "analysis/template_prepare_report.json"
    frame_install_report = project / "analysis/template_frame_install_report.json"
    for failure_report in (report_path, frame_install_report):
        report = read_object(failure_report)
        if not isinstance(report, dict) or report.get("status") != "failed":
            continue
        raw_issues = report.get("issues")
        issues = (
            [str(item) for item in raw_issues if nonempty_text(item)]
            if isinstance(raw_issues, list)
            else [str(report.get("error") or "template preparation failed")]
        )
        approval = template_style_fallback_evidence(project, issues, [failure_report])
        return {
            "stage": "template",
            "next_action": "await-template-style-fallback-approval",
            "argv": [],
            "read_paths": [str(failure_report)],
            "input_paths": [],
            "output_paths": [],
            "semantic_input_issues": issues,
            **approval,
            "instruction": (
                "Report the deterministic template compatibility issues and ask whether "
                "the user explicitly approves a style-only visual-reference fallback. "
                "The current compiled project remains blocked; do not re-upload, guess a "
                "prototype, mutate its specification, or silently downgrade."
            ),
        }
    manifest_path = project / "template_source/template_manifest.json"
    if manifest_path.is_file():
        issues = _canonical_template_capability_issues(project)
        if issues:
            approval = template_style_fallback_evidence(
                project,
                issues,
                [manifest_path],
            )
            return {
                "stage": "template",
                "next_action": "await-template-style-fallback-approval",
                "argv": [],
                "read_paths": [str(manifest_path)],
                "input_paths": [],
                "output_paths": [],
                "semantic_input_issues": issues,
                **approval,
                "instruction": (
                    "Report the deterministic template compatibility issues and ask whether "
                    "the user explicitly approves a style-only visual-reference fallback. "
                    "Keep the current compiled project blocked and do not mutate it."
                ),
            }
        profile_input = project / "analysis/template_profile_input.json"
        if not profile_input.is_file():
            return {
                "stage": "template",
                "next_action": "prepare-template-profile-input",
                "argv": [
                    sys.executable,
                    str(ENGINE_ENTRY),
                    "template-profile",
                    str(project),
                    "prepare",
                ],
                "read_paths": [str(manifest_path)],
                "input_paths": [],
                "output_paths": [str(profile_input)],
                "semantic_input_issues": [],
                "instruction": (
                    "Project the prepared native template into the compact semantic "
                    "profile input. A matching Core-identified builtin profile is installed "
                    "synchronously; personal templates continue to one bounded completion."
                ),
            }
        profile_issues = TEMPLATE_PROFILE.profile_issues(project)
        if not profile_issues:
            return None
        return {
            "stage": "template",
            "next_action": "complete-template-profile",
            "argv": [],
            "read_paths": [str(profile_input)],
            "input_paths": [],
            "output_paths": [
                str(project / "analysis/template_brand_profile.json"),
                str(project / "templates/design_spec.md"),
            ],
            "semantic_input_issues": profile_issues,
            "completion_schema": TEMPLATE_PROFILE.completion_schema(),
            "completion_command": [
                sys.executable,
                str(ENGINE_ENTRY),
                "workflow",
                str(project),
                "complete-template-profile",
                "--completion-json",
                "<JSON matching completion_schema>",
            ],
            "instruction": (
                "Interpret only the compact template profile input. Describe reusable "
                "visual identity and layout rules, never source-slide business content."
            ),
        }
    frame_pack, input_manifest, issues, frame_pack_declared = (
        _task_template_frame_pack(project)
    )
    if frame_pack_declared:
        if frame_pack is None:
            return {
                "stage": "template",
                "next_action": "stop-template-input-invalid",
                "argv": [],
                "read_paths": [str(input_manifest)] if input_manifest.is_file() else [],
                "input_paths": [],
                "output_paths": [],
                "semantic_input_issues": issues,
                "instruction": (
                    "Report the invalid task Frame Pack contract. Do not inspect or request "
                    "the original PPTX and do not cold-compile inside this generation task."
                ),
            }
        return {
            "stage": "template",
            "next_action": "install-template-frame-pack",
            "argv": [
                sys.executable,
                str(ENGINE_ENTRY),
                "template-frame-install",
                str(frame_pack),
                str(project),
            ],
            "read_paths": [
                str(project / "analysis/create_contract.json"),
                str(input_manifest),
                str(frame_pack / "frame-pack.json"),
            ],
            "input_paths": [],
            "output_paths": [
                str(frame_install_report),
                str(project / "template_source/template_manifest.json"),
            ],
            "instruction": (
                "Install the Core-validated reusable Frame Pack. This path never reads or "
                "prepares the original customer PPTX."
            ),
        }
    source, input_manifest, issues = _task_template_input(project)
    if source is None:
        return {
            "stage": "template",
            "next_action": "stop-template-input-invalid",
            "argv": [],
            "read_paths": [str(input_manifest)] if input_manifest.is_file() else [],
            "input_paths": [],
            "output_paths": [],
            "semantic_input_issues": issues,
            "instruction": (
                "Report the invalid task template input and repair the Core-materialized "
                "input contract. This is not evidence that the native template itself is "
                "incompatible; do not offer or apply a style-only downgrade."
            ),
        }
    return {
        "stage": "template",
        "next_action": "prepare-template-capability",
        "argv": [
            sys.executable,
            str(ENGINE_ENTRY),
            "template-prepare",
            str(project),
            str(source),
        ],
        "read_paths": [
            str(project / "analysis/create_contract.json"),
            str(input_manifest),
            str(source),
        ],
        "input_paths": [],
        "output_paths": [str(report_path), str(manifest_path)],
        "instruction": (
            "Workflow drive deterministically imports the selected task-local PPTX and "
            "publishes one canonical template capability catalog before Context."
        ),
    }
