"""Boundary: workflow dependency context; assembles existing authorities without deciding PPT lifecycle behavior."""

from __future__ import annotations

from dataclasses import dataclass
from scripts.author.workflow.store import WorkflowStore


@dataclass(frozen=True)
class WorkflowContext:
    """Dependencies shared by every lifecycle Stage without domain knowledge."""

    store: WorkflowStore
