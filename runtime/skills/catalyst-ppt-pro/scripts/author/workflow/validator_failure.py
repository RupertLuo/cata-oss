"""Boundary: candidate-validator infrastructure failure routing and one-retry evidence only."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import sys
from typing import Any, Callable


LEGACY_PATH_MISMATCH = "validator record path does not match the claimed candidate"
LEGACY_PATH_RECOVERY = "candidate-path-posix-v1"


def reopen_legacy_path_mismatch(
    project: Path,
    receipt: dict[str, object] | None,
    *,
    load_state: Callable[..., dict[str, object] | None],
    load_object: Callable[[Path], dict[str, object] | None],
    candidate_record: Callable[[dict[str, object], str], dict[str, object]],
    input_fingerprint: Callable[[dict[str, object]], str],
    execution_failure_fingerprint: Callable[[str, dict[str, object]], str],
    python_executable: str,
    engine_entry: Path,
    sha256: Callable[[Path], str],
    write_json: Callable[[Path, object], None],
    receipt_path: Path,
) -> dict[str, object] | None:
    """Reopen one terminal receipt caused by the pre-POSIX path contract."""
    if (
        not isinstance(receipt, dict)
        or receipt.get("status") != "terminal"
        or receipt.get("action_kind") != "candidate-ready"
        or LEGACY_PATH_MISMATCH not in str(receipt.get("last_output") or "")
        or receipt.get("compatibility_recovery") == LEGACY_PATH_RECOVERY
    ):
        return receipt
    argv = receipt.get("argv")
    if (
        not isinstance(argv, list)
        or len(argv) != 6
        or not all(isinstance(value, str) for value in argv)
        or argv[2] != "workflow"
        or argv[4] != "candidate-ready"
    ):
        return receipt
    try:
        if Path(argv[3]).resolve() != project.resolve():
            return receipt
    except OSError:
        return receipt
    state = load_state(project, create=False)
    if state is None:
        return receipt
    try:
        candidate = candidate_record(state, argv[-1])
    except (KeyError, RuntimeError, TypeError, ValueError):
        return receipt
    attempt = candidate.get("validation_attempt")
    if (
        candidate.get("status") != "validating"
        or not isinstance(attempt, dict)
        or attempt.get("status") != "failed"
    ):
        return receipt
    page = str(candidate.get("page") or "")
    output = project / str(candidate.get("output_path") or "")
    if not page or not output.is_file():
        return receipt
    try:
        report = load_object(output.with_name(f"{page}.candidate-check.json"))
        expected_path = output.relative_to(project).as_posix()
    except (OSError, ValueError):
        return receipt
    source_path = str(report.get("candidate_source") or "") if report else ""
    source_hash = sha256(output)
    inputs = report.get("inputs") if isinstance(report, dict) else None
    if (
        not isinstance(report, dict)
        or report.get("schema") != "catalyst.page-candidate-check.v2"
        or report.get("candidate_id") != argv[-1]
        or report.get("page") != page
        or source_path.replace("\\", "/") != expected_path
        or report.get("candidate_source_sha256") != source_hash
        or not isinstance(inputs, dict)
        or inputs.get("candidate_source_sha256") != source_hash
    ):
        return receipt
    action = {
        "kind": receipt.get("action_kind"),
        "argv": receipt.get("argv"),
        "read_paths": receipt.get("read_paths", []),
        "input_paths": receipt.get("input_paths", []),
    }
    legacy_input_fingerprint = input_fingerprint(action)
    if legacy_input_fingerprint != receipt.get("input_fingerprint"):
        return receipt
    legacy_execution_fingerprint = execution_failure_fingerprint(
        "candidate-ready",
        {
            "argv": argv,
            "returncode": receipt.get("returncode"),
            "output_tail": receipt.get("last_output"),
        },
    )
    expected_legacy_failure_fingerprint = hashlib.sha256(
        f"{legacy_input_fingerprint}:{legacy_execution_fingerprint}".encode("utf-8")
    ).hexdigest()
    if receipt.get("failure_fingerprint") != expected_legacy_failure_fingerprint:
        return receipt
    rebound_argv = [python_executable, str(engine_entry), *argv[2:]]
    rebound_action = {**action, "argv": rebound_argv}
    rebound_input_fingerprint = input_fingerprint(rebound_action)
    rebound_execution_fingerprint = execution_failure_fingerprint(
        "candidate-ready",
        {
            "argv": rebound_argv,
            "returncode": receipt.get("returncode"),
            "output_tail": receipt.get("last_output"),
        },
    )
    reopened = {
        **receipt,
        "status": "recovery-ready",
        "recovery_attempts": 0,
        "argv": rebound_argv,
        "input_fingerprint": rebound_input_fingerprint,
        "failure_fingerprint": hashlib.sha256(
            f"{rebound_input_fingerprint}:{rebound_execution_fingerprint}".encode(
                "utf-8"
            )
        ).hexdigest(),
        "compatibility_recovery": LEGACY_PATH_RECOVERY,
        "legacy_argv": argv,
        "legacy_failure_fingerprint": receipt.get("failure_fingerprint"),
        "legacy_last_output": receipt.get("last_output"),
    }
    write_json(receipt_path, reopened)
    return reopened


def route_candidate_validation_failure(
    project: Path,
    identifier: str,
    *,
    page: str,
    detail: str,
    schema: str,
    engine_entry: Path,
    failure_receipt: Any,
    recovery: Any,
    load_state: Callable[..., dict[str, object] | None],
    candidate_record: Callable[[dict[str, object], str], dict[str, object]],
    state_path: Callable[[Path], Path],
    pending_action: Callable[[Path], dict[str, object] | None],
    decorate: Callable[[Path, dict[str, object]], dict[str, object]],
) -> dict[str, object]:
    """Record one typed validator crash without converting it into SVG repair work."""
    receipt_path = failure_receipt.receipt_path(project)
    receipt = failure_receipt.read_receipt(project)
    if (
        isinstance(receipt, dict)
        and receipt.get("status") == "recovery-running"
        and os.environ.get(failure_receipt.RECOVERY_FINGERPRINT_ENV)
        == receipt.get("failure_fingerprint")
    ):
        raise RuntimeError(detail)
    state = load_state(project, create=False)
    if state is None:
        raise RuntimeError("workflow state is missing after validator failure")
    candidate = candidate_record(state, identifier)
    output = project / str(candidate["output_path"])
    check = output.with_name(f"{page}.candidate-check.json")
    argv = [
        sys.executable,
        str(engine_entry),
        "workflow",
        str(project),
        "candidate-ready",
        identifier,
    ]
    action = {
        "kind": "candidate-ready",
        "argv": argv,
        "read_paths": [str(output)],
        "input_paths": [],
        "output_paths": [str(output), str(check), str(state_path(project))],
    }
    recovery.record_failure(
        receipt_path=receipt_path,
        stage="authoring",
        kind="candidate-ready",
        action=action,
        step={
            "kind": "candidate-ready",
            "argv": argv,
            "returncode": 1,
            "output_tail": detail,
        },
        idempotent=True,
    )
    pending = pending_action(project)
    assert pending is not None
    if isinstance(pending.get("action"), dict):
        return pending
    return decorate(
        project,
        {"schema": schema, "status": "recovery-ready", **pending},
    )
