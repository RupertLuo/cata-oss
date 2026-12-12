#!/usr/bin/env python3
# Boundary: shared deterministic-failure receipt validation; owns no workflow transition, page mutation, or product state.
"""Validate the existing task-local deterministic-failure receipt contract.

This module is deliberately read-only. Workflow control remains the sole
writer and recovery authority; Planning, Authoring, and Closeout reuse this
small validator before mutating task artifacts.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


SCHEMA = "catalyst.ppt-deterministic-failure.v1"
RECOVERY_FINGERPRINT_ENV = "CATALYST_PPT_DETERMINISTIC_RECOVERY_FINGERPRINT"
ACTIVE_STATUSES = frozenset({"recovery-ready", "recovery-running", "terminal"})
STATUSES = ACTIVE_STATUSES | {"recovered"}


def receipt_path(project: Path) -> Path:
    return (
        project.resolve()
        / "analysis"
        / "workflow-control"
        / "deterministic_failure.json"
    )


def read_receipt(project: Path) -> dict[str, Any] | None:
    """Read one schema-valid receipt and fail closed on malformed state."""
    path = receipt_path(project)
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"deterministic failure receipt is invalid: {path}") from exc
    if not isinstance(value, dict) or value.get("schema") != SCHEMA:
        raise RuntimeError(f"deterministic failure receipt schema is invalid: {path}")
    status = value.get("status")
    if status not in STATUSES:
        raise RuntimeError(f"deterministic failure receipt status is invalid: {path}")
    if status == "recovered" and not (
        value.get("recovery_returncode") == 0
        and isinstance(value.get("recovery_attempts"), int)
        and value["recovery_attempts"] >= 1
    ):
        raise RuntimeError(
            f"deterministic failure recovered state has no controller proof: {path}"
        )
    return value


def require_mutation_allowed(project: Path, operation: str) -> None:
    """Allow mutation only with no failure receipt or controller-proven recovery."""
    try:
        receipt = read_receipt(project)
    except RuntimeError as exc:
        raise RuntimeError(f"cannot {operation}: {exc}") from exc
    if receipt is None or receipt["status"] == "recovered":
        return
    if (
        receipt["status"] == "recovery-running"
        and os.environ.get(RECOVERY_FINGERPRINT_ENV)
        == receipt.get("failure_fingerprint")
    ):
        return
    raise RuntimeError(
        f"cannot {operation}: deterministic failure status {receipt['status']} must "
        "be recovered through workflow control before candidate, page, or closeout "
        "mutation"
    )
