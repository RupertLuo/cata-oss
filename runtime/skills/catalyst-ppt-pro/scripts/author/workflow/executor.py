"""Boundary: generic declared-command executor; owns process invocation and timeout normalization only."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import subprocess
from typing import Any, Mapping, Sequence


@dataclass(frozen=True)
class ExecutionResult:
    argv: list[str]
    returncode: int
    output_tail: str


class DeclaredCommandExecutor:
    def __init__(self, process: Any) -> None:
        self.process = process

    def run(
        self,
        argv: Sequence[str],
        *,
        category: str,
        label: str,
        receipt_dir: Path,
        env: Mapping[str, str] | None = None,
    ) -> ExecutionResult:
        command = list(argv)
        if not command or not all(isinstance(item, str) and item for item in command):
            raise RuntimeError("declared command argv must contain non-empty strings")
        kwargs: dict[str, object] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "check": False,
            "category": category,
            "label": label,
            "receipt_dir": receipt_dir,
        }
        if env is not None:
            kwargs["env"] = dict(env)
        try:
            process = self.process.run(command, **kwargs)
        except self.process.ProcessDeadlineExceeded as exc:
            process = subprocess.CompletedProcess(command, 124, str(exc), None)
        return ExecutionResult(
            argv=command,
            returncode=process.returncode,
            output_tail=" ".join(process.stdout.strip().split())[-2000:],
        )
