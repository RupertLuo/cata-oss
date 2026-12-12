#!/usr/bin/env python3
"""Record real PPT Pro workflow stage durations without estimating future time.

Boundary: deterministic standalone Skill telemetry. It writes task-local timing
artifacts only; it does not emit product events, call models, or infer progress.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import time


SCHEMA = "catalyst.ppt-workflow-timing.v1"
ROUTES = {"create", "reviseExisting"}
STAGES = {
    "intake", "source-inspection", "context", "manifest", "storyboard",
    "planning", "authoring", "repair", "receipt", "qa", "closeout", "export",
}
CREATE_REQUIRED_STAGES = ("intake", "context", "planning", "authoring", "closeout")
CREATE_STAGE_ORDER = {stage: index for index, stage in enumerate(CREATE_REQUIRED_STAGES)}
IDENTITY_SCHEMA = "catalyst.ppt-execution-identity.v1"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def skill_root() -> Path:
    return Path(__file__).resolve().parents[2]


def ensure_execution_identity(project: Path) -> Path:
    """Freeze task-local Skill identity without guessing host-only fields."""
    path = project / "analysis" / "execution_identity.json"
    if path.is_file():
        return path
    root = skill_root()
    manifest = root / "catalyst-skill.toml"
    skill_md = root / "SKILL.md"
    engine = root / "scripts" / "render" / "catalyst_ppt_engine.py"
    identity_writer = Path(__file__).resolve()
    unavailable_reason = (
        "当前 Skill 进程没有宿主 Runtime 的权威身份接口；不得从提示词、"
        "环境默认值或模型自述推断。"
    )

    def unavailable() -> dict[str, object]:
        return {
            "status": "无法证明",
            "value": None,
            "reason": unavailable_reason,
        }

    payload: dict[str, object] = {
        "schema": IDENTITY_SCHEMA,
        "status": "partial",
        "scope": "task-local-skill-observable",
        "created_at_ns": time.time_ns(),
        "skill_release": {
            "status": "partial",
            "skill_id": "catalyst-ppt-pro",
            "manifest": str(manifest),
            "manifest_status": "available" if manifest.is_file() else "无法证明",
            "manifest_sha256": _sha256(manifest) if manifest.is_file() else None,
            "skill_md": str(skill_md),
            "skill_md_status": "available" if skill_md.is_file() else "无法证明",
            "skill_md_sha256": _sha256(skill_md) if skill_md.is_file() else None,
            "engine_entry_sha256": _sha256(engine),
            "identity_writer_sha256": _sha256(identity_writer),
            "loaded_release_digest": unavailable(),
        },
        "runtime_build": unavailable(),
        "requested_model": unavailable(),
        "resolved_model": unavailable(),
        "reasoning_effort": unavailable(),
        "tool_manifest": unavailable(),
        "context_version": unavailable(),
        "compaction": {
            **unavailable(),
            "events": [],
        },
        "interpretation": (
            "该回执只证明本任务实际调用的 Skill 源码身份；标记为无法证明的"
            "字段必须由宿主权威回执补齐，空值不表示默认值。"
        ),
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)
    return path


def output_path(project: Path, route: str) -> Path:
    name = "revision_timing.json" if route == "reviseExisting" else "workflow_timing.json"
    return project / "analysis" / name


def load(project: Path, route: str) -> dict[str, object]:
    path = output_path(project, route)
    if not path.is_file():
        now_wall = time.time_ns()
        now_mono = time.monotonic_ns()
        return {
            "schema": SCHEMA,
            "route": route,
            "scope": "project-execution-only",
            "excludes": [
                "request-to-project-creation",
                "user-confirmation-wait",
                "final-response-after-last-recorded-stage",
            ],
            "clock": "monotonic-and-wall-ns",
            "status": "running",
            "created_at_ns": now_wall,
            "created_monotonic_ns": now_mono,
            "stages": [],
            "pauses": [],
            "candidate_waits": [],
        }
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict) or payload.get("schema") != SCHEMA:
        raise RuntimeError("workflow timing artifact is invalid")
    if payload.get("route") != route or not isinstance(payload.get("stages"), list):
        raise RuntimeError("workflow timing route or stages are invalid")
    payload.setdefault("pauses", [])
    payload.setdefault("candidate_waits", [])
    return payload


def _interval_union_ms(
    records: object,
    now_monotonic_ns: int,
    *,
    started_key: str = "started_monotonic_ns",
    completed_key: str = "completed_monotonic_ns",
) -> int:
    if not isinstance(records, list):
        return 0
    intervals: list[tuple[int, int]] = []
    for item in records:
        if not isinstance(item, dict):
            continue
        started = item.get(started_key)
        completed = item.get(completed_key)
        if not isinstance(started, int):
            continue
        end = completed if isinstance(completed, int) else now_monotonic_ns
        if end >= started:
            intervals.append((started, end))
    if not intervals:
        return 0
    intervals.sort()
    total = 0
    current_start, current_end = intervals[0]
    for started, ended in intervals[1:]:
        if started <= current_end:
            current_end = max(current_end, ended)
            continue
        total += current_end - current_start
        current_start, current_end = started, ended
    total += current_end - current_start
    return total // 1_000_000


def _overlap_ms(
    records: object,
    started_monotonic_ns: int,
    completed_monotonic_ns: int,
) -> int:
    if not isinstance(records, list):
        return 0
    clipped: list[dict[str, int]] = []
    for item in records:
        if not isinstance(item, dict):
            continue
        interval_start = item.get("started_monotonic_ns")
        interval_end = item.get("completed_monotonic_ns")
        if not isinstance(interval_start, int):
            continue
        end = interval_end if isinstance(interval_end, int) else completed_monotonic_ns
        start = max(started_monotonic_ns, interval_start)
        end = min(completed_monotonic_ns, end)
        if end > start:
            clipped.append({
                "started_monotonic_ns": start,
                "completed_monotonic_ns": end,
            })
    return _interval_union_ms(clipped, completed_monotonic_ns)


def _refresh_accounting(
    payload: dict[str, object],
    now_wall_ns: int,
    now_monotonic_ns: int,
) -> None:
    created_mono = payload.get("created_monotonic_ns")
    if isinstance(created_mono, int):
        wall_ms = max(0, (now_monotonic_ns - created_mono) // 1_000_000)
    else:
        created_wall = payload.get("created_at_ns")
        wall_ms = (
            max(0, (now_wall_ns - created_wall) // 1_000_000)
            if isinstance(created_wall, int)
            else 0
        )
    human_ms = _interval_union_ms(payload.get("pauses"), now_monotonic_ns)
    candidate_ms = _interval_union_ms(
        payload.get("candidate_waits"), now_monotonic_ns
    )
    # These categories are mutually exclusive in the workflow: confirmation occurs
    # during Planning, while candidate work occurs during Authoring. Clamp defensively
    # for imported legacy timing artifacts.
    candidate_ms = min(candidate_ms, max(0, wall_ms - human_ms))
    active_ms = max(0, wall_ms - human_ms - candidate_ms)
    payload["execution_wall_clock_ms"] = wall_ms
    payload["active_execution_ms"] = active_ms
    payload["human_confirmation_wait_ms"] = human_ms
    payload["agent_candidate_wait_repair_ms"] = candidate_ms
    payload["accounted_duration_ms"] = active_ms + human_ms + candidate_ms
    payload["accounting_difference_ms"] = wall_ms - int(payload["accounted_duration_ms"])


def write(project: Path, route: str, payload: dict[str, object]) -> Path:
    ensure_execution_identity(project)
    now_wall = time.time_ns()
    now_mono = time.monotonic_ns()
    payload["updated_at_ns"] = now_wall
    _refresh_accounting(payload, now_wall, now_mono)
    path = output_path(project, route)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)
    return path


def record(
    project: Path,
    route: str,
    stage: str,
    action: str,
    reason: str | None,
) -> dict[str, object]:
    if route not in ROUTES:
        raise ValueError(f"unsupported route: {route}")
    if stage not in STAGES:
        raise ValueError(f"unsupported stage: {stage}")
    payload = load(project, route)
    stages = payload["stages"]
    assert isinstance(stages, list)
    active = next(
        (
            item for item in reversed(stages)
            if isinstance(item, dict) and item.get("status") == "inProgress"
        ),
        None,
    )
    now_wall = time.time_ns()
    now_mono = time.monotonic_ns()
    if action == "start":
        if payload.get("status") in {"completed", "failed", "aborted"}:
            raise RuntimeError(
                f"{payload.get('status')} workflow timing cannot be restarted"
            )
        if active is not None and active.get("stage") == stage:
            return {
                "status": "started",
                "route": route,
                "stage": stage,
                "duration_ms": None,
                "artifact": str(output_path(project, route)),
                "existing": True,
            }
        if route == "create" and stage in CREATE_STAGE_ORDER:
            requested_order = CREATE_STAGE_ORDER[stage]
            later_or_same = [
                item
                for item in stages
                if isinstance(item, dict)
                and item.get("stage") in CREATE_STAGE_ORDER
                and CREATE_STAGE_ORDER[str(item["stage"])] >= requested_order
                and item.get("status") in {"completed", "inProgress"}
            ]
            if later_or_same:
                latest = later_or_same[-1]
                raise RuntimeError(
                    f"cannot start {stage} after create stage {latest.get('stage')} "
                    f"is {latest.get('status')}"
                )
        payload["status"] = "running"
        if active is not None:
            started_mono = active.get("started_monotonic_ns")
            if not isinstance(started_mono, int):
                raise RuntimeError(
                    f"stage {active.get('stage')} has no monotonic start time"
                )
            active["status"] = "completed"
            active["completed_at_ns"] = now_wall
            active["duration_ms"] = max(
                0,
                (now_mono - started_mono) // 1_000_000
                - _overlap_ms(payload.get("pauses"), started_mono, now_mono),
            )
            active["reason"] = "auto-completed-by-next-stage"
        attempt = 1 + sum(
            1 for item in stages
            if isinstance(item, dict) and item.get("stage") == stage
        )
        stages.append({
            "stage": stage,
            "attempt": attempt,
            "status": "inProgress",
            "started_at_ns": now_wall,
            "started_monotonic_ns": now_mono,
        })
        result_status = "started"
        duration_ms = None
    elif action in {"complete", "fail", "abort"}:
        if active is None or active.get("stage") != stage:
            raise RuntimeError(f"stage {stage} is not the active stage")
        started_mono = active.get("started_monotonic_ns")
        if not isinstance(started_mono, int):
            raise RuntimeError(f"stage {stage} has no monotonic start time")
        duration_ms = max(
            0,
            (now_mono - started_mono) // 1_000_000
            - _overlap_ms(payload.get("pauses"), started_mono, now_mono),
        )
        active["status"] = {
            "complete": "completed",
            "fail": "failed",
            "abort": "aborted",
        }[action]
        active["completed_at_ns"] = now_wall
        active["duration_ms"] = duration_ms
        if reason:
            active["reason"] = reason
        result_status = str(active["status"])
        if action == "fail":
            payload["status"] = "failed"
            if reason:
                payload["failure_reason"] = reason
        elif action == "abort":
            payload["status"] = "aborted"
            if reason:
                payload["abort_reason"] = reason
        if route == "create" and stage == "closeout" and action == "complete":
            completed_names = {
                str(item.get("stage"))
                for item in stages
                if isinstance(item, dict) and item.get("status") == "completed"
            }
            missing = [name for name in CREATE_REQUIRED_STAGES if name not in completed_names]
            if missing:
                raise RuntimeError(
                    "create workflow timing is missing completed stages: "
                    + ", ".join(missing)
                )
            payload["status"] = "completed"
            payload["required_completed_stages"] = list(CREATE_REQUIRED_STAGES)
        elif route == "reviseExisting" and stage == "closeout" and action == "complete":
            payload["status"] = "completed"
    completed = [
        item for item in stages
        if isinstance(item, dict) and isinstance(item.get("duration_ms"), int)
    ]
    payload["measured_duration_ms"] = sum(int(item["duration_ms"]) for item in completed)
    path = write(project, route, payload)
    return {
        "status": result_status,
        "route": route,
        "stage": stage,
        "duration_ms": duration_ms,
        "artifact": str(path),
    }


def ensure_paused(project: Path, route: str, kind: str) -> dict[str, object]:
    """Start one typed workflow pause; repeated calls are idempotent."""
    if kind != "human-confirmation-wait":
        raise ValueError(f"unsupported workflow pause: {kind}")
    payload = load(project, route)
    pauses = payload.get("pauses")
    if not isinstance(pauses, list):
        raise RuntimeError("workflow timing pauses are invalid")
    active = next(
        (
            item
            for item in reversed(pauses)
            if isinstance(item, dict)
            and item.get("kind") == kind
            and item.get("status") == "inProgress"
        ),
        None,
    )
    if active is not None:
        return {"status": "paused", "kind": kind, "existing": True}
    pauses.append({
        "kind": kind,
        "status": "inProgress",
        "started_at_ns": time.time_ns(),
        "started_monotonic_ns": time.monotonic_ns(),
    })
    write(project, route, payload)
    return {"status": "paused", "kind": kind, "existing": False}


def ensure_resumed(project: Path, route: str, kind: str) -> dict[str, object]:
    """Close one typed workflow pause without manufacturing missing history."""
    payload = load(project, route)
    pauses = payload.get("pauses")
    if not isinstance(pauses, list):
        raise RuntimeError("workflow timing pauses are invalid")
    active = next(
        (
            item
            for item in reversed(pauses)
            if isinstance(item, dict)
            and item.get("kind") == kind
            and item.get("status") == "inProgress"
        ),
        None,
    )
    if active is None:
        return {"status": "resumed", "kind": kind, "existing": True}
    now_wall = time.time_ns()
    now_mono = time.monotonic_ns()
    started = active.get("started_monotonic_ns")
    if not isinstance(started, int):
        raise RuntimeError(f"workflow pause {kind} has no monotonic start time")
    active.update({
        "status": "completed",
        "completed_at_ns": now_wall,
        "completed_monotonic_ns": now_mono,
        "duration_ms": max(0, (now_mono - started) // 1_000_000),
    })
    write(project, route, payload)
    return {"status": "resumed", "kind": kind, "existing": False}


def ensure_candidate_wait_started(
    project: Path,
    candidate_id: str,
    page: str,
) -> dict[str, object]:
    """Begin the existing candidate generation/repair interval once."""
    payload = load(project, "create")
    waits = payload.get("candidate_waits")
    if not isinstance(waits, list):
        raise RuntimeError("workflow timing candidate waits are invalid")
    existing = next(
        (
            item for item in waits
            if isinstance(item, dict) and item.get("candidate_id") == candidate_id
        ),
        None,
    )
    if existing is not None:
        return {"status": str(existing.get("status")), "existing": True}
    waits.append({
        "candidate_id": candidate_id,
        "page": page,
        "status": "inProgress",
        "started_at_ns": time.time_ns(),
        "started_monotonic_ns": time.monotonic_ns(),
    })
    write(project, "create", payload)
    return {"status": "inProgress", "existing": False}


def ensure_candidate_wait_completed(
    project: Path,
    candidate_id: str,
) -> dict[str, object]:
    """Close a candidate interval only when that candidate is usable."""
    payload = load(project, "create")
    waits = payload.get("candidate_waits")
    if not isinstance(waits, list):
        raise RuntimeError("workflow timing candidate waits are invalid")
    item = next(
        (
            value for value in waits
            if isinstance(value, dict) and value.get("candidate_id") == candidate_id
        ),
        None,
    )
    if item is None:
        raise RuntimeError(f"candidate timing interval is missing: {candidate_id}")
    if item.get("status") == "completed":
        return {"status": "completed", "existing": True}
    now_wall = time.time_ns()
    now_mono = time.monotonic_ns()
    started = item.get("started_monotonic_ns")
    if not isinstance(started, int):
        raise RuntimeError("candidate timing interval has no monotonic start time")
    item.update({
        "status": "completed",
        "completed_at_ns": now_wall,
        "completed_monotonic_ns": now_mono,
        "duration_ms": max(0, (now_mono - started) // 1_000_000),
    })
    write(project, "create", payload)
    return {"status": "completed", "existing": False}


def ensure_started(project: Path, route: str, stage: str) -> dict[str, object]:
    """Start a stage once; repeated calls while it is active are harmless."""
    return record(project, route, stage, "start", None)


def ensure_completed(project: Path, route: str, stage: str) -> dict[str, object]:
    """Complete the active stage once without permitting post-hoc backfill."""
    payload = load(project, route)
    stages = payload.get("stages")
    assert isinstance(stages, list)
    latest = next(
        (
            item for item in reversed(stages)
            if isinstance(item, dict) and item.get("stage") == stage
        ),
        None,
    )
    if latest is not None and latest.get("status") == "completed":
        return {
            "status": "completed",
            "route": route,
            "stage": stage,
            "duration_ms": latest.get("duration_ms"),
            "artifact": str(output_path(project, route)),
            "existing": True,
        }
    return record(project, route, stage, "complete", None)


def main() -> int:
    parser = argparse.ArgumentParser(description="Record real PPT Pro workflow timing.")
    parser.add_argument("project", type=Path)
    parser.add_argument("route", choices=sorted(ROUTES))
    parser.add_argument("stage", choices=sorted(STAGES))
    parser.add_argument("action", choices=("start", "complete", "fail", "abort"))
    parser.add_argument("--reason")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        result = record(
            args.project.resolve(),
            args.route,
            args.stage,
            args.action,
            args.reason,
        )
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        result = {"status": "failed", "stage": args.stage, "error": str(exc)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        suffix = (
            f" in {result['duration_ms']} ms"
            if isinstance(result.get("duration_ms"), int)
            else ""
        )
        print(f"Catalyst PPT workflow stage: {result['status']} ({args.stage}){suffix}")
        if result.get("error"):
            print(f"ERROR: {result['error']}")
    return 0 if result["status"] in {"started", "completed", "aborted"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
