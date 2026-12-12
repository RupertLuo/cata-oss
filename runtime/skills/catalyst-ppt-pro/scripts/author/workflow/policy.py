"""Boundary: generic stage policy and declared-path helpers; contains no PPT domain semantics."""

from __future__ import annotations

from pathlib import Path
from typing import Callable, Mapping


def resource_policy(
    project: Path,
    stage: str,
    *,
    route: str,
    policies: Mapping[str, object],
    skill_root: Path,
    forbidden: list[str],
    instruction: str,
) -> dict[str, object]:
    policy = policies.get(stage)
    resources = policy.get("resources") if isinstance(policy, dict) else None
    project_inputs = policy.get("project_inputs") if isinstance(policy, dict) else None
    relative_resources = resources.get(route) if isinstance(resources, dict) else None
    if relative_resources is None or not isinstance(project_inputs, list):
        raise RuntimeError(f"unsupported workflow resource stage: {stage}")
    return {
        "route": route,
        "stage": stage,
        "read_exactly": [str(skill_root / item) for item in relative_resources],
        "project_inputs": [str(project / item) for item in project_inputs],
        "forbid_broad_skill_reads": True,
        "forbidden": list(forbidden),
        "instruction": instruction,
    }


def project_argv(
    project: Path,
    command: str,
    engine_entry: Path,
    python_executable: str,
) -> list[str]:
    return [python_executable, str(engine_entry), "project", command, str(project)]


def declared_argv(payload: Mapping[str, object]) -> list[str]:
    existing = payload.get("argv")
    if isinstance(existing, list) and all(isinstance(item, str) for item in existing):
        return list(existing)
    main_action = payload.get("main_action")
    if isinstance(main_action, dict):
        action_argv = main_action.get("argv")
        if isinstance(action_argv, list) and all(
            isinstance(item, str) for item in action_argv
        ):
            return list(action_argv)
    return []


def has_declared_argv(payload: Mapping[str, object]) -> bool:
    if "argv" in payload:
        return True
    main_action = payload.get("main_action")
    return isinstance(main_action, dict) and "argv" in main_action


def declared_output_paths(payload: Mapping[str, object]) -> list[str]:
    existing = payload.get("output_paths")
    if isinstance(existing, list) and all(isinstance(item, str) for item in existing):
        return list(existing)
    main_action = payload.get("main_action")
    if isinstance(main_action, dict):
        declared = main_action.get("output_paths")
        if isinstance(declared, list) and all(isinstance(item, str) for item in declared):
            return list(declared)
    return []


def declared_paths(payload: Mapping[str, object], key: str) -> list[str]:
    existing = payload.get(key)
    if isinstance(existing, list) and all(isinstance(item, str) for item in existing):
        return list(existing)
    main_action = payload.get("main_action")
    if isinstance(main_action, dict):
        existing = main_action.get(key)
        if isinstance(existing, list) and all(isinstance(item, str) for item in existing):
            return list(existing)
    return []


def first_declared(
    resolvers: tuple[Callable[[], list[str]], ...],
) -> list[str]:
    for resolver in resolvers:
        values = resolver()
        if values:
            return values
    return []
