#!/usr/bin/env python3
"""Select the minimal professional Skill set for declared PPT context gaps.

Boundary: deterministic standalone Skill planning adapter. It validates an
agent-authored context assessment and research plan, then maps declared gap
types to registered Skill capabilities. It does not inspect source content,
call Skills or models, perform research, or write Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any


ACTIVE_STATUS = "open"
ALLOWED_CRITICALITY = {"critical", "supporting"}
ALLOWED_GAP_STATUS = {"open", "resolved", "accepted-limitation"}
ALLOWED_SOURCE_SCOPES = {"provided-materials", "public-research", "private-required"}


def load_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"top-level JSON value must be an object: {path}")
    return value


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def validate_catalog(catalog: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[str]]:
    failures: list[str] = []
    routes = catalog.get("routes")
    if catalog.get("schema_version") != 1:
        failures.append("catalog schema_version must be 1")
    if not isinstance(routes, list) or not routes:
        return {}, failures + ["catalog routes must be a non-empty array"]
    by_gap: dict[str, dict[str, Any]] = {}
    for index, route in enumerate(routes):
        if not isinstance(route, dict):
            failures.append(f"catalog routes[{index}] must be an object")
            continue
        skill_id = route.get("skill_id")
        capability = route.get("required_capability")
        gap_types = route.get("gap_types")
        bounded_gap_types = route.get("bounded_gap_types", [])
        scopes = route.get("allowed_source_scopes")
        if not nonempty(skill_id) or not nonempty(capability):
            failures.append(f"catalog routes[{index}] needs skill_id and required_capability")
            continue
        if not isinstance(gap_types, list) or not gap_types:
            failures.append(f"catalog route {skill_id} needs gap_types")
            continue
        if (
            not isinstance(bounded_gap_types, list)
            or any(not nonempty(gap_type) for gap_type in bounded_gap_types)
            or not set(bounded_gap_types).issubset(set(gap_types))
        ):
            failures.append(
                f"catalog route {skill_id} bounded_gap_types must be a subset of gap_types"
            )
            continue
        if not isinstance(scopes, list) or not scopes or any(scope not in ALLOWED_SOURCE_SCOPES for scope in scopes):
            failures.append(f"catalog route {skill_id} has invalid allowed_source_scopes")
            continue
        for gap_type in gap_types:
            if not nonempty(gap_type):
                failures.append(f"catalog route {skill_id} contains invalid gap_type")
            elif gap_type in by_gap:
                failures.append(f"gap_type {gap_type} is mapped more than once")
            else:
                by_gap[gap_type] = route
    return by_gap, failures


def validate_assessment(assessment: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
    failures: list[str] = []
    if assessment.get("schema_version") != 1:
        failures.append("context_assessment schema_version must be 1")
    if not isinstance(assessment.get("material_inventory"), list):
        failures.append("context_assessment material_inventory must be an array")
    topics = assessment.get("required_topics")
    if not isinstance(topics, list) or not topics:
        failures.append("context_assessment required_topics must be a non-empty array")
    else:
        topic_ids: set[str] = set()
        for index, topic in enumerate(topics):
            if not isinstance(topic, dict):
                failures.append(f"required_topics[{index}] must be an object")
                continue
            topic_id = topic.get("topic_id")
            if not nonempty(topic_id) or not nonempty(topic.get("topic")):
                failures.append(f"required_topics[{index}] needs topic_id and topic")
                continue
            if topic_id in topic_ids:
                failures.append(f"duplicate topic_id: {topic_id}")
            topic_ids.add(str(topic_id))
            if topic.get("criticality") not in ALLOWED_CRITICALITY:
                failures.append(f"topic {topic_id} has invalid criticality")
    gaps = assessment.get("gaps")
    if not isinstance(gaps, list):
        return [], failures + ["context_assessment gaps must be an array"]
    seen: set[str] = set()
    normalized: list[dict[str, Any]] = []
    for index, gap in enumerate(gaps):
        if not isinstance(gap, dict):
            failures.append(f"gaps[{index}] must be an object")
            continue
        gap_id = gap.get("gap_id")
        if not nonempty(gap_id):
            failures.append(f"gaps[{index}].gap_id must be non-empty text")
            continue
        if gap_id in seen:
            failures.append(f"duplicate gap_id: {gap_id}")
        seen.add(str(gap_id))
        for field in ("topic_id", "gap_type", "objective"):
            if not nonempty(gap.get(field)):
                failures.append(f"gap {gap_id} needs {field}")
        if isinstance(topics, list) and gap.get("topic_id") not in {
            item.get("topic_id") for item in topics if isinstance(item, dict)
        }:
            failures.append(f"gap {gap_id} references unknown topic_id {gap.get('topic_id')}")
        if gap.get("criticality") not in ALLOWED_CRITICALITY:
            failures.append(f"gap {gap_id} has invalid criticality")
        if gap.get("status") not in ALLOWED_GAP_STATUS:
            failures.append(f"gap {gap_id} has invalid status")
        if gap.get("source_scope") not in ALLOWED_SOURCE_SCOPES:
            failures.append(f"gap {gap_id} has invalid source_scope")
        normalized.append(gap)
    return normalized, failures


def validate_questions(
    research_plan: dict[str, Any] | None,
    active_gaps: list[dict[str, Any]],
) -> tuple[dict[str, dict[str, Any]], list[str]]:
    failures: list[str] = []
    if not active_gaps:
        if research_plan is not None:
            failures.append("research_plan.json is forbidden when there are no open gaps")
        return {}, failures
    if research_plan is None:
        return {}, ["research_plan.json is required when open gaps exist"]
    if research_plan.get("schema_version") != 1:
        failures.append("research_plan schema_version must be 1")
    questions = research_plan.get("questions")
    if not isinstance(questions, list):
        return {}, failures + ["research_plan questions must be an array"]
    by_gap: dict[str, dict[str, Any]] = {}
    question_ids: set[str] = set()
    active_ids = {str(gap["gap_id"]) for gap in active_gaps if nonempty(gap.get("gap_id"))}
    for index, question in enumerate(questions):
        if not isinstance(question, dict):
            failures.append(f"questions[{index}] must be an object")
            continue
        gap_id = question.get("gap_id")
        if gap_id not in active_ids:
            failures.append(f"research question references non-open gap: {gap_id}")
            continue
        if gap_id in by_gap:
            failures.append(f"open gap has multiple research questions: {gap_id}")
        for field in ("question_id", "question"):
            if not nonempty(question.get(field)):
                failures.append(f"research question for {gap_id} needs {field}")
        question_id = question.get("question_id")
        if nonempty(question_id):
            if str(question_id) in question_ids:
                failures.append(f"duplicate research question_id: {question_id}")
            question_ids.add(str(question_id))
        criteria = question.get("completion_criteria")
        outputs = question.get("requested_outputs")
        if not isinstance(criteria, list) or not criteria or not all(nonempty(item) for item in criteria):
            failures.append(f"research question for {gap_id} needs completion_criteria")
        allowed_outputs = {"facts", "evidence", "analysis", "calculation", "limitations"}
        if not isinstance(outputs, list) or not outputs or any(item not in allowed_outputs for item in outputs):
            failures.append(f"research question for {gap_id} has invalid requested_outputs")
        by_gap[str(gap_id)] = question
    missing = sorted(active_ids - set(by_gap))
    if missing:
        failures.append(f"open gaps missing research questions: {missing}")
    return by_gap, failures


def can_use_bounded_research(
    workflow_route: object,
    active_gaps: list[dict[str, Any]],
    by_gap_type: dict[str, dict[str, Any]],
) -> bool:
    if workflow_route != "direct-create" or not active_gaps:
        return False
    for gap in active_gaps:
        if gap.get("source_scope") != "public-research":
            return False
        gap_type = str(gap.get("gap_type"))
        route = by_gap_type.get(gap_type)
        if route is None or gap_type not in route.get("bounded_gap_types", []):
            return False
    return True


def build_route_plan(
    spec: dict[str, Any],
    assessment: dict[str, Any],
    research_plan: dict[str, Any] | None,
    catalog: dict[str, Any],
    fingerprints: dict[str, str | None],
) -> dict[str, Any]:
    failures: list[str] = []
    by_gap_type, catalog_failures = validate_catalog(catalog)
    gaps, assessment_failures = validate_assessment(assessment)
    failures.extend(catalog_failures)
    failures.extend(assessment_failures)

    research_policy = None
    material_policy = spec.get("material_policy")
    if isinstance(material_policy, dict):
        research_policy = material_policy.get("external_research")
    if research_policy not in {"prohibited", "allowed", "required"}:
        failures.append("presentation_spec material_policy.external_research is invalid")

    active_gaps = [gap for gap in gaps if gap.get("status") == ACTIVE_STATUS]
    questions, question_failures = validate_questions(research_plan, active_gaps)
    failures.extend(question_failures)
    if research_policy == "required" and not any(
        gap.get("source_scope") == "public-research" for gap in active_gaps
    ):
        failures.append("external research is required but context assessment declares no open public-research gap")

    bounded_research = can_use_bounded_research(
        spec.get("workflow_route"),
        active_gaps,
        by_gap_type,
    )

    unresolved: list[dict[str, Any]] = []
    grouped: dict[str, dict[str, Any]] = {}
    for gap in active_gaps:
        gap_id = str(gap.get("gap_id"))
        source_scope = gap.get("source_scope")
        gap_type = gap.get("gap_type")
        if source_scope == "private-required":
            unresolved.append({"gap_id": gap_id, "reason": "requires private material, permission, credential, or user decision"})
            continue
        if source_scope == "public-research" and research_policy == "prohibited":
            unresolved.append({"gap_id": gap_id, "reason": "external research is prohibited by confirmed user preference"})
            continue
        route = by_gap_type.get(str(gap_type))
        if route is None:
            unresolved.append({"gap_id": gap_id, "reason": f"no registered route for gap_type {gap_type}"})
            continue
        if source_scope not in route.get("allowed_source_scopes", []):
            unresolved.append({"gap_id": gap_id, "reason": f"source_scope {source_scope} is incompatible with {route['skill_id']}"})
            continue
        if bounded_research:
            continue
        skill_id = str(route["skill_id"])
        task = grouped.setdefault(
            skill_id,
            {
                "skill_id": skill_id,
                "required_capability": route["required_capability"],
                "selection_order": route.get("selection_order", 1000),
                "purpose": route.get("purpose"),
                "gap_ids": [],
                "question_ids": [],
                "source_scopes": [],
            },
        )
        task["gap_ids"].append(gap_id)
        question = questions.get(gap_id)
        if question is not None:
            task["question_ids"].append(question.get("question_id"))
        if source_scope not in task["source_scopes"]:
            task["source_scopes"].append(source_scope)

    tasks = sorted(grouped.values(), key=lambda item: (item["selection_order"], item["skill_id"]))
    for index, task in enumerate(tasks, start=1):
        task["task_id"] = f"CTX-{index:02d}"
        del task["selection_order"]
    if unresolved:
        failures.extend(f"unresolved context gap {item['gap_id']}: {item['reason']}" for item in unresolved)

    if bounded_research:
        route_name = "bounded-research"
    elif active_gaps:
        route_name = "research-build"
    else:
        route_name = "direct-transform"
    return {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "route": route_name,
        "source_fingerprints": fingerprints,
        "selected_tasks": tasks,
        "unresolved_gaps": unresolved,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Select professional Skills for PPT context gaps.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    project = args.project.resolve()
    spec_path = project / "presentation_spec.json"
    assessment_path = project / "context_assessment.json"
    research_path = project / "research_plan.json"
    catalog_path = args.catalog.resolve()
    failures: list[str] = []
    loaded: dict[str, dict[str, Any] | None] = {}
    for label, path, required in (
        ("presentation_spec", spec_path, True),
        ("context_assessment", assessment_path, True),
        ("catalog", catalog_path, True),
        ("research_plan", research_path, False),
    ):
        if not path.is_file():
            if required:
                failures.append(f"missing {label}: {path}")
            loaded[label] = None
            continue
        try:
            loaded[label] = load_object(path)
        except (OSError, json.JSONDecodeError, ValueError) as exc:
            failures.append(f"invalid {label}: {exc}")
            loaded[label] = None

    fingerprints = {
        "presentation_spec_sha256": sha256(spec_path) if spec_path.is_file() else None,
        "context_assessment_sha256": sha256(assessment_path) if assessment_path.is_file() else None,
        "research_plan_sha256": sha256(research_path) if research_path.is_file() else None,
        "route_catalog_sha256": sha256(catalog_path) if catalog_path.is_file() else None,
    }
    if failures or not all(loaded.get(key) is not None for key in ("presentation_spec", "context_assessment", "catalog")):
        report = {
            "schema_version": 1,
            "status": "failed",
            "route": None,
            "source_fingerprints": fingerprints,
            "selected_tasks": [],
            "unresolved_gaps": [],
            "failures": failures,
        }
    else:
        report = build_route_plan(
            loaded["presentation_spec"] or {},
            loaded["context_assessment"] or {},
            loaded["research_plan"],
            loaded["catalog"] or {},
            fingerprints,
        )

    output = args.output or project / "analysis" / "context-orchestration" / "context_route_plan.json"
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst context route selector: {report['status']}")
        print(f"- route: {report['route']}")
        print(f"- selected tasks: {len(report['selected_tasks'])}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
