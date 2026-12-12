"""Boundary: generic fixed-lifecycle timing coordination; contains no PPT content semantics."""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable


class LifecycleTimingCoordinator:
    def __init__(
        self,
        *,
        timing: Any,
        enabled: Callable[[Path], bool],
    ) -> None:
        self.timing = timing
        self.enabled = enabled

    def sync(self, project: Path, stage: str) -> None:
        if not self.enabled(project):
            return
        timing = self.timing
        if not timing.output_path(project, "create").is_file():
            return
        payload = timing.load(project, "create")
        if payload.get("status") in {"aborted", "failed", "completed"}:
            return
        stages = payload.get("stages")
        if not isinstance(stages, list):
            raise RuntimeError("create workflow timing stages are invalid")
        active = next(
            (
                item
                for item in reversed(stages)
                if isinstance(item, dict) and item.get("status") == "inProgress"
            ),
            None,
        )
        completed = {
            str(item.get("stage"))
            for item in stages
            if isinstance(item, dict) and item.get("status") == "completed"
        }
        if stage == "context":
            if "context" not in completed and active is None:
                timing.ensure_started(project, "create", "context")
            elif active is not None and active.get("stage") != "context":
                raise RuntimeError(
                    f"cannot enter Context while timing stage {active.get('stage')} is active"
                )
            return
        if stage in {"planning", "authoring", "closeout"} and "context" not in completed:
            if active is None or active.get("stage") != "context":
                raise RuntimeError("Context timing was not started before Context completed")
            timing.ensure_completed(project, "create", "context")
            completed.add("context")
        if stage == "planning":
            payload = timing.load(project, "create")
            if not any(
                isinstance(item, dict)
                and item.get("stage") == "planning"
                and item.get("status") in {"completed", "inProgress"}
                for item in payload.get("stages", [])
            ):
                timing.ensure_started(project, "create", "planning")
            return
        if stage in {"authoring", "closeout"} and "planning" not in completed:
            payload = timing.load(project, "create")
            planning = next(
                (
                    item
                    for item in reversed(payload.get("stages", []))
                    if isinstance(item, dict) and item.get("stage") == "planning"
                ),
                None,
            )
            if planning is None or planning.get("status") != "inProgress":
                raise RuntimeError("Planning timing was not started before Planning completed")
            timing.ensure_completed(project, "create", "planning")
        if stage == "authoring":
            payload = timing.load(project, "create")
            if not any(
                isinstance(item, dict)
                and item.get("stage") == "authoring"
                and item.get("status") in {"completed", "inProgress"}
                for item in payload.get("stages", [])
            ):
                timing.ensure_started(project, "create", "authoring")
