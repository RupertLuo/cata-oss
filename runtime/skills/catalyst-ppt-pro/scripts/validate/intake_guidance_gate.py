#!/usr/bin/env python3
"""Validate novice-friendly intake before the single PPT preference confirmation.

Boundary: deterministic standalone Skill validation. It validates a preliminary
material inventory, context assessment, and nine recommended preferences; it
does not inspect files, infer user intent, perform research, or access Catalyst
product state.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path


RECOMMENDATION_FIELDS = (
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
INTERACTION_MODES = {"chat-fallback", "catalyst-front-door"}
MATERIAL_ROLES = {
    "content-source",
    "template",
    "brand-asset",
    "historical-reference",
    "unclassified",
}
READABILITY = {"readable", "unsupported", "missing"}
RICHNESS = {"sufficient", "partial", "insufficient"}
CRITICALITY = {"critical", "supporting"}
RESOLUTION_OWNERS = {"background", "user"}
TRANSFORMATION_SCOPES = {"faithful", "restructure", "expand"}
RESEARCH_POLICIES = {"prohibited", "allowed", "required"}
CONSUMPTION_MODES = {"readable", "spoken", "balanced"}
DENSITIES = {"finance-dense", "standard", "roadshow-lean", "custom"}
TEMPLATE_POLICIES = {"strict", "brand-recompose", "style-only", "not-applicable"}
IMAGE_POLICIES = {"none", "user-only", "licensed-library", "ai-allowed", "mixed"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nonempty_text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def validate_timestamp(value: object, field: str, failures: list[str]) -> None:
    if not nonempty_text(value):
        failures.append(f"{field} must be an ISO 8601 timestamp")
        return
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        failures.append(f"{field} must be an ISO 8601 timestamp")
        return
    if parsed.tzinfo is None:
        failures.append(f"{field} must include a timezone")


def validate_length(value: object, failures: list[str]) -> None:
    if not isinstance(value, dict):
        failures.append("recommendations.length must be an object")
        return
    mode = value.get("mode")
    if mode == "fixed":
        if not isinstance(value.get("slides"), int) or value["slides"] <= 0:
            failures.append("fixed recommendation length requires positive slides")
    elif mode == "range":
        minimum = value.get("min_slides")
        maximum = value.get("max_slides")
        if (
            not isinstance(minimum, int)
            or not isinstance(maximum, int)
            or minimum <= 0
            or maximum < minimum
        ):
            failures.append("range recommendation requires 0 < min_slides <= max_slides")
    elif mode == "adaptive":
        target = value.get("target_slides")
        if target is not None and (not isinstance(target, int) or target <= 0):
            failures.append("adaptive target_slides must be positive or null")
    else:
        failures.append("recommendations.length.mode must be fixed, range, or adaptive")


def validate_materials(value: object, failures: list[str]) -> bool:
    if not isinstance(value, list):
        failures.append("material_inventory must be an array")
        return False
    seen: set[str] = set()
    has_unclassified = False
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            failures.append(f"material_inventory[{index}] must be an object")
            continue
        material_id = item.get("material_id")
        if not nonempty_text(material_id):
            failures.append(f"material_inventory[{index}].material_id is required")
        elif material_id in seen:
            failures.append(f"duplicate material_id: {material_id}")
        else:
            seen.add(str(material_id))
        for field in ("display_name", "reference", "format", "role_basis"):
            if not nonempty_text(item.get(field)):
                failures.append(f"material_inventory[{index}].{field} is required")
        role = item.get("role")
        if role not in MATERIAL_ROLES:
            failures.append(f"material_inventory[{index}].role is invalid")
        elif role == "unclassified":
            has_unclassified = True
        if item.get("readability") not in READABILITY:
            failures.append(f"material_inventory[{index}].readability is invalid")
        topics = item.get("supports_topics")
        if not isinstance(topics, list) or not all(nonempty_text(topic) for topic in topics):
            failures.append(f"material_inventory[{index}].supports_topics must be text array")
    return has_unclassified


def validate_preliminary_context(value: object, failures: list[str]) -> None:
    if not isinstance(value, dict):
        failures.append("preliminary_context must be an object")
        return
    for field in ("inferred_scenario", "inferred_core_request"):
        candidate = value.get(field)
        if candidate is not None and not nonempty_text(candidate):
            failures.append(f"preliminary_context.{field} must be text or null")
    for field in ("audience", "decision_or_action"):
        candidate = value.get(field)
        if candidate is not None and not nonempty_text(candidate):
            failures.append(f"preliminary_context.{field} must be text or null")
    if value.get("material_richness") not in RICHNESS:
        failures.append("preliminary_context.material_richness is invalid")
    topics = value.get("recognized_topics")
    if not isinstance(topics, list) or not all(nonempty_text(topic) for topic in topics):
        failures.append("preliminary_context.recognized_topics must be a text array")
    gaps = value.get("gaps")
    if not isinstance(gaps, list):
        failures.append("preliminary_context.gaps must be an array")
        return
    for index, item in enumerate(gaps):
        if not isinstance(item, dict):
            failures.append(f"preliminary_context.gaps[{index}] must be an object")
            continue
        for field in ("gap", "reason"):
            if not nonempty_text(item.get(field)):
                failures.append(f"preliminary_context.gaps[{index}].{field} is required")
        if item.get("criticality") not in CRITICALITY:
            failures.append(f"preliminary_context.gaps[{index}].criticality is invalid")
        if item.get("resolution_owner") not in RESOLUTION_OWNERS:
            failures.append(f"preliminary_context.gaps[{index}].resolution_owner is invalid")


def validate_recommendations(value: object, failures: list[str]) -> None:
    if not isinstance(value, dict):
        failures.append("recommendations must be an object")
        return
    if set(value.keys()) != set(RECOMMENDATION_FIELDS):
        failures.append("recommendations must contain exactly the nine canonical fields")
    for field in ("scenario", "core_request", "visual_style"):
        if not nonempty_text(value.get(field)):
            failures.append(f"recommendations.{field} must be non-empty text")
    material = value.get("material_policy")
    if not isinstance(material, dict):
        failures.append("recommendations.material_policy must be an object")
    else:
        if material.get("transformation_scope") not in TRANSFORMATION_SCOPES:
            failures.append("recommendations.material_policy.transformation_scope is invalid")
        if material.get("external_research") not in RESEARCH_POLICIES:
            failures.append("recommendations.material_policy.external_research is invalid")
    validate_length(value.get("length"), failures)
    if value.get("consumption_mode") not in CONSUMPTION_MODES:
        failures.append("recommendations.consumption_mode is invalid")
    if value.get("information_density") not in DENSITIES:
        failures.append("recommendations.information_density is invalid")
    if value.get("template_adherence") not in TEMPLATE_POLICIES:
        failures.append("recommendations.template_adherence is invalid")
    if value.get("image_policy") not in IMAGE_POLICIES:
        failures.append("recommendations.image_policy is invalid")


def validate_questions(value: object, failures: list[str]) -> int:
    if not isinstance(value, list):
        failures.append("blocking_questions must be an array")
        return 0
    if len(value) > 3:
        failures.append("blocking_questions must contain at most three questions")
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, dict):
            failures.append(f"blocking_questions[{index}] must be an object")
            continue
        question_id = item.get("question_id")
        if not nonempty_text(question_id):
            failures.append(f"blocking_questions[{index}].question_id is required")
        elif question_id in seen:
            failures.append(f"duplicate blocking question_id: {question_id}")
        else:
            seen.add(str(question_id))
        for field in ("question", "reason", "impact"):
            if not nonempty_text(item.get(field)):
                failures.append(f"blocking_questions[{index}].{field} is required")
    return len(value)


def validate_intake(value: dict[str, object]) -> tuple[list[str], str]:
    failures: list[str] = []
    if value.get("schema_version") != 1:
        failures.append("schema_version must be 1")
    if value.get("interaction_mode") not in INTERACTION_MODES:
        failures.append("interaction_mode must be chat-fallback or catalyst-front-door")
    validate_timestamp(value.get("prepared_at"), "prepared_at", failures)
    if not nonempty_text(value.get("user_request")):
        failures.append("user_request must be non-empty text")
    if value.get("pre_confirmation_research_performed") is not False:
        failures.append("pre_confirmation_research_performed must be false")
    has_unclassified = validate_materials(value.get("material_inventory"), failures)
    validate_preliminary_context(value.get("preliminary_context"), failures)
    validate_recommendations(value.get("recommendations"), failures)

    rationales = value.get("recommendation_rationales")
    if not isinstance(rationales, dict):
        failures.append("recommendation_rationales must be an object")
    else:
        if set(rationales.keys()) != set(RECOMMENDATION_FIELDS):
            failures.append(
                "recommendation_rationales must contain exactly the nine canonical fields"
            )
        for field in RECOMMENDATION_FIELDS:
            if not nonempty_text(rationales.get(field)):
                failures.append(f"recommendation_rationales.{field} must be non-empty text")

    question_count = validate_questions(value.get("blocking_questions"), failures)
    status = value.get("status")
    if status not in {"ready-to-confirm", "blocked"}:
        failures.append("status must be ready-to-confirm or blocked")
    elif status == "ready-to-confirm" and question_count:
        failures.append("ready-to-confirm intake cannot retain blocking questions")
    elif status == "blocked" and question_count == 0:
        failures.append("blocked intake requires at least one blocking question")
    if has_unclassified and question_count == 0:
        failures.append("unclassified material requires a blocking classification question")

    guidance = value.get("guidance")
    expected_guidance = {
        "accept_phrase": "按建议继续",
        "allow_partial_override": True,
        "max_blocking_questions": 3,
        "internal_terms_hidden": True,
    }
    if guidance != expected_guidance:
        failures.append("guidance must enable novice-friendly one-round confirmation")
    return failures, str(status)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate Catalyst PPT intake and novice guidance."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        help="Report path (default: <project>/analysis/intake_guidance_report.json)",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    project = args.project.resolve()
    intake_path = project / "intake_assessment.json"
    failures: list[str] = []
    intake_status = "invalid"
    if not intake_path.is_file():
        failures.append(f"missing intake assessment: {intake_path}")
    else:
        try:
            value = json.loads(intake_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            failures.append(f"invalid intake assessment: {exc}")
        else:
            if not isinstance(value, dict):
                failures.append("intake_assessment.json root must be an object")
            else:
                failures, intake_status = validate_intake(value)

    report_status = "failed" if failures else (
        "blocked" if intake_status == "blocked" else "passed"
    )
    report = {
        "schema_version": 1,
        "status": report_status,
        "project": str(project),
        "intake_assessment": str(intake_path),
        "intake_assessment_sha256": sha256(intake_path) if intake_path.is_file() else None,
        "recommended_fields": list(RECOMMENDATION_FIELDS),
        "pre_confirmation_research_forbidden": True,
        "failures": failures,
    }
    output = (
        args.output or project / "analysis" / "intake_guidance_report.json"
    ).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst intake guidance gate: {report_status}")
        print(f"- report: {output}")
        for failure in failures:
            print(f"ERROR: {failure}")
    return 0 if report_status == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
