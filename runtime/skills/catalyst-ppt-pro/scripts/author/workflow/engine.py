"""Boundary: generic workflow continuation engine; contains no PPT domain semantics."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from scripts.author.workflow.model import Transition


class WorkflowEngine:
    def first_stage_result(
        self,
        stages: tuple[object, ...],
        capability: str,
        *args: object,
    ) -> Any | None:
        for stage in stages:
            operation = getattr(stage, capability, None)
            if not callable(operation):
                continue
            result = operation(*args)
            if result is not None:
                return result
        return None

    def resolve(
        self,
        transition: Transition,
        continuations: Mapping[str, Callable[[], dict[str, Any]]],
    ) -> dict[str, Any]:
        if transition.continuation is None:
            return transition.value
        continuation = continuations.get(transition.continuation)
        if continuation is None:
            raise RuntimeError(
                f"workflow continuation is not declared: {transition.continuation}"
            )
        return continuation()
