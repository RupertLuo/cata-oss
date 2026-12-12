"""Boundary: generic workflow-kernel values; contains no PPT or lifecycle-stage semantics."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class Transition:
    """One Stage result plus an optional kernel-owned continuation."""

    value: dict[str, Any]
    continuation: str | None = None

    @classmethod
    def complete(cls, value: dict[str, Any]) -> "Transition":
        return cls(value=value)

    @classmethod
    def continue_with(
        cls,
        continuation: str,
        value: dict[str, Any] | None = None,
    ) -> "Transition":
        return cls(value=value or {}, continuation=continuation)
