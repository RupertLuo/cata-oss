"""Boundary: generic deterministic command recovery; owns fingerprints and one same-input retry only."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
from typing import Callable, Mapping, Sequence

from scripts.author.workflow.executor import DeclaredCommandExecutor


@dataclass(frozen=True)
class RecoveryResult:
    receipt: dict[str, object]
    recovered: bool


class DeterministicRecovery:
    def __init__(
        self,
        *,
        schema: str,
        recovery_environment_key: str,
        read_object: Callable[[Path], dict[str, object] | None],
        write_json: Callable[[Path, object], None],
        sha256: Callable[[Path], str],
        executor: DeclaredCommandExecutor,
    ) -> None:
        self.schema = schema
        self.recovery_environment_key = recovery_environment_key
        self.read_object = read_object
        self.write_json = write_json
        self.sha256 = sha256
        self.executor = executor

    def input_fingerprint(self, action: Mapping[str, object]) -> str:
        declared: list[str] = []
        for key in ("read_paths", "input_paths"):
            values = action.get(key)
            if isinstance(values, list):
                declared.extend(str(value) for value in values if isinstance(value, str))
        files = []
        for value in sorted(set(declared)):
            path = Path(value)
            files.append({
                "path": value,
                "exists": path.is_file(),
                "sha256": self.sha256(path) if path.is_file() else None,
            })
        payload = {
            "kind": action.get("kind"),
            "argv": action.get("argv"),
            "files": files,
        }
        return hashlib.sha256(
            json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()

    def execution_failure_fingerprint(
        self,
        kind: str,
        step: Mapping[str, object],
    ) -> str:
        payload = {
            "kind": kind,
            "argv": step.get("argv"),
            "returncode": step.get("returncode"),
            "output": step.get("output_tail"),
        }
        return hashlib.sha256(
            json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()

    def boundary_failure_fingerprint(
        self,
        kind: str,
        action: Mapping[str, object],
        step: Mapping[str, object],
    ) -> str:
        payload = {
            "kind": kind,
            "input": self.input_fingerprint(action),
            "returncode": step.get("returncode"),
            "output": step.get("output_tail"),
        }
        return hashlib.sha256(
            json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()

    def record_failure(
        self,
        *,
        receipt_path: Path,
        stage: object,
        kind: str,
        action: Mapping[str, object],
        step: Mapping[str, object],
        idempotent: bool,
    ) -> dict[str, object]:
        failure = self.execution_failure_fingerprint(kind, step)
        input_fingerprint = self.input_fingerprint(action)
        failure_fingerprint = hashlib.sha256(
            f"{input_fingerprint}:{failure}".encode("utf-8")
        ).hexdigest()
        previous = self.read_object(receipt_path)
        repeated = (
            isinstance(previous, dict)
            and previous.get("failure_fingerprint") == failure_fingerprint
        )
        receipt = {
            "schema": self.schema,
            "status": "recovery-ready" if idempotent and not repeated else "terminal",
            "stage": stage,
            "action_kind": kind,
            "retry_policy": "same-input-once" if idempotent else "never",
            "argv": step.get("argv"),
            "read_paths": action.get("read_paths", []),
            "input_paths": action.get("input_paths", []),
            "output_paths": action.get("output_paths", []),
            "input_fingerprint": input_fingerprint,
            "failure_fingerprint": failure_fingerprint,
            "recovery_attempts": (
                int(previous.get("recovery_attempts") or 0)
                if isinstance(previous, dict)
                else 0
            ),
            "returncode": step.get("returncode"),
            "last_output": step.get("output_tail"),
        }
        self.write_json(receipt_path, receipt)
        return receipt

    def interrupted_to_terminal(
        self,
        receipt_path: Path,
        receipt: dict[str, object] | None = None,
    ) -> dict[str, object] | None:
        if receipt is None:
            receipt = self.read_object(receipt_path)
        if receipt is None:
            return None
        if receipt.get("status") == "recovery-running":
            receipt["status"] = "terminal"
            receipt["last_output"] = (
                receipt.get("last_output") or "deterministic recovery was interrupted"
            )
            self.write_json(receipt_path, receipt)
        return receipt

    def recover_once(
        self,
        *,
        receipt_path: Path,
        failure_fingerprint: str,
        environment: Mapping[str, str],
        category: str,
        label: str,
        receipt_dir: Path,
    ) -> RecoveryResult:
        receipt = self.read_object(receipt_path)
        if receipt is None or receipt.get("schema") != self.schema:
            raise RuntimeError("deterministic recovery receipt is missing")
        if receipt.get("failure_fingerprint") != failure_fingerprint:
            raise RuntimeError("deterministic recovery fingerprint changed")
        if receipt.get("status") != "recovery-ready":
            return RecoveryResult(receipt=receipt, recovered=False)
        action = {
            "kind": receipt.get("action_kind"),
            "argv": receipt.get("argv"),
            "read_paths": receipt.get("read_paths", []),
            "input_paths": receipt.get("input_paths", []),
        }
        if self.input_fingerprint(action) != receipt.get("input_fingerprint"):
            receipt["status"] = "terminal"
            receipt["last_output"] = "recovery input fingerprint changed"
            self.write_json(receipt_path, receipt)
            return RecoveryResult(receipt=receipt, recovered=False)
        attempts = int(receipt.get("recovery_attempts") or 0)
        if attempts >= 1:
            receipt["status"] = "terminal"
            receipt["last_output"] = "deterministic recovery limit exhausted"
            self.write_json(receipt_path, receipt)
            return RecoveryResult(receipt=receipt, recovered=False)
        argv = receipt.get("argv")
        if (
            not isinstance(argv, list)
            or not argv
            or not all(isinstance(value, str) for value in argv)
        ):
            raise RuntimeError("deterministic recovery argv is invalid")
        receipt["status"] = "recovery-running"
        receipt["recovery_attempts"] = attempts + 1
        self.write_json(receipt_path, receipt)
        recovery_environment = dict(environment)
        recovery_environment[self.recovery_environment_key] = failure_fingerprint
        execution = self.executor.run(
            argv,
            category=category,
            label=label,
            receipt_dir=receipt_dir,
            env=recovery_environment,
        )
        receipt["recovery_returncode"] = execution.returncode
        receipt["last_output"] = execution.output_tail
        receipt["status"] = "recovered" if execution.returncode == 0 else "terminal"
        self.write_json(receipt_path, receipt)
        return RecoveryResult(
            receipt=receipt,
            recovered=execution.returncode == 0,
        )

    def pending_action(
        self,
        project: Path,
        *,
        receipt_path: Path,
        receipt: dict[str, object] | None,
        engine_entry: Path,
        python_executable: str,
        workflow_schema: str,
        fallback_stage: str,
    ) -> dict[str, object] | None:
        receipt = self.interrupted_to_terminal(receipt_path, receipt)
        if receipt is None or receipt.get("status") == "recovered":
            return None
        fingerprint = str(receipt.get("failure_fingerprint") or "")
        if receipt.get("status") == "recovery-ready":
            return {
                "stage": str(receipt.get("stage") or fallback_stage),
                "next_action": "recover-deterministic-command",
                "main_action": {
                    "kind": "recover-deterministic-command",
                    "argv": [
                        python_executable,
                        str(engine_entry),
                        "workflow",
                        str(project),
                        "recover-deterministic",
                        fingerprint,
                    ],
                    "read_paths": [str(receipt_path)],
                    "input_paths": [],
                    "output_paths": [str(receipt_path)],
                },
            }
        if receipt.get("status") == "terminal":
            declared_outputs = receipt.get("output_paths")
            existing_outputs = [
                value
                for value in (
                    declared_outputs if isinstance(declared_outputs, list) else []
                )
                if isinstance(value, str) and Path(value).is_file()
            ]
            return {
                "schema": workflow_schema,
                "status": "failed",
                "stage": str(receipt.get("stage") or fallback_stage),
                "next_action": "stop-deterministic-mechanical-blocker",
                "action": {
                    "kind": "stop-deterministic-mechanical-blocker",
                    "argv": [],
                    "input_paths": [],
                    "output_paths": [str(receipt_path)],
                    "read_paths": [str(receipt_path)],
                    "boundary": "terminal",
                    "failure_fingerprint": fingerprint,
                    "reason": receipt.get("last_output"),
                    "existing_output_paths": existing_outputs,
                    "instruction": (
                        "Report the recorded mechanical blocker and expose only existing output "
                        "paths through the owning lifecycle Stage."
                    ),
                },
            }
        raise RuntimeError("deterministic failure receipt has invalid status")
