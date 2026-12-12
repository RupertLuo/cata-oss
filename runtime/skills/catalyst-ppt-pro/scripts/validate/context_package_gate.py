#!/usr/bin/env python3
"""Validate the normalized context package before PPT Strategist execution.

Boundary: deterministic standalone Skill validation. It checks artifact
closure, fingerprints, routed member receipts, topic coverage and evidence
links. It does not assess research truth, call Skills/models/providers, author
content, or write Catalyst product state.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
from typing import Any


SCRIPTS_ROOT = Path(__file__).resolve().parents[1]
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

from language_purity import (  # noqa: E402
    chinese_language_active,
    nonessential_english_metric_phrase,
    presentation_language,
)


SKILL_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_ROOT = (
    SKILL_ROOT / "assets" / "templates"
    if (SKILL_ROOT / "assets" / "templates").is_dir()
    else SKILL_ROOT / "templates"
)
CATALOG = TEMPLATE_ROOT / "context-route-catalog.json"
USABLE_FACT_STATUS = {"verified", "qualified"}
TOPIC_STATUS = {"covered", "accepted-limitation"}
ROUTES = {"direct-transform", "bounded-research", "research-build"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def canonical_sha256(payload: object) -> str:
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def load_route_selector():
    path = SKILL_ROOT / "scripts" / "plan" / "select_context_route.py"
    spec = importlib.util.spec_from_file_location(
        "catalyst_context_route_selector_for_package_gate", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load context route selector: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ROUTE_SELECTOR = load_route_selector()


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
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


def nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def parse_timestamp(value: object) -> bool:
    if not nonempty(value):
        return False
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None


def safe_project_file(project: Path, raw_path: object) -> Path | None:
    if not nonempty(raw_path):
        return None
    path = Path(str(raw_path))
    if path.is_absolute():
        return None
    resolved = (project / path).resolve()
    try:
        resolved.relative_to(project)
    except ValueError:
        return None
    return resolved


def fact_items(payload: dict[str, Any], failures: list[str]) -> list[dict[str, Any]]:
    items = payload.get("facts")
    if not isinstance(items, list):
        failures.append("facts.json facts must be an array")
        return []
    result: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            failures.append(f"facts[{index}] must be an object")
            continue
        fact_id = item.get("id")
        if not nonempty(fact_id):
            failures.append(f"facts[{index}].id must be non-empty text")
            continue
        if fact_id in seen:
            failures.append(f"duplicate fact id: {fact_id}")
        seen.add(str(fact_id))
        result.append(item)
    return result


def validate_fact_language(
    spec: dict[str, Any],
    facts_by_id: dict[str, dict[str, Any]],
    failures: list[str],
) -> None:
    """Reject only ordinary translatable English in usable Chinese facts."""
    language = presentation_language(spec)
    if not chinese_language_active(language):
        return
    for fact_id, fact in facts_by_id.items():
        if fact.get("status") not in USABLE_FACT_STATUS:
            continue
        for field in ("period", "unit", "value"):
            phrase = nonessential_english_metric_phrase(fact.get(field))
            if phrase:
                failures.append(
                    f"usable Chinese fact {fact_id}.{field} contains translatable "
                    f"English metric phrase {phrase!r}"
                )


def validate_receipts(
    project: Path,
    route_plan: dict[str, Any],
    failures: list[str],
) -> None:
    tasks = route_plan.get("selected_tasks")
    if not isinstance(tasks, list):
        failures.append("context route plan selected_tasks must be an array")
        return
    receipt_dir = project / "analysis" / "context-orchestration" / "member-receipts"
    route_plan_path = project / "analysis" / "context-orchestration" / "context_route_plan.json"
    route_hash = sha256(route_plan_path) if route_plan_path.is_file() else None
    route = route_plan.get("route")
    if route in {"direct-transform", "bounded-research"}:
        if tasks:
            failures.append(f"{route} route cannot contain selected tasks")
        if receipt_dir.is_dir() and any(receipt_dir.glob("*.json")):
            failures.append(f"{route} route cannot contain member receipts")
        return
    if not tasks:
        failures.append("research-build route requires selected tasks")
        return
    research_plan_path = project / "research_plan.json"
    research_plan = load_object(research_plan_path, failures, "research plan")
    question_items = research_plan.get("questions") if research_plan is not None else None
    question_meta = {
        str(item.get("question_id")): item
        for item in question_items or []
        if isinstance(item, dict) and nonempty(item.get("question_id"))
    }
    seen_tasks: set[str] = set()
    for task in tasks:
        if not isinstance(task, dict):
            failures.append("selected task must be an object")
            continue
        task_id = task.get("task_id")
        if not nonempty(task_id):
            failures.append("selected task needs task_id")
            continue
        if task_id in seen_tasks:
            failures.append(f"duplicate selected task_id: {task_id}")
        seen_tasks.add(str(task_id))
        receipt_path = receipt_dir / f"{task_id}.json"
        receipt = load_object(receipt_path, failures, f"member receipt {task_id}")
        if receipt is None:
            continue
        if receipt.get("schema_version") != 1:
            failures.append(f"member receipt {task_id} schema_version must be 1")
        if receipt.get("task_id") != task_id:
            failures.append(f"member receipt {task_id} task_id mismatch")
        if receipt.get("skill_id") != task.get("skill_id"):
            failures.append(f"member receipt {task_id} skill_id mismatch")
        if receipt.get("required_capability") != task.get("required_capability"):
            failures.append(f"member receipt {task_id} required_capability mismatch")
        if receipt.get("status") != "completed":
            failures.append(f"member receipt {task_id} is not completed")
        if receipt.get("route_plan_sha256") != route_hash:
            failures.append(f"member receipt {task_id} is stale for context route plan")
        if not parse_timestamp(receipt.get("completed_at")):
            failures.append(f"member receipt {task_id} completed_at must be timezone-aware ISO 8601")
        expected_gaps = {str(item) for item in task.get("gap_ids", [])}
        resolved_gaps = (
            {str(item) for item in receipt.get("resolved_gap_ids", [])}
            if isinstance(receipt.get("resolved_gap_ids"), list)
            else set()
        )
        unresolved_gaps = (
            {str(item) for item in receipt.get("unresolved_gap_ids", [])}
            if isinstance(receipt.get("unresolved_gap_ids"), list)
            else set()
        )
        if resolved_gaps & unresolved_gaps:
            failures.append(f"member receipt {task_id} resolves and retains the same gap")
        if expected_gaps != resolved_gaps | unresolved_gaps:
            failures.append(
                f"member receipt {task_id} must disposition every assigned gap exactly once"
            )
        budget_question_ids = receipt.get("budget_exhausted_supporting_question_ids")
        if not isinstance(budget_question_ids, list):
            budget_question_ids = []
        budget_gap_ids: set[str] = set()
        assigned_questions = {str(item) for item in task.get("question_ids", [])}
        for question_id in budget_question_ids:
            question_key = str(question_id)
            question = question_meta.get(question_key)
            if question_key not in assigned_questions or question is None:
                failures.append(
                    f"member receipt {task_id} has unknown budget-exhausted question {question_key}"
                )
                continue
            if question.get("criticality") != "supporting":
                failures.append(
                    f"member receipt {task_id} cannot budget-exhaust critical question {question_key}"
                )
            gap_id = question.get("gap_id")
            if nonempty(gap_id):
                budget_gap_ids.add(str(gap_id))
        if unresolved_gaps != budget_gap_ids:
            failures.append(
                f"member receipt {task_id} unresolved gaps must be budget-exhausted supporting gaps"
            )
        outputs = receipt.get("outputs")
        if not isinstance(outputs, list) or not outputs:
            failures.append(f"member receipt {task_id} needs at least one output")
            continue
        for index, output in enumerate(outputs):
            if not isinstance(output, dict):
                failures.append(f"member receipt {task_id} outputs[{index}] must be an object")
                continue
            output_path = safe_project_file(project, output.get("path"))
            if output_path is None:
                failures.append(f"member receipt {task_id} output path must be relative and remain inside project")
            elif not output_path.is_file():
                failures.append(f"member receipt {task_id} output file is missing: {output_path}")
            elif output.get("sha256") != sha256(output_path):
                failures.append(f"member receipt {task_id} output hash mismatch: {output_path}")


def validate_package(project: Path) -> dict[str, Any]:
    failures: list[str] = []
    paths = {
        "presentation_spec": project / "presentation_spec.json",
        "preference_report": project / "analysis" / "preference_confirmation_report.json",
        "context_assessment": project / "context_assessment.json",
        "research_plan": project / "research_plan.json",
        "route_plan": project / "analysis" / "context-orchestration" / "context_route_plan.json",
        "coverage_report": project / "coverage_report.json",
        "facts": project / "facts.json",
        "evidence_map": project / "evidence_map.json",
        "research_manuscript": project / "research_manuscript.md",
    }
    spec = load_object(paths["presentation_spec"], failures, "presentation_spec")
    preference = load_object(paths["preference_report"], failures, "preference confirmation report")
    assessment = load_object(paths["context_assessment"], failures, "context assessment")
    research_plan = None
    if paths["research_plan"].is_file():
        research_plan = load_object(paths["research_plan"], failures, "research plan")
    route_plan = load_object(paths["route_plan"], failures, "context route plan")
    coverage = load_object(paths["coverage_report"], failures, "coverage report")
    facts_payload = load_object(paths["facts"], failures, "facts")
    evidence = load_object(paths["evidence_map"], failures, "evidence map")

    if not paths["research_manuscript"].is_file():
        failures.append(f"missing research manuscript: {paths['research_manuscript']}")
    elif not paths["research_manuscript"].read_text(encoding="utf-8").strip():
        failures.append("research_manuscript.md must not be empty")

    if preference is not None:
        if preference.get("status") != "passed":
            failures.append("preference confirmation report did not pass")
        if paths["presentation_spec"].is_file() and preference.get("presentation_spec_sha256") != sha256(paths["presentation_spec"]):
            failures.append("preference confirmation report is stale")

    if route_plan is not None:
        if route_plan.get("route") not in ROUTES:
            failures.append("context route plan route is invalid")
        if route_plan.get("status") != "passed":
            failures.append("context route plan did not pass")
        fingerprints = route_plan.get("source_fingerprints")
        if not isinstance(fingerprints, dict):
            failures.append("context route plan has no source fingerprints")
        else:
            expected = {
                "presentation_spec_sha256": paths["presentation_spec"],
                "context_assessment_sha256": paths["context_assessment"],
                "route_catalog_sha256": CATALOG,
            }
            for key, path in expected.items():
                if not path.is_file() or fingerprints.get(key) != sha256(path):
                    failures.append(f"context route plan is stale for {key}")
            research_hash = fingerprints.get("research_plan_sha256")
            if route_plan.get("route") in {"bounded-research", "research-build"}:
                if not paths["research_plan"].is_file() or research_hash != sha256(paths["research_plan"]):
                    failures.append("context route plan is stale for research_plan_sha256")
            elif paths["research_plan"].exists() or research_hash is not None:
                failures.append("direct-transform route cannot retain research_plan.json")
        if spec is not None and assessment is not None:
            selector_fingerprints = {
                "presentation_spec_sha256": sha256(paths["presentation_spec"]),
                "context_assessment_sha256": sha256(paths["context_assessment"]),
                "research_plan_sha256": (
                    sha256(paths["research_plan"])
                    if paths["research_plan"].is_file()
                    else None
                ),
                "route_catalog_sha256": sha256(CATALOG),
            }
            recomputed_route = ROUTE_SELECTOR.build_route_plan(
                spec,
                assessment,
                research_plan,
                json.loads(CATALOG.read_text(encoding="utf-8")),
                selector_fingerprints,
            )
            if recomputed_route.get("status") != "passed":
                failures.extend(
                    f"recomputed context route: {item}"
                    for item in recomputed_route.get("failures", [])
                )
            for field in (
                "status",
                "route",
                "source_fingerprints",
                "selected_tasks",
                "unresolved_gaps",
            ):
                if route_plan.get(field) != recomputed_route.get(field):
                    failures.append(f"context route plan does not match recomputed {field}")
        validate_receipts(project, route_plan, failures)

    assessment_topics: dict[str, dict[str, Any]] = {}
    assessment_gaps: dict[str, dict[str, Any]] = {}
    if assessment is not None:
        if assessment.get("schema_version") != 1:
            failures.append("context assessment schema_version must be 1")
        topics = assessment.get("required_topics")
        if not isinstance(topics, list) or not topics:
            failures.append("context assessment required_topics must be a non-empty array")
        else:
            for topic in topics:
                if not isinstance(topic, dict) or not nonempty(topic.get("topic_id")):
                    failures.append("context assessment topic needs topic_id")
                else:
                    topic_id = str(topic["topic_id"])
                    if topic_id in assessment_topics:
                        failures.append(f"duplicate context assessment topic: {topic_id}")
                    assessment_topics[topic_id] = topic
        gaps = assessment.get("gaps")
        if not isinstance(gaps, list):
            failures.append("context assessment gaps must be an array")
        else:
            for index, gap in enumerate(gaps):
                if not isinstance(gap, dict) or not nonempty(gap.get("gap_id")):
                    failures.append(f"context assessment gaps[{index}] needs gap_id")
                    continue
                gap_id = str(gap["gap_id"])
                if gap_id in assessment_gaps:
                    failures.append(f"duplicate context assessment gap: {gap_id}")
                assessment_gaps[gap_id] = gap
                if gap.get("topic_id") not in assessment_topics:
                    failures.append(f"gap {gap_id} references unknown topic")

    facts = fact_items(facts_payload, failures) if facts_payload is not None else []
    facts_by_id = {str(item["id"]): item for item in facts if nonempty(item.get("id"))}
    validate_fact_language(spec, facts_by_id, failures)
    source_ids: set[str] = set()
    mapped_facts: set[str] = set()
    mappings_by_fact: dict[str, list[dict[str, Any]]] = {}
    if evidence is not None:
        sources = evidence.get("sources")
        mappings = evidence.get("mappings")
        if not isinstance(sources, list):
            failures.append("evidence_map sources must be an array")
        else:
            source_ids = {str(item.get("source_id")) for item in sources if isinstance(item, dict) and nonempty(item.get("source_id"))}
        if not isinstance(mappings, list):
            failures.append("evidence_map mappings must be an array")
        else:
            for mapping in mappings:
                if not isinstance(mapping, dict):
                    failures.append("evidence mapping must be an object")
                    continue
                fact_id = mapping.get("fact_id")
                source_id = mapping.get("source_id")
                if fact_id not in facts_by_id:
                    failures.append(f"evidence mapping references unknown fact: {fact_id}")
                if source_id not in source_ids:
                    failures.append(f"evidence mapping references unknown source: {source_id}")
                if nonempty(fact_id) and source_id in source_ids:
                    mapped_facts.add(str(fact_id))
                    mappings_by_fact.setdefault(str(fact_id), []).append(mapping)

    for fact_id, fact in facts_by_id.items():
        if fact.get("status") not in USABLE_FACT_STATUS:
            continue
        if fact.get("fact_type") != "derived":
            if fact_id not in mapped_facts:
                failures.append(f"usable fact {fact_id} has no evidence mapping")
            continue
        derivation = fact.get("derivation")
        inputs = derivation.get("input_fact_ids") if isinstance(derivation, dict) else None
        if not isinstance(inputs, list) or not inputs:
            failures.append(f"derived fact {fact_id} needs derivation.input_fact_ids")
            continue
        input_sources: set[str] = set()
        for input_id in inputs:
            input_fact = facts_by_id.get(str(input_id))
            if input_fact is None:
                failures.append(f"derived fact {fact_id} references unknown input fact {input_id}")
                continue
            if input_fact.get("status") not in USABLE_FACT_STATUS:
                failures.append(
                    f"derived fact {fact_id} input {input_id} is not verified or qualified"
                )
            input_mappings = mappings_by_fact.get(str(input_id), [])
            if not input_mappings:
                failures.append(f"derived fact {fact_id} input {input_id} has no evidence mapping")
            input_sources.update(
                str(mapping["source_id"])
                for mapping in input_mappings
                if nonempty(mapping.get("source_id"))
            )
        lineage_mappings = [
            mapping
            for mapping in mappings_by_fact.get(fact_id, [])
            if mapping.get("evidence_kind") == "derived-lineage"
        ]
        lineage_sources = {
            str(mapping["source_id"])
            for mapping in lineage_mappings
            if nonempty(mapping.get("source_id"))
        }
        if lineage_sources != input_sources:
            failures.append(
                f"derived fact {fact_id} evidence lineage does not match its input sources"
            )
        for mapping in lineage_mappings:
            if {str(item) for item in mapping.get("input_fact_ids", [])} != {
                str(item) for item in inputs
            }:
                failures.append(
                    f"derived fact {fact_id} evidence mapping input_fact_ids mismatch"
                )

    covered_topics: set[str] = set()
    used_fact_ids: set[str] = set()
    resolved_gap_ids: set[str] = set()
    if coverage is not None:
        if route_plan is not None and coverage.get("route") != route_plan.get("route"):
            failures.append("coverage report route does not match context route plan")
        if coverage.get("gate_status") != "pass":
            failures.append("coverage report gate_status must be pass")
        if coverage.get("blocking_gaps") not in ([], None):
            failures.append("coverage report retains blocking gaps")
        topics = coverage.get("required_topics")
        if not isinstance(topics, list):
            failures.append("coverage report required_topics must be an array")
        else:
            for index, item in enumerate(topics):
                if not isinstance(item, dict):
                    failures.append(f"coverage required_topics[{index}] must be an object")
                    continue
                topic_id = item.get("topic_id")
                status = item.get("status")
                if topic_id not in assessment_topics:
                    failures.append(f"coverage report references unknown topic: {topic_id}")
                    continue
                covered_topics.add(str(topic_id))
                if status not in TOPIC_STATUS:
                    failures.append(f"topic {topic_id} is not covered or accepted-limitation")
                if status == "accepted-limitation" and assessment_topics[str(topic_id)].get("criticality") == "critical":
                    failures.append(f"critical topic {topic_id} cannot be accepted as a limitation")
                supporting = item.get("supporting_fact_ids")
                if status == "covered" and (not isinstance(supporting, list) or not supporting):
                    failures.append(f"covered topic {topic_id} needs supporting_fact_ids")
                if isinstance(supporting, list):
                    used_fact_ids.update(str(fact_id) for fact_id in supporting)
                resolved = item.get("resolved_gap_ids", [])
                if not isinstance(resolved, list):
                    failures.append(f"topic {topic_id} resolved_gap_ids must be an array")
                else:
                    for gap_id in resolved:
                        gap_key = str(gap_id)
                        gap = assessment_gaps.get(gap_key)
                        if gap is None:
                            failures.append(f"topic {topic_id} resolves unknown gap {gap_key}")
                        elif gap.get("topic_id") != topic_id:
                            failures.append(
                                f"topic {topic_id} resolves gap {gap_key} owned by {gap.get('topic_id')}"
                            )
                        resolved_gap_ids.add(gap_key)
    missing_topics = sorted(set(assessment_topics) - covered_topics)
    if missing_topics:
        failures.append(f"coverage report is missing required topics: {missing_topics}")

    for fact_id in sorted(used_fact_ids):
        fact = facts_by_id.get(fact_id)
        if fact is None:
            failures.append(f"coverage report references unknown fact: {fact_id}")
            continue
        if fact.get("status") not in USABLE_FACT_STATUS:
            failures.append(f"used fact {fact_id} is not verified or qualified")
        if fact_id not in mapped_facts:
            failures.append(f"used fact {fact_id} has no evidence mapping")

    if route_plan is not None:
        assigned_gaps = {
            str(gap_id)
            for task in route_plan.get("selected_tasks", [])
            if isinstance(task, dict)
            for gap_id in task.get("gap_ids", [])
        }
        unresolved = assigned_gaps - resolved_gap_ids
        if unresolved:
            failures.append(f"coverage report does not close routed gaps: {sorted(unresolved)}")

        open_gaps = {
            gap_id for gap_id, gap in assessment_gaps.items()
            if gap.get("status") == "open"
        }
        if route_plan.get("route") == "direct-transform" and open_gaps:
            failures.append("direct-transform cannot retain open context gaps")
        if route_plan.get("route") == "bounded-research":
            missing_resolution = open_gaps - resolved_gap_ids
            if missing_resolution:
                failures.append(
                    f"bounded research does not resolve open gaps: {sorted(missing_resolution)}"
                )
        if route_plan.get("route") == "research-build":
            missing_assignments = open_gaps - assigned_gaps
            extra_assignments = assigned_gaps - open_gaps
            if missing_assignments:
                failures.append(
                    f"research route does not assign open gaps: {sorted(missing_assignments)}"
                )
            if extra_assignments:
                failures.append(
                    f"research route assigns non-open gaps: {sorted(extra_assignments)}"
                )
            missing_resolution = open_gaps - resolved_gap_ids
            if missing_resolution:
                failures.append(
                    f"coverage report does not resolve open gaps: {sorted(missing_resolution)}"
                )

    source_fingerprints = {
        key: sha256(path) if path.is_file() else None
        for key, path in paths.items()
    }
    return {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "route": route_plan.get("route") if route_plan else None,
        "required_topic_count": len(assessment_topics),
        "used_fact_count": len(used_fact_ids),
        "source_fingerprints": source_fingerprints,
        "package_sha256": canonical_sha256(source_fingerprints),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate the PPT Context Orchestrator package.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    project = args.project.resolve()
    report = validate_package(project)
    output = args.output or project / "analysis" / "context_package_report.json"
    output = output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst context package gate: {report['status']}")
        print(f"- route: {report['route']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
