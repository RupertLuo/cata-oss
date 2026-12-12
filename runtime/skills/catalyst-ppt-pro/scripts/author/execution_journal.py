#!/usr/bin/env python3
"""Record strict page-execution evidence at the moment each stage occurs.

Boundary: deterministic standalone Skill authoring control. It hashes existing
project artifacts and appends ordered evidence; it does not author slides,
render pages, judge visual quality, reconstruct missing history, or touch
Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import time
from typing import Iterable


JOURNAL_SCHEMA = "catalyst.serial-execution-journal.v2"
LEGACY_JOURNAL_SCHEMA = "catalyst.serial-execution-journal.v1"
ORDER = ("context", "scaffold", "author", "render", "review", "complete")


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def journal_path(project: Path) -> Path:
    return project / "analysis" / "execution_journal.json"


def write_journal(project: Path, journal: dict[str, object]) -> Path:
    output = journal_path(project)
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".part")
    temporary.write_text(
        json.dumps(journal, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(output)
    return output


def safe_artifact(project: Path, value: Path) -> Path:
    path = value if value.is_absolute() else project / value
    path = path.resolve()
    try:
        path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"artifact escapes project: {value}") from exc
    if not path.is_file():
        raise RuntimeError(f"artifact does not exist: {path}")
    return path


def load_live_journal(project: Path) -> dict[str, object]:
    path = journal_path(project)
    if not path.is_file():
        return {
            "schema": JOURNAL_SCHEMA,
            "recording_mode": "live",
            "created_at_ns": time.time_ns(),
            "events": [],
        }
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid execution journal: {exc}") from exc
    if not isinstance(payload, dict) or payload.get("schema") not in {
        JOURNAL_SCHEMA,
        LEGACY_JOURNAL_SCHEMA,
    }:
        raise RuntimeError("execution journal schema is invalid")
    if payload.get("recording_mode") != "live":
        raise RuntimeError("normal authoring may append only to a live execution journal")
    if not isinstance(payload.get("events"), list):
        raise RuntimeError("execution journal events must be an array")
    return payload


def page_events(project: Path, page: str) -> list[dict[str, object]]:
    journal = load_live_journal(project.resolve())
    events = journal["events"]
    assert isinstance(events, list)
    return [
        event
        for event in events
        if isinstance(event, dict) and event.get("page") == page
    ]


def next_history_dir(project: Path, page: str, revision: int) -> tuple[Path, int]:
    """Allocate the first unused immutable history slot for one page.

    A page's semantic authoring revision can legitimately stay unchanged when
    an earlier-page repair rebinds an unchanged suffix.  History slots therefore
    cannot be keyed by semantic revision alone.
    """
    history_root = project / "analysis" / "page-authoring" / "history" / page
    history_revision = revision
    while True:
        candidate = history_root / f"revision-{history_revision:03d}"
        if not candidate.exists():
            return candidate, history_revision
        history_revision += 1


def rewind_page(
    project: Path,
    page: str,
    revision: int,
) -> Path:
    """Archive one last-page attempt and rewind it to the post-scaffold boundary."""
    project = project.resolve()
    journal = load_live_journal(project)
    if journal.get("schema") != JOURNAL_SCHEMA:
        raise RuntimeError("formal reopen requires a v2 live execution journal")
    events = journal["events"]
    assert isinstance(events, list)
    selected = [
        (index, event)
        for index, event in enumerate(events)
        if isinstance(event, dict) and event.get("page") == page
    ]
    if not selected:
        raise RuntimeError(f"cannot reopen {page}: execution events are missing")
    indexes = [index for index, _ in selected]
    if indexes != list(range(indexes[0], len(events))):
        raise RuntimeError(f"cannot reopen {page}: it is not the last executed page")
    stages = [event.get("stage") for _, event in selected]
    if stages[:2] != ["context", "scaffold"] or stages[-1] not in {"review", "complete"}:
        raise RuntimeError(
            f"cannot reopen {page}: expected a reviewed or completed page, found {stages}"
        )
    if stages not in [
        ["context", "scaffold", "author", "render", "review"],
        list(ORDER),
    ]:
        raise RuntimeError(f"cannot reopen {page}: execution stages are incomplete: {stages}")

    history, history_revision = next_history_dir(project, page, revision)
    history.parent.mkdir(parents=True, exist_ok=True)
    stage_root = Path(tempfile.mkdtemp(prefix=".reopen-", dir=history.parent))
    staged_history = stage_root / history.name
    evidence = staged_history / "execution-evidence"
    evidence.mkdir(parents=True, exist_ok=False)
    try:
        archived_events: list[dict[str, object]] = []
        for position, (_, event) in enumerate(selected, start=1):
            archived = dict(event)
            artifact = safe_artifact(project, Path(str(event.get("artifact") or "")))
            suffix = "".join(artifact.suffixes)[-24:] or ".artifact"
            snapshot = evidence / f"{position:02d}-{event.get('stage')}{suffix}"
            shutil.copy2(artifact, snapshot)
            archived["archived_artifact"] = str(
                (history / "execution-evidence" / snapshot.name).relative_to(project)
            )
            archived_events.append(archived)
        archive_payload = {
            "schema": "catalyst.page-execution-reopen-history.v1",
            "page": page,
            "revision": revision,
            "history_revision": history_revision,
            "archived_at_ns": time.time_ns(),
            "events": archived_events,
        }
        staged_archive = staged_history / "execution-events.json"
        staged_archive.write_text(
            json.dumps(archive_payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        staged_history.replace(history)
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    archive_path = history / "execution-events.json"

    keep_through = indexes[0] + 2
    journal["events"] = events[:keep_through]
    journal["updated_at_ns"] = time.time_ns()
    journal["last_reopen"] = {
        "page": page,
        "revision": revision,
        "history_revision": history_revision,
        "history": str(archive_path.relative_to(project)),
        "sha256": sha256(archive_path),
    }
    try:
        write_journal(project, journal)
    except Exception:
        shutil.rmtree(history, ignore_errors=True)
        raise
    return archive_path


def rewind_suffix(
    project: Path,
    start_page: str,
    page_records: list[dict[str, object]],
    reason: str,
) -> dict[str, Path]:
    """Archive a completed page suffix and rewind to the first page scaffold."""
    project = project.resolve()
    journal = load_live_journal(project)
    if journal.get("schema") != JOURNAL_SCHEMA:
        raise RuntimeError("suffix repair requires a v2 live execution journal")
    if journal.get("active_repair") is not None:
        raise RuntimeError("cannot start a page repair while another repair is active")
    events = journal["events"]
    assert isinstance(events, list)
    if not page_records or page_records[0].get("page") != start_page:
        raise RuntimeError("repair page records must start with the requested page")

    prepared: list[dict[str, object]] = []
    first_event_index: int | None = None
    for record in page_records:
        page = record.get("page")
        revision = record.get("revision")
        source_svg = record.get("source_svg")
        source_svg_sha256 = record.get("source_svg_sha256")
        if (
            not isinstance(page, str)
            or not isinstance(revision, int)
            or revision < 1
            or not isinstance(source_svg, str)
            or not isinstance(source_svg_sha256, str)
        ):
            raise RuntimeError("repair page record is invalid")
        selected = [
            (index, event)
            for index, event in enumerate(events)
            if isinstance(event, dict) and event.get("page") == page
        ]
        if not selected:
            raise RuntimeError(f"cannot repair {page}: execution events are missing")
        indexes = [index for index, _ in selected]
        stages = [event.get("stage") for _, event in selected]
        if stages != list(ORDER):
            raise RuntimeError(
                f"cannot repair {page}: completed execution stages are required, found {stages}"
            )
        if indexes != list(range(indexes[0], indexes[0] + len(ORDER))):
            raise RuntimeError(f"cannot repair {page}: execution events are not contiguous")
        if first_event_index is None:
            first_event_index = indexes[0]
        history, history_revision = next_history_dir(project, page, revision)
        artifacts = [
            safe_artifact(project, Path(str(event.get("artifact") or "")))
            for _, event in selected
        ]
        prepared.append(
            {
                "page": page,
                "revision": revision,
                "history_revision": history_revision,
                "selected": selected,
                "artifacts": artifacts,
                "history": history,
                "source_svg": source_svg,
                "source_svg_sha256": source_svg_sha256,
                "reuse_unchanged": record.get("reuse_unchanged") is True,
            }
        )

    assert first_event_index is not None
    expected_suffix_indexes = list(range(first_event_index, len(events)))
    actual_suffix_indexes = [
        index
        for item in prepared
        for index, _ in item["selected"]  # type: ignore[index]
    ]
    if actual_suffix_indexes != expected_suffix_indexes:
        raise RuntimeError("repair pages must form the completed tail of the journal")

    archive_paths: dict[str, Path] = {}
    repair_pages: list[dict[str, object]] = []
    history_root = project / "analysis" / "page-authoring" / "history"
    history_root.mkdir(parents=True, exist_ok=True)
    stage_root = Path(tempfile.mkdtemp(prefix=".suffix-repair-", dir=history_root))
    committed: list[Path] = []
    try:
        for item in prepared:
            page = str(item["page"])
            revision = int(item["revision"])
            history_revision = int(item["history_revision"])
            history = item["history"]
            assert isinstance(history, Path)
            staged_history = stage_root / page / history.name
            evidence = staged_history / "execution-evidence"
            evidence.mkdir(parents=True, exist_ok=False)
            archived_events: list[dict[str, object]] = []
            selected = item["selected"]
            artifacts = item["artifacts"]
            assert isinstance(selected, list) and isinstance(artifacts, list)
            for position, ((_, event), artifact) in enumerate(
                zip(selected, artifacts, strict=True), start=1
            ):
                assert isinstance(event, dict) and isinstance(artifact, Path)
                archived = dict(event)
                suffix = "".join(artifact.suffixes)[-24:] or ".artifact"
                snapshot = evidence / f"{position:02d}-{event.get('stage')}{suffix}"
                shutil.copy2(artifact, snapshot)
                archived["archived_artifact"] = str(
                    (history / "execution-evidence" / snapshot.name).relative_to(project)
                )
                archived_events.append(archived)
            archive_payload = {
                "schema": "catalyst.page-execution-reopen-history.v1",
                "page": page,
                "revision": revision,
                "history_revision": history_revision,
                "repair_reason": reason,
                "archived_at_ns": time.time_ns(),
                "events": archived_events,
            }
            staged_archive = staged_history / "execution-events.json"
            staged_archive.write_text(
                json.dumps(archive_payload, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

        for item in prepared:
            page = str(item["page"])
            history = item["history"]
            assert isinstance(history, Path)
            history.parent.mkdir(parents=True, exist_ok=True)
            (stage_root / page / history.name).replace(history)
            committed.append(history)
            archive_path = history / "execution-events.json"
            archive_paths[page] = archive_path
            repair_pages.append(
                {
                    "page": page,
                    "previous_revision": int(item["revision"]),
                    "history_revision": int(item["history_revision"]),
                    "history": str(archive_path.relative_to(project)),
                    "history_sha256": sha256(archive_path),
                    "source_svg": str((history / "original.svg").relative_to(project)),
                    "source_svg_sha256": item["source_svg_sha256"],
                    "reuse_unchanged": item["reuse_unchanged"],
                }
            )

        journal["events"] = events[: first_event_index + 2]
        journal["updated_at_ns"] = time.time_ns()
        journal["active_repair"] = {
            "schema": "catalyst.page-suffix-repair.v1",
            "status": "active",
            "start_page": start_page,
            "reason": reason,
            "pages": repair_pages,
            "current_page": start_page,
            "completed_pages": [],
            "started_at_ns": time.time_ns(),
        }
        write_journal(project, journal)
    except Exception:
        for history in committed:
            shutil.rmtree(history, ignore_errors=True)
        raise
    finally:
        shutil.rmtree(stage_root, ignore_errors=True)
    return archive_paths


def active_repair(project: Path) -> dict[str, object] | None:
    journal = load_live_journal(project.resolve())
    repair = journal.get("active_repair")
    return repair if isinstance(repair, dict) else None


def repair_page_record(project: Path, page: str) -> dict[str, object]:
    repair = active_repair(project)
    if repair is None or repair.get("status") != "active":
        raise RuntimeError("no active page suffix repair exists")
    if repair.get("current_page") != page:
        raise RuntimeError(
            f"repair expects {repair.get('current_page')}, received {page}"
        )
    pages = repair.get("pages")
    if not isinstance(pages, list):
        raise RuntimeError("active repair page roster is invalid")
    for record in pages:
        if isinstance(record, dict) and record.get("page") == page:
            return record
    raise RuntimeError(f"active repair has no record for {page}")


def expected_next(events: list[object]) -> tuple[str, str]:
    if not events:
        return "P01", ORDER[0]
    last = events[-1]
    if not isinstance(last, dict):
        raise RuntimeError("execution journal contains an invalid event")
    page = last.get("page")
    stage = last.get("stage")
    if not isinstance(page, str) or stage not in ORDER:
        raise RuntimeError("execution journal contains an invalid page or stage")
    index = ORDER.index(str(stage))
    if index + 1 < len(ORDER):
        return page, ORDER[index + 1]
    page_number = int(page[1:]) + 1
    return f"P{page_number:02d}", ORDER[0]


def append_events(
    project: Path,
    page: str,
    stage_artifacts: Iterable[tuple[str, Path]],
) -> dict[str, object]:
    project = project.resolve()
    journal = load_live_journal(project)
    events = journal["events"]
    assert isinstance(events, list)
    additions: list[dict[str, object]] = []
    for stage, artifact_value in stage_artifacts:
        if stage == "render":
            expected_render = (project / "analysis" / "renders" / f"{page}.png").resolve()
            supplied_render = (
                artifact_value if artifact_value.is_absolute() else project / artifact_value
            ).resolve()
            if supplied_render != expected_render:
                raise RuntimeError(
                    f"render evidence for {page} must use analysis/renders/{page}.png"
                )
        expected_page, expected_stage = expected_next(events + additions)
        if (page, stage) != (expected_page, expected_stage):
            raise RuntimeError(
                f"expected {expected_page} {expected_stage}, received {page} {stage}"
            )
        artifact = safe_artifact(project, artifact_value)
        additions.append(
            {
                "page": page,
                "stage": stage,
                "artifact": str(artifact.relative_to(project)),
                "sha256": sha256(artifact),
                "recorded_at_ns": time.time_ns(),
            }
        )
    events.extend(additions)
    if additions and additions[-1].get("stage") == "complete":
        repair = journal.get("active_repair")
        if isinstance(repair, dict) and repair.get("status") == "active":
            if repair.get("current_page") != page:
                raise RuntimeError(
                    f"repair expected {repair.get('current_page')} to complete before {page}"
                )
            pages = repair.get("pages")
            completed = repair.get("completed_pages")
            if not isinstance(pages, list) or not isinstance(completed, list):
                raise RuntimeError("active repair state is invalid")
            roster = [
                record.get("page")
                for record in pages
                if isinstance(record, dict)
            ]
            if page not in roster:
                raise RuntimeError(f"active repair does not include {page}")
            completed.append(page)
            current_index = roster.index(page)
            if current_index + 1 < len(roster):
                repair["current_page"] = roster[current_index + 1]
                repair["completed_pages"] = completed
                journal["active_repair"] = repair
            else:
                completed_repair = dict(repair)
                completed_repair["status"] = "completed"
                completed_repair["completed_pages"] = completed
                completed_repair["completed_at_ns"] = time.time_ns()
                journal.pop("active_repair", None)
                journal["last_repair"] = completed_repair
    journal["updated_at_ns"] = time.time_ns()
    output = write_journal(project, journal)
    return {
        "status": "recorded",
        "page": page,
        "stages": [stage for stage, _ in stage_artifacts],
        "journal": str(output),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Append one real render, review, or completion event."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("page")
    parser.add_argument("stage", choices=("render", "review", "complete"))
    parser.add_argument("artifact", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        result = append_events(
            args.project.resolve(),
            args.page,
            [(args.stage, args.artifact)],
        )
    except (OSError, RuntimeError, ValueError) as exc:
        result = {"status": "failed", "error": str(exc)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst execution journal: {result['status']}")
        if result.get("error"):
            print(f"ERROR: {result['error']}")
    return 0 if result["status"] == "recorded" else 1


if __name__ == "__main__":
    raise SystemExit(main())
