#!/usr/bin/env python3
"""Boundary: deterministic PPT Pro Context contract authority.

Owns completion schemas, canonical machine wrappers, and complete semantic
diagnostics. It does not research, select conclusions, resolve conflicts, or
decide whether evidence is persuasive.
"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any


CONTEXT_CONTRACT_SCHEMA = "catalyst.ppt-context-contract.v1"
CONTEXT_PACKAGE_CONTRACT_SCHEMA = "catalyst.ppt-context-package-contract.v1"
CRITICALITIES = ("critical", "supporting")
SOURCE_SCOPES = ("provided-materials", "public-research", "private-required")
REQUESTED_OUTPUTS = ("facts", "evidence", "analysis", "calculation", "limitations")
FACT_STATUSES = ("verified", "qualified", "unverified", "conflicted")
FACT_TYPES = ("researched", "provided", "derived")
TOPIC_STATUSES = ("covered", "limited", "blocked")


def _read_object(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def _text(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _token(value: object) -> str:
    return "_".join(
        part for part in re.split(r"[\s_-]+", str(value or "").strip().casefold()) if part
    )


def _gap_types(project: Path) -> tuple[str, ...]:
    path = Path(__file__).resolve().parents[2] / "assets/templates/context-route-catalog.json"
    payload = _read_object(path) or {}
    values = {
        str(value)
        for route in payload.get("routes", [])
        if isinstance(route, dict)
        for value in route.get("gap_types", [])
        if _text(value)
    }
    return tuple(sorted(values))


def context_plan_completion_schema(project: Path) -> dict[str, object]:
    gap_types = list(_gap_types(project))
    gap = {
        "type": "object",
        "required": ["gap_type", "objective"],
        "properties": {
            "gap_type": {"type": "string", "enum": gap_types},
            "objective": {"type": "string", "minLength": 1},
            "question": {"type": "string", "minLength": 1},
            "source_scope": {"type": "string", "enum": list(SOURCE_SCOPES)},
            "criticality": {"type": "string", "enum": list(CRITICALITIES)},
            "completion_criteria": {"type": "array", "items": {"type": "string"}},
            "requested_outputs": {
                "type": "array",
                "items": {"type": "string", "enum": list(REQUESTED_OUTPUTS)},
            },
        },
        "additionalProperties": False,
    }
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Catalyst PPT Pro Context-plan semantic completion",
        "type": "object",
        "required": ["topics"],
        "properties": {
            "topics": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "required": ["topic", "criticality", "gaps"],
                    "properties": {
                        "topic": {"type": "string", "minLength": 1},
                        "criticality": {"type": "string", "enum": list(CRITICALITIES)},
                        "gaps": {"type": "array", "items": gap},
                    },
                    "additionalProperties": False,
                },
            }
        },
        "additionalProperties": False,
    }


def context_package_completion_schema(project: Path) -> dict[str, object]:
    assessment = _read_object(project / "context_assessment.json") or {}
    topic_ids = [
        str(item["topic_id"])
        for item in assessment.get("required_topics", [])
        if isinstance(item, dict) and _text(item.get("topic_id"))
    ]
    gap_ids = [
        str(item["gap_id"])
        for item in assessment.get("gaps", [])
        if isinstance(item, dict) and _text(item.get("gap_id"))
    ]
    source_item = {
        "type": "object",
        "required": ["source_key", "title", "url_or_file"],
        "properties": {
            "source_key": {"type": "string", "minLength": 1},
            "title": {"type": "string", "minLength": 1},
            "url_or_file": {"type": "string", "minLength": 1},
        },
        "additionalProperties": True,
    }
    evidence_item = {
        "type": "object",
        "required": ["source_key", "locator", "supports"],
        "properties": {
            "source_key": {"type": "string", "minLength": 1},
            "locator": {"type": "string", "minLength": 1},
            "supports": {"type": "string", "minLength": 1},
        },
        "additionalProperties": False,
    }
    fact_item = {
        "type": "object",
        "required": ["fact_key", "claim", "status", "fact_type"],
        "properties": {
            "fact_key": {"type": "string", "minLength": 1},
            "claim": {"type": "string", "minLength": 1},
            "status": {"type": "string", "enum": list(FACT_STATUSES)},
            "fact_type": {"type": "string", "enum": list(FACT_TYPES)},
            "evidence": {"type": "array", "items": evidence_item},
            "input_fact_keys": {"type": "array", "items": {"type": "string"}},
            "period": {},
            "unit": {},
            "value": {},
            "derivation": {"type": "object"},
        },
        "additionalProperties": False,
    }
    topic_item = {
        "type": "object",
        "required": ["topic_id", "status", "supporting_fact_keys", "resolved_gap_ids"],
        "properties": {
            "topic_id": {"type": "string", "enum": topic_ids},
            "status": {"type": "string", "enum": list(TOPIC_STATUSES)},
            "supporting_fact_keys": {"type": "array", "items": {"type": "string"}},
            "resolved_gap_ids": {"type": "array", "items": {"enum": gap_ids}},
            "gap": {"type": ["string", "null"]},
            "resolution": {"type": ["string", "null"]},
        },
        "additionalProperties": False,
    }
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Catalyst PPT Pro Context-package semantic completion",
        "type": "object",
        "required": ["research_manuscript", "sources", "facts", "topics"],
        "properties": {
            "research_manuscript": {"type": "string", "minLength": 1},
            "sources": {"type": "array", "minItems": 1, "items": source_item},
            "facts": {"type": "array", "minItems": 1, "items": fact_item},
            "topics": {
                "type": "array",
                "minItems": len(topic_ids),
                "maxItems": len(topic_ids),
                "description": f"one item for each topic_id: {topic_ids}",
                "items": topic_item,
            },
            "contradictions": {"type": "array"},
            "stale_items": {"type": "array"},
            "accepted_limitations": {"type": "array"},
            "blocking_gaps": {"type": "array", "items": {"enum": gap_ids}},
        },
        "additionalProperties": False,
    }


def canonical_context_plan_completion(payload: dict[str, object]) -> dict[str, object]:
    return {"schema": CONTEXT_CONTRACT_SCHEMA, "topics": payload.get("topics", [])}


def canonical_context_package_completion(payload: dict[str, object]) -> tuple[str, dict[str, object]]:
    manuscript = str(payload.get("research_manuscript") or "").strip()
    contract = {
        "schema": CONTEXT_PACKAGE_CONTRACT_SCHEMA,
        **{key: payload.get(key, []) for key in (
            "sources", "facts", "topics", "contradictions", "stale_items",
            "accepted_limitations", "blocking_gaps",
        )},
    }
    return manuscript, contract


def context_plan_semantic_input_issues(project: Path) -> list[str]:
    contract = _read_object(project / "analysis/context_contract.json")
    if contract is None:
        return ["analysis/context_contract.json: expected a JSON object generated by complete-context-plan"]
    issues: list[str] = []
    if contract.get("schema") != CONTEXT_CONTRACT_SCHEMA:
        issues.append(f"schema: expected compiler-owned value {CONTEXT_CONTRACT_SCHEMA!r}")
    topics = contract.get("topics")
    if not isinstance(topics, list) or not topics:
        return [*issues, "topics: expected a non-empty array of semantic topics"]
    allowed_gaps = set(_gap_types(project))
    for ti, topic in enumerate(topics):
        base = f"topics[{ti}]"
        if not isinstance(topic, dict):
            issues.append(f"{base}: expected an object")
            continue
        if not _text(topic.get("topic")):
            issues.append(f"{base}.topic: expected non-empty topic text")
        if "criticality" in topic and topic.get("criticality") not in CRITICALITIES:
            issues.append(f"{base}.criticality: got {topic.get('criticality')!r}; allowed values: {list(CRITICALITIES)}")
        gaps = topic.get("gaps", [])
        shorthand = _text(topic.get("gap_type"))
        if not isinstance(gaps, list):
            issues.append(f"{base}.gaps: expected an array; use [] when the topic has no gap")
            gaps = []
        semantic_gaps = [topic] if shorthand else gaps
        for gi, gap in enumerate(semantic_gaps):
            path = base if shorthand else f"{base}.gaps[{gi}]"
            if not isinstance(gap, dict):
                issues.append(f"{path}: expected an object")
                continue
            gap_type = _token(gap.get("gap_type"))
            if gap_type not in allowed_gaps:
                issues.append(f"{path}.gap_type: got {gap.get('gap_type')!r}; allowed values: {sorted(allowed_gaps)}")
            if not _text(gap.get("objective")):
                issues.append(f"{path}.objective: expected a non-empty research objective")
            source_scope = str(gap.get("source_scope") or "").strip().replace("_", "-")
            if "source_scope" in gap and source_scope not in SOURCE_SCOPES:
                issues.append(f"{path}.source_scope: got {gap.get('source_scope')!r}; allowed values: {list(SOURCE_SCOPES)}")
    return issues


def context_package_semantic_input_issues(project: Path) -> list[str]:
    issues: list[str] = []
    manuscript = project / "research_manuscript.md"
    if not manuscript.is_file() or not manuscript.read_text(encoding="utf-8").strip():
        issues.append("research_manuscript: expected non-empty semantic synthesis text")
    contract = _read_object(project / "analysis/context_package_contract.json")
    if contract is None:
        return [*issues, "analysis/context_package_contract.json: expected a JSON object generated by complete-context-package"]
    if contract.get("schema") != CONTEXT_PACKAGE_CONTRACT_SCHEMA:
        issues.append(f"schema: expected compiler-owned value {CONTEXT_PACKAGE_CONTRACT_SCHEMA!r}")
    sources = contract.get("sources")
    facts = contract.get("facts")
    topics = contract.get("topics")
    if not isinstance(sources, list) or not sources:
        issues.append("sources: expected a non-empty array")
        sources = []
    if not isinstance(facts, list) or not facts:
        issues.append("facts: expected a non-empty array")
        facts = []
    if not isinstance(topics, list) or not topics:
        issues.append("topics: expected one coverage item per required topic")
        topics = []
    source_keys: set[str] = set()
    for index, source in enumerate(sources):
        base = f"sources[{index}]"
        if not isinstance(source, dict):
            issues.append(f"{base}: expected an object"); continue
        key = str(source.get("source_key") or "")
        if not key:
            issues.append(f"{base}.source_key: expected a non-empty local key")
        elif key in source_keys:
            issues.append(f"{base}.source_key: duplicate value {key!r}; keys must be unique")
        source_keys.add(key)
        for field in ("title", "url_or_file"):
            if not _text(source.get(field)):
                issues.append(f"{base}.{field}: expected non-empty source metadata")
    fact_keys: set[str] = set()
    usable_fact_keys: set[str] = set()
    facts_by_key: dict[str, dict[str, Any]] = {}
    for index, fact in enumerate(facts):
        base = f"facts[{index}]"
        if not isinstance(fact, dict):
            issues.append(f"{base}: expected an object"); continue
        key = str(fact.get("fact_key") or "")
        if not key:
            issues.append(f"{base}.fact_key: expected a non-empty local key")
        elif key in fact_keys:
            issues.append(f"{base}.fact_key: duplicate value {key!r}; keys must be unique")
        fact_keys.add(key)
        if key:
            facts_by_key[key] = fact
        if not _text(fact.get("claim")):
            issues.append(f"{base}.claim: expected a non-empty factual claim")
        if fact.get("status") not in FACT_STATUSES:
            issues.append(f"{base}.status: got {fact.get('status')!r}; allowed values: {list(FACT_STATUSES)}")
        elif fact.get("status") in {"verified", "qualified"}:
            usable_fact_keys.add(key)
        fact_type = fact.get("fact_type")
        if fact_type not in FACT_TYPES:
            issues.append(f"{base}.fact_type: got {fact_type!r}; allowed values: {list(FACT_TYPES)}")
        if fact_type == "derived":
            inputs = fact.get("input_fact_keys")
            if not isinstance(inputs, list) or not inputs:
                issues.append(f"{base}.input_fact_keys: derived facts require a non-empty array")
            else:
                for ii, value in enumerate(inputs):
                    if value not in {str(item.get('fact_key')) for item in facts if isinstance(item, dict)}:
                        issues.append(f"{base}.input_fact_keys[{ii}]: unknown fact_key {value!r}")
            derivation = fact.get("derivation")
            if not isinstance(derivation, dict) or not derivation:
                issues.append(
                    f"{base}.derivation: derived facts require non-empty method or formula metadata"
                )
        else:
            evidence = fact.get("evidence")
            if not isinstance(evidence, list) or not evidence:
                issues.append(f"{base}.evidence: researched/provided facts require evidence")
                evidence = []
            for ei, item in enumerate(evidence):
                path = f"{base}.evidence[{ei}]"
                if not isinstance(item, dict):
                    issues.append(f"{path}: expected an object"); continue
                if item.get("source_key") not in source_keys:
                    issues.append(f"{path}.source_key: unknown source_key {item.get('source_key')!r}")
                for field in ("locator", "supports"):
                    if not _text(item.get(field)):
                        issues.append(f"{path}.{field}: expected non-empty evidence detail")
    for index, fact in enumerate(facts):
        if not isinstance(fact, dict) or fact.get("fact_type") != "derived":
            continue
        for input_key in fact.get("input_fact_keys", []):
            input_fact = facts_by_key.get(str(input_key))
            if input_fact is not None and input_fact.get("status") not in {
                "verified",
                "qualified",
            }:
                issues.append(
                    f"facts[{index}].input_fact_keys: input fact {input_key!r} "
                    "must be verified or qualified"
                )
    assessment = _read_object(project / "context_assessment.json") or {}
    expected_topics = {str(item.get("topic_id")) for item in assessment.get("required_topics", []) if isinstance(item, dict)}
    expected_gaps = {str(item.get("gap_id")) for item in assessment.get("gaps", []) if isinstance(item, dict)}
    seen: set[str] = set()
    for index, topic in enumerate(topics):
        base = f"topics[{index}]"
        if not isinstance(topic, dict):
            issues.append(f"{base}: expected an object"); continue
        topic_id = str(topic.get("topic_id") or "")
        if topic_id not in expected_topics:
            issues.append(f"{base}.topic_id: unknown value {topic_id!r}; allowed values: {sorted(expected_topics)}")
        seen.add(topic_id)
        if topic.get("status") not in TOPIC_STATUSES:
            issues.append(f"{base}.status: got {topic.get('status')!r}; allowed values: {list(TOPIC_STATUSES)}")
        if "supporting_fact_ids" in topic and "supporting_fact_keys" not in topic:
            issues.append(
                f"{base}.supporting_fact_ids: compiled IDs are not semantic input; "
                "semantic contract must use supporting_fact_keys"
            )
        support = topic.get("supporting_fact_keys")
        if not isinstance(support, list):
            issues.append(f"{base}.supporting_fact_keys: expected an array")
        else:
            for fi, value in enumerate(support):
                if value not in fact_keys:
                    issues.append(f"{base}.supporting_fact_keys[{fi}]: unknown fact_key {value!r}")
                elif value not in usable_fact_keys:
                    issues.append(f"{base}.supporting_fact_keys[{fi}]: fact {value!r} is not verified or qualified")
        resolved = topic.get("resolved_gap_ids", [])
        if not isinstance(resolved, list):
            issues.append(f"{base}.resolved_gap_ids: expected an array")
        else:
            for gi, value in enumerate(resolved):
                if value not in expected_gaps:
                    issues.append(f"{base}.resolved_gap_ids[{gi}]: unknown gap_id {value!r}")
    missing = sorted(expected_topics - seen)
    if missing:
        issues.append(f"topics: missing required topic_id values {missing}")
    return issues
