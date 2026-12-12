#!/usr/bin/env python3
"""Validate the single upfront preference confirmation for Catalyst PPT.

Boundary: deterministic standalone Skill validation. It validates a user-
confirmed presentation specification and rejects the legacy intermediate
Confirm UI; it does not infer preferences, author slides, or access Catalyst
product state.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path


CONFIRMED_FIELDS = (
    "scenario",
    "core_request",
    "material_policy",
    "length",
    "consumption_mode",
    "information_density",
    "template_adherence",
    "visual_style",
    "image_policy",
)
ALLOWED_SOURCES = {"catalyst-front-door", "chat-fallback"}
TRANSFORMATION_SCOPES = {"faithful", "restructure", "expand"}
RESEARCH_POLICIES = {"prohibited", "allowed", "required"}
CONSUMPTION_MODES = {"readable", "spoken", "balanced"}
DENSITIES = {"finance-dense", "standard", "roadshow-lean", "custom"}
TEMPLATE_POLICIES = {"strict", "brand-recompose", "style-only", "not-applicable"}
IMAGE_POLICIES = {"none", "user-only", "licensed-library", "ai-allowed", "mixed"}
WORKFLOW_ROUTES = {"direct-create", "full-create"}
SPEAKER_NOTES_MODES = {"disabled", "requested"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nonempty_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def read_object(path: Path, failures: list[str], label: str) -> dict[str, object] | None:
    if not path.is_file():
        failures.append(f"missing {label}: {path}")
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object")
        return None
    return value


def validate_length(value: object, failures: list[str]) -> None:
    if not isinstance(value, dict):
        failures.append("length must be an object")
        return
    mode = value.get("mode")
    if mode == "fixed":
        if not isinstance(value.get("slides"), int) or value["slides"] <= 0:
            failures.append("fixed length requires a positive integer slides")
    elif mode == "range":
        minimum = value.get("min_slides")
        maximum = value.get("max_slides")
        if (
            not isinstance(minimum, int)
            or not isinstance(maximum, int)
            or minimum <= 0
            or maximum < minimum
        ):
            failures.append("range length requires 0 < min_slides <= max_slides")
    elif mode == "adaptive":
        target = value.get("target_slides")
        if target is not None and (not isinstance(target, int) or target <= 0):
            failures.append("adaptive target_slides must be a positive integer or null")
    else:
        failures.append("length.mode must be fixed, range, or adaptive")


def slide_bounds(value: object) -> tuple[int | None, int | None]:
    if not isinstance(value, dict):
        return None, None
    mode = value.get("mode")
    if mode == "fixed":
        slides = value.get("slides")
        return (slides, slides) if isinstance(slides, int) and slides > 0 else (None, None)
    if mode == "range":
        minimum = value.get("min_slides")
        maximum = value.get("max_slides")
        if isinstance(minimum, int) and isinstance(maximum, int) and 0 < minimum <= maximum:
            return minimum, maximum
    if mode == "adaptive":
        target = value.get("target_slides")
        return (target, target) if isinstance(target, int) and target > 0 else (None, None)
    return None, None


def validate_workflow_route(spec: dict[str, object], failures: list[str]) -> str | None:
    route = spec.get("workflow_route")
    if route not in WORKFLOW_ROUTES:
        failures.append("workflow_route must be direct-create or full-create")
        return None
    minimum, maximum = slide_bounds(spec.get("length"))
    if minimum is None or maximum is None:
        failures.append("workflow_route requires an explicit positive slide bound")
    elif route == "direct-create" and maximum > 4:
        failures.append("direct-create supports 1–4 slides; use full-create for 5 or more")
    elif route == "full-create" and minimum < 5:
        failures.append("full-create requires at least 5 slides; use direct-create for 1–4")
    return str(route)


def validate_confirmation(value: object, failures: list[str]) -> None:
    if not isinstance(value, dict):
        failures.append("confirmation must be an object")
        return
    if value.get("status") != "confirmed":
        failures.append("confirmation.status must be confirmed")
    if value.get("source") not in ALLOWED_SOURCES:
        failures.append("confirmation.source must be catalyst-front-door or chat-fallback")
    if value.get("confirmed_by") != "user":
        failures.append("confirmation.confirmed_by must be user")
    confirmed_at = value.get("confirmed_at")
    if not nonempty_text(confirmed_at):
        failures.append("confirmation.confirmed_at must be an ISO 8601 timestamp")
    else:
        try:
            parsed = datetime.fromisoformat(str(confirmed_at).replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                failures.append("confirmation.confirmed_at must include a timezone")
        except ValueError:
            failures.append("confirmation.confirmed_at must be an ISO 8601 timestamp")
    fields = value.get("confirmed_fields")
    if not isinstance(fields, list):
        failures.append("confirmation.confirmed_fields must be an array")
    elif fields != list(CONFIRMED_FIELDS):
        failures.append(
            "confirmation.confirmed_fields must contain the nine canonical fields once and in order"
        )


def validate_spec(spec: dict[str, object], project: Path) -> list[str]:
    failures: list[str] = []
    if spec.get("schema_version") != 1:
        failures.append("schema_version must be 1")
    for field in ("scenario", "core_request", "visual_style"):
        if not nonempty_text(spec.get(field)):
            failures.append(f"{field} must be non-empty text")

    material = spec.get("material_policy")
    if not isinstance(material, dict):
        failures.append("material_policy must be an object")
    else:
        if material.get("transformation_scope") not in TRANSFORMATION_SCOPES:
            failures.append("material_policy.transformation_scope is invalid")
        if material.get("external_research") not in RESEARCH_POLICIES:
            failures.append("material_policy.external_research is invalid")

    validate_length(spec.get("length"), failures)
    route = validate_workflow_route(spec, failures)
    if spec.get("consumption_mode") not in CONSUMPTION_MODES:
        failures.append("consumption_mode is invalid")
    if spec.get("information_density") not in DENSITIES:
        failures.append("information_density is invalid")
    if spec.get("template_adherence") not in TEMPLATE_POLICIES:
        failures.append("template_adherence is invalid")
    if spec.get("image_policy") not in IMAGE_POLICIES:
        failures.append("image_policy is invalid")
    if spec.get("speaker_notes", "disabled") not in SPEAKER_NOTES_MODES:
        failures.append("speaker_notes must be disabled or requested")
    if route == "full-create":
        validate_confirmation(spec.get("confirmation"), failures)

    confirmation = spec.get("confirmation")
    if (
        route == "full-create"
        and isinstance(confirmation, dict)
        and confirmation.get("source") == "chat-fallback"
    ):
        intake_path = project / "intake_assessment.json"
        intake_report_path = project / "analysis" / "intake_guidance_report.json"
        intake_report = read_object(intake_report_path, failures, "intake guidance report")
        current_intake_hash = sha256(intake_path) if intake_path.is_file() else None
        if current_intake_hash is None:
            failures.append(f"missing intake assessment: {intake_path}")
        if intake_report is not None:
            if intake_report.get("status") != "passed":
                failures.append("chat-fallback intake guidance report must be passed")
            if intake_report.get("intake_assessment_sha256") != current_intake_hash:
                failures.append("intake guidance report is stale")
        intake_link = spec.get("intake")
        if not isinstance(intake_link, dict):
            failures.append("chat-fallback requires presentation_spec.intake")
        elif intake_link.get("assessment_sha256") != current_intake_hash:
            failures.append("presentation_spec.intake assessment hash is stale")

    open_decisions = spec.get("open_decisions", [])
    if not isinstance(open_decisions, list):
        failures.append("open_decisions must be an array")
    else:
        for index, item in enumerate(open_decisions):
            if not isinstance(item, dict):
                failures.append(f"open_decisions[{index}] must be an object")
            elif item.get("blocking") is True:
                failures.append(f"open_decisions[{index}] remains blocking")

    confirm_ui = project / "confirm_ui"
    legacy_artifacts = [
        path
        for path in (
            confirm_ui / "recommendations.json",
            confirm_ui / "result.json",
        )
        if path.exists()
    ]
    for path in legacy_artifacts:
        failures.append(f"legacy intermediate confirmation artifact is forbidden: {path}")
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate the single Catalyst PPT upfront confirmation."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        help="Report path (default: <project>/analysis/preference_confirmation_report.json)",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    project = args.project.resolve()
    spec_path = project / "presentation_spec.json"
    failures: list[str] = []
    spec: dict[str, object] | None = None
    if not spec_path.is_file():
        failures.append(f"missing presentation specification: {spec_path}")
    else:
        try:
            value = json.loads(spec_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            failures.append(f"invalid presentation specification: {exc}")
        else:
            if not isinstance(value, dict):
                failures.append("presentation_spec.json root must be an object")
            else:
                spec = value
                failures.extend(validate_spec(spec, project))

    route = spec.get("workflow_route") if spec is not None else None
    confirmation_required = route == "full-create"
    report = {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "presentation_spec": str(spec_path),
        "presentation_spec_sha256": sha256(spec_path) if spec_path.is_file() else None,
        "intake_assessment_sha256": (
            sha256(project / "intake_assessment.json")
            if (project / "intake_assessment.json").is_file()
            else None
        ),
        "workflow_route": route,
        "confirmation_required": confirmation_required,
        "confirmation_status": (
            "confirmed"
            if confirmation_required and not failures
            else "not-required"
            if route == "direct-create" and not failures
            else "failed"
        ),
        "confirmed_fields": list(CONFIRMED_FIELDS) if confirmation_required else [],
        "legacy_confirm_ui_forbidden": True,
        "failures": failures,
    }
    output = (
        args.output
        or project / "analysis" / "preference_confirmation_report.json"
    ).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst preference confirmation gate: {report['status']}")
        print(f"- report: {output}")
        for failure in failures:
            print(f"ERROR: {failure}")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
