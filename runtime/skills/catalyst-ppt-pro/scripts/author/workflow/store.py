"""Boundary: generic task-local workflow JSON store; knows paths and atomic IO, not PPT domain semantics."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable


class WorkflowStore:
    def __init__(
        self,
        *,
        read_object: Callable[[Path], dict[str, Any] | None],
        write_json: Callable[[Path, object], None],
        sha256: Callable[[Path], str],
        state_path: Callable[[Path], Path],
        load_state: Callable[..., dict[str, Any] | None],
    ) -> None:
        self.read_object = read_object
        self.write_json = write_json
        self.sha256 = sha256
        self.state_path = state_path
        self.load_state = load_state

    @staticmethod
    def canonical_json_sha256(payload: object) -> str:
        import hashlib

        return hashlib.sha256(
            json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()
