#!/usr/bin/env python3
"""Advance one existing-deck revision through a single-action control plane.

Boundary: deterministic task-local PPT Pro revision workflow. It owns revision
state, exact action paths, timing transitions, deterministic tool execution,
and recovery. It never calls a model, chooses content, or writes Catalyst
server/UI/product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import sys
import time
from typing import Any


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.author import workflow_timing as TIMING
from scripts.revision import revision_apply as APPLY
from scripts.revision import revision_context as CONTEXT
from scripts.revision import revision_integrity as INTEGRITY
from scripts.revision import revision_receipt as RECEIPT
from scripts.validate import evidence_contracts as EVIDENCE
from scripts.validate import revision_manifest_gate as MANIFEST


SCHEMA = "catalyst.ppt-revision-workflow-state.v1"
QA_SCHEMA = "catalyst.ppt-revision-qa.v1"
MECHANICAL_FAILURE_SCHEMA = "catalyst.ppt-revision-mechanical-failure.v1"
MECHANICAL_RECOVERY_SCHEMA = "catalyst.ppt-revision-mechanical-recovery.v1"
MAX_DRIVE_STEPS = 8
ENGINE_ENTRY = SKILL_ROOT / "scripts" / "render" / "catalyst_ppt_engine.py"
APPLY_ENTRY = SKILL_ROOT / "scripts" / "revision" / "revision_apply.py"
MUTATION_KINDS = {
    "content_edit",
    "layout_edit",
    "media_edit",
    "native_edit",
    "redesign",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def state_path(project: Path) -> Path:
    return project / "analysis" / "revision_workflow_state.json"


def write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def load_object(path: Path, label: str) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid {label}: {exc}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError(f"{label} root must be an object")
    return payload


def load_state(project: Path) -> dict[str, Any]:
    state = load_object(state_path(project), "revision workflow state")
    if state.get("schema") != SCHEMA:
        raise RuntimeError("revision workflow state schema is invalid")
    return state


def project_source(project: Path, source: Path) -> Path:
    source = source.resolve()
    try:
        source.relative_to(project)
    except ValueError as exc:
        raise RuntimeError("revision source must already be inside the task project") from exc
    if not source.is_file():
        raise RuntimeError(f"revision source is missing: {source}")
    return source


def base_action(
    project: Path,
    state: dict[str, Any],
    *,
    kind: str,
    read_paths: list[Path],
    input_paths: list[Path] | None = None,
    output_paths: list[Path],
    **extra: object,
) -> dict[str, object]:
    paths = [path for path in read_paths if path.is_file()]
    serialized_paths = [str(path) for path in paths]
    serialized_inputs = [path.as_posix() for path in (input_paths or [])]
    argv = extra.pop("argv", [])
    wait = extra.pop("wait", bool(argv))
    serialized_outputs = [path.as_posix() for path in output_paths]
    action = {
        "kind": kind,
        "revision": state["revision"],
        "read_exactly": serialized_paths,
        "read_paths": serialized_paths,
        "input_paths": serialized_inputs,
        "output_paths": serialized_outputs,
        "argv": argv,
        "wait": wait,
        "forbid_broad_skill_reads": True,
        "forbidden": [
            str(SKILL_ROOT / "SKILL.md"),
            str(SKILL_ROOT / "references" / "generation-main-chain.md"),
            str(SKILL_ROOT / "scripts" / "validate"),
            str(SKILL_ROOT / "references" / "presentation-engine"),
        ],
        **extra,
    }
    return action


def mechanical_failure_type(kind: object) -> str:
    return {
        "build-revision-apply-plan": "apply-plan-build-failed",
        "run-revision-apply": "native-writeback-failed",
        "run-revision-integrity": "revision-integrity-failed",
        "finalize-revision": "revision-finalization-failed",
    }.get(kind, "revision-mechanical-action-failed")


def mechanical_input_fingerprint(action: dict[str, object]) -> str:
    """Bind one revision mechanical attempt to its declared inputs."""
    declared: list[str] = []
    for key in ("read_paths", "input_paths"):
        values = action.get(key)
        if isinstance(values, list):
            declared.extend(str(value) for value in values if isinstance(value, str))
    files: list[dict[str, object]] = []
    for value in sorted(set(declared)):
        path = Path(value)
        files.append(
            {
                "path": value,
                "exists": path.is_file(),
                "sha256": sha256(path) if path.is_file() else None,
            }
        )
    payload = {
        "kind": action.get("kind"),
        "argv": action.get("argv"),
        "files": files,
    }
    return hashlib.sha256(
        json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()


def mechanical_recovery_path(project: Path, revision: int) -> Path:
    return (
        project
        / "analysis"
        / "revision-mechanical-recoveries"
        / f"revision-{revision:03d}.json"
    )


def terminalize_mechanical_blocker(
    project: Path,
    state: dict[str, Any],
    reason: str,
) -> dict[str, object]:
    """Persist a stable terminal action after the only recovery is consumed."""
    blocker = state.get("mechanical_blocker")
    if not isinstance(blocker, dict):
        raise RuntimeError("revision has no mechanical blocker to terminate")
    existing = state.get("next_action")
    if isinstance(existing, dict) and existing.get("kind") == "stop-revision-mechanical-blocker":
        return {
            "status": "failed",
            "phase": state["phase"],
            "revision": state["revision"],
            "action": existing,
        }
    failure_path = RECEIPT.project_artifact(
        project,
        blocker.get("receipt"),
        "revision mechanical failure receipt",
    )
    recovery_path = mechanical_recovery_path(project, int(state["revision"]))
    recovery = {
        "schema": MECHANICAL_RECOVERY_SCHEMA,
        "revision": state["revision"],
        "failure_receipt": failure_path.relative_to(project).as_posix(),
        "failure_receipt_sha256": sha256(failure_path),
        "failure_fingerprint": blocker.get("failure_fingerprint"),
        "status": "terminal",
        "attempts": 1,
        "message": reason,
        "finished_at_ns": time.time_ns(),
    }
    if not recovery_path.exists():
        write_json(recovery_path, recovery)
    action = base_action(
        project,
        state,
        kind="stop-revision-mechanical-blocker",
        read_paths=[failure_path, recovery_path],
        output_paths=[],
        failures=[reason],
        failure_type=blocker.get("failure_type"),
        failure_fingerprint=blocker.get("failure_fingerprint"),
        failure_receipt=str(failure_path),
        recovery_receipt=str(recovery_path),
        recovery_attempts=1,
    )
    blocker["status"] = "terminal"
    blocker["recovery_attempts"] = 1
    state["next_action"] = action
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    return {
        "status": "failed",
        "phase": state["phase"],
        "revision": state["revision"],
        "action": action,
    }


def persist_mechanical_blocker(
    project: Path,
    state: dict[str, Any],
    action: dict[str, object],
    error: Exception,
) -> dict[str, object]:
    """Persist one hash-bound failure and expose no alternative control path."""
    project = project.resolve()
    kind = action.get("kind")
    failure_type = mechanical_failure_type(kind)
    message = str(error).strip() or error.__class__.__name__
    input_fingerprint = mechanical_input_fingerprint(action)
    failure_fingerprint = hashlib.sha256(
        json.dumps(
            {
                "kind": kind,
                "input_fingerprint": input_fingerprint,
                "message": message,
            },
            ensure_ascii=False,
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()
    receipt_path = (
        project
        / "analysis"
        / "revision-mechanical-failures"
        / f"revision-{int(state['revision']):03d}.json"
    )
    receipt = {
        "schema": MECHANICAL_FAILURE_SCHEMA,
        "revision": state["revision"],
        "phase": state["phase"],
        "action_kind": kind,
        "action_argv": action.get("argv", []),
        "read_paths": action.get("read_paths", []),
        "input_paths": action.get("input_paths", []),
        "input_fingerprint": input_fingerprint,
        "failure_fingerprint": failure_fingerprint,
        "failure_type": failure_type,
        "message": message,
        "failed_at_ns": time.time_ns(),
    }
    write_json(receipt_path, receipt)
    completion_command = [
        sys.executable,
        str(ENGINE_ENTRY),
        "revision-workflow",
        "recover-mechanical",
        str(project),
        "--json",
    ]
    repair = base_action(
        project,
        state,
        kind="repair-revision-mechanical",
        read_paths=[receipt_path],
        output_paths=[],
        failures=[message],
        failure_type=failure_type,
        failure_fingerprint=failure_fingerprint,
        failure_receipt=str(receipt_path),
        completion_command=completion_command,
        instruction=(
            "Run completion_command exactly once. The failed argv is audit-only in "
            "failure_receipt; rerunning it directly cannot clear this blocker."
        ),
    )
    state["mechanical_blocker"] = {
        "failure_type": failure_type,
        "failure_fingerprint": failure_fingerprint,
        "receipt": receipt_path.relative_to(project).as_posix(),
        "receipt_sha256": sha256(receipt_path),
        "recovery_attempts": 0,
    }
    state["next_action"] = repair
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    return {
        "status": "blocked",
        "phase": state["phase"],
        "revision": state["revision"],
        "action": repair,
    }


def manifest_action(
    project: Path,
    state: dict[str, Any],
    failures: list[str] | None = None,
    *,
    source_summary: Path | None = None,
    include_source_summary: bool = True,
) -> dict[str, object]:
    reads = [
        SKILL_ROOT / "references" / "revise-existing-deck-contract.md",
        project / "analysis" / "revision_manifest.json",
    ]
    if include_source_summary:
        reads.append(
            source_summary
            or project / "analysis" / "revision-context" / "source-summary.json"
        )
    reads.extend([
        project / "analysis" / "revision-context" / "context.json",
        project / "analysis" / "revision_delta.json",
    ])
    library = APPLY.native_library_path(project)
    if library.is_file():
        reads.append(library)
    outputs = [project / "analysis" / "revision_manifest.json"]
    if state.get("route") == "template-fill":
        outputs.extend([
            APPLY.native_plan_path(project),
            project / "analysis" / APPLY.NATIVE_CHECK_NAME,
        ])
    return base_action(
        project,
        state,
        kind="complete-revision-manifest",
        read_paths=reads,
        output_paths=outputs,
        failures=failures or [],
        completion_command=[
            sys.executable,
            str(Path(__file__).resolve()),
            "complete-manifest",
            str(project),
            "--completion-json",
            "<JSON matching completion_schema>",
        ],
        completion_schema={
            "source_edits": (
                "array of real source-page mutations only; each item requires "
                "source_slide, mutation_kind=content_edit|layout_edit|media_edit|"
                "native_edit|redesign, page_purpose, requested_change, evidence, "
                "acceptance. no_change/preserve/visual_reference are forbidden. "
                "route=template-fill also requires native_edits selected from the "
                "read-only surface library: "
                "use the compiler's flat field contract exactly. text edit="
                "{kind: text, source_slide: <target slide>, slot_id: <exact slot_id>, "
                "text: <replacement>}; table edit={kind: table, source_slide: "
                "<target slide>, table_id: <exact table_id>, cells: "
                "[{row: <int>, col: <int>, text: <replacement>}]}; classic-chart "
                "edit={kind: classic-chart, source_slide: <target slide>, chart_id: "
                "<exact chart_id>, categories: [<label>], series: "
                "[{name: <label>, values: [<number>]}]}. Do not wrap selectors in "
                "selector/value fields"
            ),
            "insertions": (
                "array of new-page semantic intents; each item requires placement="
                "append_end|after_source_slide, visual_reference_slide, page_purpose, "
                "requested_change, evidence, acceptance. after_source_slide is required "
                "only for after_source_slide placement and forbidden for append_end"
            ),
            "visual_references": (
                "array of read-only visual references. Use {source_slide, purpose} for "
                "a page in the source deck or {pptx, pages, purpose} for a project-local "
                "reference deck. These records never create mutation targets"
            ),
        },
        instruction=(
            "Provide only source_edits, insertions, and visual_references as "
            "completion_schema JSON to completion_command. For template-fill, choose only "
            "an exact native surface whose capacity and edit capability can be proved, "
            "and emit native_edits with the exact flat keys declared above; "
            "otherwise stop and restart with affected-page-regeneration. The compiler owns "
            "target and immutable rosters, source-to-output mapping, insertion positions, "
            "allowed surfaces, "
            "IDs, native plan/check/hash, and acceptance aggregation. Do not edit machine files."
        ),
    )


def complete_manifest(
    project: Path,
    *,
    source_edits: list[dict[str, object]],
    insertions: list[dict[str, object]],
    visual_references: list[dict[str, object]],
) -> dict[str, object]:
    """Compile semantic revision judgments into one mechanical manifest."""
    project = project.resolve()
    path = project / "analysis" / "revision_manifest.json"
    old_bytes = path.read_bytes()
    payload = load_object(path, "revision manifest")
    page_count = payload.get("source_page_count")
    if not isinstance(page_count, int) or page_count < 1:
        raise RuntimeError("mechanical manifest has an invalid source_page_count")
    if not isinstance(source_edits, list):
        raise RuntimeError("source_edits must be an array")
    if not isinstance(insertions, list):
        raise RuntimeError("insertions must be an array")
    if not isinstance(visual_references, list):
        raise RuntimeError("visual_references must be an array")
    if not source_edits and not insertions:
        raise RuntimeError("revision intent must contain a real source edit or insertion")
    semantic_changes: list[dict[str, object]] = []
    insertion_specs: list[tuple[int, int, int, str, dict[str, object]]] = []
    native_edits: list[dict[str, object]] = []
    normalized_source_edits: list[dict[str, object]] = []
    targets: set[int] = set()
    route = payload.get("route")
    for index, change in enumerate(source_edits):
        if not isinstance(change, dict):
            raise RuntimeError(f"source_edits[{index}] must be an object")
        for field in ("page_purpose", "requested_change", "evidence", "acceptance"):
            if not isinstance(change.get(field), str) or not str(change[field]).strip():
                raise RuntimeError(f"source_edits[{index}].{field} is required")
        target = change.get("source_slide")
        if not isinstance(target, int) or not 1 <= target <= page_count:
            raise RuntimeError(f"source_edits[{index}].source_slide is invalid")
        if target in targets:
            raise RuntimeError(f"source_edits[{index}].source_slide is duplicated")
        mutation_kind = change.get("mutation_kind")
        if mutation_kind not in MUTATION_KINDS:
            raise RuntimeError(
                f"source_edits[{index}].mutation_kind is invalid; allowed="
                + ",".join(sorted(MUTATION_KINDS))
            )
        targets.add(target)
        normalized = {
            "source_slide": target,
            "mutation_kind": mutation_kind,
            "page_purpose": str(change["page_purpose"]).strip(),
            "requested_change": str(change["requested_change"]).strip(),
            "evidence": str(change["evidence"]).strip(),
            "acceptance": str(change["acceptance"]).strip(),
        }
        declared_native = change.get("native_edits")
        if route == "template-fill":
            if mutation_kind != "native_edit":
                raise RuntimeError(
                    f"source_edits[{index}].mutation_kind must be native_edit for template-fill"
                )
            if not isinstance(declared_native, list) or not declared_native:
                raise RuntimeError(
                    f"source_edits[{index}].native_edits is required for template-fill"
                )
            normalized["native_edits"] = declared_native
            native_edits.extend(declared_native)
        elif declared_native is not None:
            raise RuntimeError(
                f"source_edits[{index}].native_edits is only valid for template-fill"
            )
        normalized_source_edits.append(normalized)
        semantic_changes.append({
            "location": f"P{target:02d}",
            "mutation_kind": mutation_kind,
            "page_purpose": normalized["page_purpose"],
            "requested_change": normalized["requested_change"],
            "evidence": normalized["evidence"],
            "acceptance": normalized["acceptance"],
        })

    for index, change in enumerate(insertions):
        if not isinstance(change, dict):
            raise RuntimeError(f"insertions[{index}] must be an object")
        for field in ("page_purpose", "requested_change", "evidence", "acceptance"):
            if not isinstance(change.get(field), str) or not str(change[field]).strip():
                raise RuntimeError(f"insertions[{index}].{field} is required")
        if route == "template-fill":
            raise RuntimeError("template-fill cannot insert slides")
        placement = change.get("placement")
        if placement not in {"append_end", "after_source_slide"}:
            raise RuntimeError(f"insertions[{index}].placement is invalid")
        if placement == "append_end":
            if "after_source_slide" in change:
                raise RuntimeError(
                    f"insertions[{index}] append_end must not declare after_source_slide"
                )
            after_source = page_count
        else:
            after_source = change.get("after_source_slide")
        visual_reference = change.get("visual_reference_slide")
        if not isinstance(after_source, int) or not 0 <= after_source <= page_count:
            raise RuntimeError(f"insertions[{index}].after_source_slide is invalid")
        if (
            not isinstance(visual_reference, int)
            or not 1 <= visual_reference <= page_count
        ):
            raise RuntimeError(f"insertions[{index}].visual_reference_slide is invalid")
        insertion_specs.append((index, after_source, visual_reference, placement, change))
        semantic_changes.append({
            "location": f"after P{after_source:02d}",
            "mutation_kind": "insert_page",
            "page_purpose": str(change["page_purpose"]).strip(),
            "requested_change": str(change["requested_change"]).strip(),
            "evidence": str(change["evidence"]).strip(),
            "acceptance": str(change["acceptance"]).strip(),
        })

    normalized_visual_references: list[dict[str, object]] = []
    visual_context_sources: list[dict[str, object]] = []
    for index, reference in enumerate(visual_references):
        if not isinstance(reference, dict):
            raise RuntimeError(f"visual_references[{index}] must be an object")
        purpose = reference.get("purpose")
        if not isinstance(purpose, str) or not purpose.strip():
            raise RuntimeError(f"visual_references[{index}].purpose is required")
        if "source_slide" in reference:
            source_slide = reference.get("source_slide")
            if not isinstance(source_slide, int) or not 1 <= source_slide <= page_count:
                raise RuntimeError(f"visual_references[{index}].source_slide is invalid")
            if source_slide in targets:
                raise RuntimeError(
                    f"visual_references[{index}].source_slide cannot also be a mutation target"
                )
            normalized_visual_references.append({
                "source_slide": source_slide,
                "purpose": purpose.strip(),
            })
            continue
        if not isinstance(reference.get("pptx"), str) or not isinstance(
            reference.get("pages"), list
        ):
            raise RuntimeError(
                f"visual_references[{index}] requires source_slide or pptx/pages"
            )
        normalized = {
            "pptx": str(reference["pptx"]),
            "pages": list(reference["pages"]),
            "purpose": purpose.strip(),
        }
        normalized_visual_references.append(normalized)
        visual_context_sources.append(normalized)

    compiled_insertions: list[dict[str, object]] = []
    for change_index, after_source, visual_reference, placement, semantic in insertion_specs:
        prior_or_same = sum(
            1
            for candidate_index, candidate_after, _reference, _placement, _semantic in insertion_specs
            if candidate_after < after_source
            or (candidate_after == after_source and candidate_index <= change_index)
        )
        output_slide = after_source + prior_or_same
        compiled_insertions.append({
            "placement": placement,
            "after_source_slide": after_source,
            "output_slide": output_slide,
            "clone_source_slide": visual_reference,
            "change_id": f"C{change_index + 1:03d}",
            "page_purpose": str(semantic["page_purpose"]).strip(),
            "requested_change": str(semantic["requested_change"]).strip(),
            "evidence": str(semantic["evidence"]).strip(),
            "acceptance": str(semantic["acceptance"]).strip(),
        })
        semantic_changes[len(source_edits) + change_index]["location"] = f"P{output_slide:02d}"
    insertion_anchors = [after for _index, after, _reference, _placement, _semantic in insertion_specs]
    for change_index, change in enumerate(normalized_source_edits):
        target = int(change["source_slide"])
        output_slide = target + sum(anchor < target for anchor in insertion_anchors)
        semantic_changes[change_index]["location"] = f"P{output_slide:02d}"
    neighbors = {
        neighbor
        for target in targets
        for neighbor in (target - 1, target + 1)
        if 1 <= neighbor <= page_count and neighbor not in targets
    }
    neighbors.update(after for _index, after, _reference, _placement, _semantic in insertion_specs if after > 0)
    neighbors.update(reference for _index, _after, reference, _placement, _semantic in insertion_specs)
    neighbors.update(
        int(reference["source_slide"])
        for reference in normalized_visual_references
        if isinstance(reference.get("source_slide"), int)
    )
    acceptance_checks = list(dict.fromkeys([
        "最终 PPTX 可打开且保持可编辑",
        "未修改页通过确定性一致性检查",
        *[str(change["acceptance"]).strip() for change in normalized_source_edits],
        *[str(change["acceptance"]).strip() for change in compiled_insertions],
    ]))
    mechanical = {
        field: payload.get(field)
        for field in (
            "schema",
            "source",
            "source_sha256",
            "source_page_count",
            "route",
        )
    }
    sorted_targets = sorted(targets)
    payload.update({
        "semantic_intent_version": 1,
        "source_edits": normalized_source_edits,
        "target_slides": sorted_targets,
        "immutable_slides": [
            number for number in range(1, page_count + 1) if number not in targets
        ],
        "neighbor_slides": sorted(neighbors),
        "dependent_slides": [],
        "allowed_surfaces": [],
        "insertions": compiled_insertions,
        "visual_references": normalized_visual_references,
        "visual_context_sources": visual_context_sources,
        "changes": semantic_changes,
        "acceptance_checks": acceptance_checks,
    })
    native_plan_path = APPLY.native_plan_path(project)
    old_native_plan = native_plan_path.read_bytes() if native_plan_path.is_file() else None
    if route == "template-fill":
        payload["native_fill_plan"] = APPLY.compile_native_fill_plan(
            project,
            payload,
            native_edits,
        )
    else:
        payload.pop("native_fill_plan", None)
    if any(payload.get(field) != value for field, value in mechanical.items()):
        raise RuntimeError("manifest completion cannot alter mechanical source scope")
    report_path = project / "analysis" / "revision_manifest_report.json"
    try:
        write_json(path, payload)
        report = MANIFEST.validate(project)
        write_json(report_path, report)
        if report.get("status") != "passed":
            raise RuntimeError(
                "revision manifest completion is invalid: "
                + " | ".join(str(item) for item in report.get("failures", []))
            )
    except Exception:
        path.write_bytes(old_bytes)
        if old_native_plan is None:
            native_plan_path.unlink(missing_ok=True)
        else:
            native_plan_path.write_bytes(old_native_plan)
        raise
    result: dict[str, object] = {
        "status": "completed",
        "manifest": str(path),
        "report": str(report_path),
    }
    if state_path(project).is_file():
        state = load_state(project)
        state["target_slides"] = sorted_targets
        state["updated_at_ns"] = time.time_ns()
        write_json(state_path(project), state)
        result["next_action"] = advance(project)["action"]
    return result


def authoring_action(
    project: Path,
    state: dict[str, Any],
    manifest: dict[str, Any],
) -> dict[str, object]:
    revision = int(state["revision"])
    output_slides = sorted(APPLY.editable_output_slides(manifest))
    root = project / "analysis" / "revision-pages" / f"revision-{revision:03d}"
    plan_path = project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json"
    capability = APPLY.capability_preflight(project)
    if capability.get("status") != "passed":
        return base_action(
            project,
            state,
            kind="revision-writeback-blocked",
            read_paths=[project / "analysis" / "revision_manifest.json"],
            output_paths=[],
            failures=capability.get("failures", []),
            instruction=(
                "Stop before authoring. Surface the original writeback blocker exactly; "
                "do not explore OfficeCLI or create a fallback generator."
            ),
        )

    native = manifest.get("native_fill_plan")
    if manifest.get("route") == "template-fill" and isinstance(native, dict):
        native_path = RECEIPT.project_artifact(
            project,
            native.get("path"),
            "native fill plan",
        )
        if native.get("sha256") != sha256(native_path):
            raise RuntimeError("native fill plan is stale")
        return base_action(
            project,
            state,
            kind="build-revision-apply-plan",
            read_paths=[
                project / "analysis" / "revision_manifest.json",
                native_path,
                project / str(native.get("check_report") or ""),
            ],
            output_paths=[plan_path],
            argv=[
                sys.executable,
                str(APPLY_ENTRY),
                "build-plan",
                str(project),
                "--revision",
                str(revision),
                "--json",
            ],
            deterministic=True,
        )

    common_reads = [
        SKILL_ROOT / "references" / "revise-existing-deck-contract.md",
        project / "analysis" / "revision_manifest.json",
        project / "analysis" / "revision-context" / "context.json",
        project / "analysis" / "revision_delta.json",
    ]
    try:
        common_reads.extend(CONTEXT.context_artifact_paths(project))
    except RuntimeError:
        # Legacy/unit fixtures may not contain the richer artifact roster. A
        # real capture always does; the context receipt remains an exact input.
        pass

    manifest_path = project / "analysis" / "revision_manifest.json"
    for index, output_slide in enumerate(output_slides):
        page = f"P{output_slide:02d}"
        remaining = [f"P{number:02d}" for number in output_slides[index + 1 :]]
        page_root = root / page
        svg = page_root / "candidate.svg"
        candidate = page_root / "candidate.pptx"
        preview = page_root / "preview.png"
        authoring_path = page_root / "authoring.json"
        qa_path = page_root / "qa.json"
        authoring: dict[str, Any] | None = None
        authoring_failure: str | None = None
        if authoring_path.is_file():
            try:
                authoring = load_object(authoring_path, f"{page} authoring")
                if authoring.get("schema") != APPLY.AUTHORING_SCHEMA:
                    raise RuntimeError("schema is invalid")
                if authoring.get("revision") != revision or authoring.get("output_slide") != output_slide:
                    raise RuntimeError("scope is stale")
                if authoring.get("manifest_sha256") != sha256(manifest_path):
                    raise RuntimeError("manifest binding is stale")
                for path_value, hash_value, label in (
                    (authoring.get("svg"), authoring.get("svg_sha256"), "SVG"),
                    (authoring.get("candidate_pptx"), authoring.get("candidate_sha256"), "candidate"),
                    (authoring.get("preview"), authoring.get("preview_sha256"), "preview"),
                ):
                    artifact = RECEIPT.project_artifact(project, path_value, f"{page} {label}")
                    if hash_value != sha256(artifact):
                        raise RuntimeError(f"{label} hash is stale")
            except RuntimeError as exc:
                authoring = None
                authoring_failure = str(exc)

        if authoring is None:
            return base_action(
                project,
                state,
                kind="repair-revision-page" if authoring_failure else "author-affected-pages",
                read_paths=common_reads + ([preview, authoring_path, qa_path] if authoring_failure else []),
                input_paths=[svg],
                output_paths=[svg, candidate, preview, authoring_path],
                pages=[page],
                remaining_pages=remaining,
                plan_path=plan_path.as_posix(),
                failures=[authoring_failure] if authoring_failure else [],
                completion_command=[
                    sys.executable,
                    str(APPLY_ENTRY),
                    "build-candidate",
                    str(project),
                    "--revision",
                    str(revision),
                    "--output-slide",
                    str(output_slide),
                    "--svg",
                    str(svg),
                    "--json",
                ],
                completion_schema={
                    "artifact": str(svg),
                    "format": "one 1280x720 SVG page with native-editable semantics",
                },
                instruction=(
                    f"Author only {page} as candidate.svg using the exact page Context. "
                    "Then run completion_command exactly. Do not write PPTX, Python, Shell, "
                    "authoring JSON, QA JSON, or the apply plan yourself."
                ),
            )

        qa: dict[str, Any] | None = None
        if qa_path.is_file():
            try:
                qa = load_object(qa_path, f"{page} QA")
                if qa.get("schema") != APPLY.PAGE_QA_SCHEMA:
                    raise RuntimeError("QA schema is invalid")
                if qa.get("authoring_sha256") != sha256(authoring_path):
                    raise RuntimeError("QA is stale")
                qa_status = qa.get("status")
                qa_hard = qa.get("hard_issues")
                if qa_status == "passed" and qa_hard != []:
                    raise RuntimeError("passed QA cannot retain Hard issues")
                if qa_status == "failed" and (
                    not isinstance(qa_hard, list) or not qa_hard
                ):
                    raise RuntimeError("failed QA must name Hard issues")
                if qa_status == "passed-with-warnings" and (
                    not isinstance(qa_hard, list)
                    or not qa_hard
                    or qa.get("delivery_warnings") != qa_hard
                    or qa.get("manual_adjustment_recommended") is not True
                ):
                    raise RuntimeError("warning QA must disclose every residual Hard issue")
                if qa_status not in {"passed", "failed", "passed-with-warnings"}:
                    raise RuntimeError("QA status is invalid")
            except RuntimeError:
                qa = None
        if qa is None:
            return base_action(
                project,
                state,
                kind="review-revision-page",
                read_paths=[authoring_path, candidate, preview],
                output_paths=[qa_path],
                pages=[page],
                remaining_pages=remaining,
                completion_command=[
                    sys.executable,
                    str(APPLY_ENTRY),
                    "review-candidate",
                    str(project),
                    "--revision",
                    str(revision),
                    "--output-slide",
                    str(output_slide),
                    "--review-json",
                    "<JSON matching completion_schema>",
                    "--json",
                ],
                completion_schema={
                    "hard_issues": "string array; only visible/semantic/editability blockers",
                    "soft_issues": "string array; non-blocking visible issues",
                    "advisories": "string array; invisible or render-equivalent notes",
                },
                hard_rule=(
                    "Hard must be repaired. Soft and Advisory are recorded and do not reopen the page."
                ),
            )
        if qa.get("status") not in {"passed", "passed-with-warnings"}:
            authoring_failure = " | ".join(str(item) for item in qa.get("hard_issues", []))
            return base_action(
                project,
                state,
                kind="repair-revision-page",
                read_paths=common_reads + [authoring_path, preview, qa_path],
                input_paths=[svg],
                output_paths=[svg, candidate, preview, authoring_path],
                pages=[page],
                remaining_pages=remaining,
                failures=[authoring_failure or f"{page} visible QA failed"],
                completion_command=[
                    sys.executable,
                    str(APPLY_ENTRY),
                    "build-candidate",
                    str(project),
                    "--revision",
                    str(revision),
                    "--output-slide",
                    str(output_slide),
                    "--svg",
                    str(svg),
                    "--json",
                ],
                instruction=f"Repair only the Hard issue on {page}, then run completion_command.",
            )

    return base_action(
        project,
        state,
        kind="build-revision-apply-plan",
        read_paths=[manifest_path] + [
            root / f"P{number:02d}" / name
            for number in output_slides
            for name in ("authoring.json", "qa.json")
        ],
        output_paths=[plan_path],
        argv=[
            sys.executable,
            str(APPLY_ENTRY),
            "build-plan",
            str(project),
            "--revision",
            str(revision),
            "--json",
        ],
        deterministic=True,
    )


def set_phase(project: Path, state: dict[str, Any], phase: str) -> None:
    if state.get("phase") == phase:
        return
    old = state.get("phase")
    if isinstance(old, str) and old in TIMING.STAGES:
        TIMING.ensure_completed(project, "reviseExisting", old)
    if phase in TIMING.STAGES:
        TIMING.ensure_started(project, "reviseExisting", phase)
    state["phase"] = phase
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)


def save_action(
    project: Path,
    state: dict[str, Any],
    action: dict[str, object],
) -> dict[str, object]:
    state["next_action"] = action
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    return {
        "status": "completed" if action["kind"] == "deliver-revision" else "ready",
        "phase": state["phase"],
        "revision": state["revision"],
        "action": action,
    }


def bootstrap(
    project: Path,
    source: Path,
    *,
    target_slides: list[int],
    route: str,
) -> dict[str, object]:
    project = project.resolve()
    source = project_source(project, source)
    existing = state_path(project)
    if existing.is_file():
        state = load_state(project)
        if (
            state.get("source_sha256") != sha256(source)
            or state.get("target_slides") != target_slides
            or state.get("route") != route
        ):
            raise RuntimeError("revision workflow is already bootstrapped with different inputs")
        return advance(project)
    manifest_path = project / "analysis" / "revision_manifest.json"
    timing_path = TIMING.output_path(project, "reviseExisting")
    if manifest_path.exists():
        raise RuntimeError("revision manifest exists without revision workflow state")
    try:
        TIMING.ensure_started(project, "reviseExisting", "source-inspection")
        MANIFEST.scaffold(
            project,
            source,
            target_slides=target_slides,
            route=route,
        )
        inspection = CONTEXT.inspect_source(project)
        summary_value = inspection.get("summary")
        if not isinstance(summary_value, str) or not summary_value:
            raise RuntimeError("revision source inspection did not return a summary path")
        if route == "template-fill":
            APPLY.inspect_native_edit_surfaces(project, source)
        TIMING.ensure_completed(project, "reviseExisting", "source-inspection")
        TIMING.ensure_started(project, "reviseExisting", "manifest")
        state = {
            "schema": SCHEMA,
            "revision": 1,
            "phase": "manifest",
            "route": route,
            "source": source.relative_to(project).as_posix(),
            "source_sha256": sha256(source),
            "target_slides": target_slides,
            "created_at_ns": time.time_ns(),
            "updated_at_ns": time.time_ns(),
        }
        write_json(state_path(project), state)
        return save_action(
            project,
            state,
            manifest_action(project, state, source_summary=Path(summary_value)),
        )
    except Exception:
        for path in (
            manifest_path,
            project / "analysis" / "revision_manifest_report.json",
            project / "analysis" / "revision-context" / "context.json",
            project / "analysis" / "revision-context" / "source-summary.json",
            APPLY.native_library_path(project),
            APPLY.native_plan_path(project),
            project / "analysis" / APPLY.NATIVE_CHECK_NAME,
            timing_path,
            state_path(project),
        ):
            path.unlink(missing_ok=True)
        raise


def validate_qa(
    project: Path,
    state: dict[str, Any],
    manifest: dict[str, Any],
    active: dict[str, Any],
) -> tuple[Path, list[str]]:
    path = project / "analysis" / "revision_qa.json"
    failures: list[str] = []
    if not path.is_file():
        return path, ["revision QA record is missing"]
    try:
        qa = load_object(path, "revision QA")
    except RuntimeError as exc:
        return path, [str(exc)]
    if qa.get("schema") != QA_SCHEMA:
        failures.append("revision QA schema is invalid")
    warning_delivery = qa.get("status") == "passed-with-warnings"
    if qa.get("status") not in {"passed", "passed-with-warnings"}:
        failures.append("revision QA did not pass")
    if qa.get("revision") != state.get("revision"):
        failures.append("revision QA is stale for the active revision")
    if qa.get("output_sha256") != active.get("output_sha256"):
        failures.append("revision QA is stale for the active output")
    expected_pages = sorted(APPLY.editable_output_slides(manifest))
    if qa.get("pages") != expected_pages:
        failures.append("revision QA page roster does not match editable pages")
    hard_issues = qa.get("hard_issues")
    if not isinstance(hard_issues, list) or (hard_issues and not warning_delivery):
        failures.append("revision QA contains unresolved Hard issues")
    if warning_delivery and qa.get("delivery_warnings") != hard_issues:
        failures.append("revision warning delivery must disclose every unresolved Hard issue")
    for field in ("soft_issues", "advisories"):
        if not isinstance(qa.get(field), list):
            failures.append(f"revision QA {field} must be an array")
    previews = qa.get("previews")
    if not isinstance(previews, list) or len(previews) != len(expected_pages):
        failures.append("revision QA must bind one preview per editable page")
    else:
        for index, item in enumerate(previews):
            if not isinstance(item, dict):
                failures.append(f"revision QA preview {index} is invalid")
                continue
            try:
                preview = RECEIPT.project_artifact(
                    project,
                    item.get("path"),
                    f"revision QA preview {index}",
                )
                expected_preview = APPLY.revision_preview_path(
                    project,
                    int(state["revision"]),
                    expected_pages[index],
                ).resolve()
                if preview.resolve() != expected_preview:
                    failures.append(
                        f"revision QA preview {index} does not bind its canonical page"
                    )
                if item.get("sha256") != EVIDENCE.sha256_file(preview):
                    failures.append(f"revision QA preview {index} hash is stale")
            except RuntimeError as exc:
                failures.append(str(exc))
    return path, failures


def complete_qa(
    project: Path,
    *,
    hard_issues: list[str],
    soft_issues: list[str],
    advisories: list[str],
    review_summary: str = "",
) -> dict[str, object]:
    """Bind model-authored QA judgments to deterministic revision evidence."""
    project = project.resolve()
    judgments = {
        "hard_issues": hard_issues,
        "soft_issues": soft_issues,
        "advisories": advisories,
    }
    for field, values in judgments.items():
        if not isinstance(values, list) or any(
            not isinstance(value, str) or not value.strip() for value in values
        ):
            raise RuntimeError(f"revision QA {field} must be an array of non-empty strings")
    if not isinstance(review_summary, str):
        raise RuntimeError("revision QA review_summary must be text")

    state = load_state(project)
    manifest = load_object(
        project / "analysis" / "revision_manifest.json",
        "revision manifest",
    )
    active = load_object(
        project / "analysis" / "revision_active_export.json",
        "active revision export",
    )
    revision = int(state["revision"])
    plan_path = (
        project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json"
    )
    plan = (
        load_object(plan_path, "revision apply plan")
        if plan_path.is_file()
        else {}
    )
    raw_page_warnings = plan.get("delivery_warnings", [])
    if not isinstance(raw_page_warnings, list):
        raise RuntimeError("revision apply plan delivery_warnings must be an array")
    page_warnings: list[str] = []
    for index, warning in enumerate(raw_page_warnings):
        if not isinstance(warning, dict) or not isinstance(
            warning.get("output_slide"), int
        ) or not isinstance(warning.get("hard_issues"), list):
            raise RuntimeError(
                f"revision apply plan delivery_warnings[{index}] is invalid"
            )
        page = int(warning["output_slide"])
        for issue in warning["hard_issues"]:
            if not isinstance(issue, str) or not issue.strip():
                raise RuntimeError(
                    f"revision apply plan delivery_warnings[{index}] issue is invalid"
                )
            page_warnings.append(f"P{page:02d}: {issue.strip()}")
    pages = sorted(APPLY.editable_output_slides(manifest))
    previews: list[dict[str, object]] = []
    for page in pages:
        preview = APPLY.revision_preview_path(project, revision, page).resolve()
        if not preview.is_file():
            raise RuntimeError(f"revision QA preview is missing for P{page:02d}")
        previews.append({
            "page": page,
            "path": preview.relative_to(project).as_posix(),
            "sha256": EVIDENCE.sha256_file(preview),
        })
    if page_warnings and not hard_issues:
        disclosed = list(dict.fromkeys(page_warnings))
        payload = {
            "schema": QA_SCHEMA,
            "status": "passed-with-warnings",
            "revision": revision,
            "output_sha256": active.get("output_sha256"),
            "pages": pages,
            "hard_issues": disclosed,
            "delivery_warnings": disclosed,
            "soft_issues": soft_issues,
            "advisories": advisories,
            "previews": previews,
            "review_summary": review_summary.strip(),
            "manual_adjustment_recommended": True,
        }
        qa_path = project / "analysis" / "revision_qa.json"
        write_json(qa_path, payload)
        state["quality_delivery_warning"] = {
            "source": "capped-page-repair",
            "hard_issues": disclosed,
        }
        state["updated_at_ns"] = time.time_ns()
        write_json(state_path(project), state)
        result = drive(project)
        result["delivery_status"] = "completed-with-warnings"
        result["delivery_warnings"] = disclosed
        return result
    payload = {
        "schema": QA_SCHEMA,
        "status": "failed" if hard_issues else "passed",
        "revision": revision,
        "output_sha256": active.get("output_sha256"),
        "pages": pages,
        "hard_issues": hard_issues,
        "soft_issues": soft_issues,
        "advisories": advisories,
        "previews": previews,
        "review_summary": review_summary.strip(),
    }
    qa_path = project / "analysis" / "revision_qa.json"
    write_json(qa_path, payload)
    if hard_issues:
        failure_fingerprint = hashlib.sha256(
            json.dumps(
                {
                    "pages": pages,
                    "hard_issues": sorted(" ".join(item.split()) for item in hard_issues),
                },
                ensure_ascii=False,
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
        repairs = state.setdefault("quality_repair_fingerprints", {})
        if not isinstance(repairs, dict):
            raise RuntimeError("revision quality repair ledger is invalid")
        if int(repairs.get(failure_fingerprint) or 0) >= 1:
            payload["status"] = "passed-with-warnings"
            payload["delivery_warnings"] = list(hard_issues)
            payload["failure_fingerprint"] = failure_fingerprint
            write_json(qa_path, payload)
            state["quality_delivery_warning"] = {
                "failure_fingerprint": failure_fingerprint,
                "hard_issues": hard_issues,
            }
            state["updated_at_ns"] = time.time_ns()
            write_json(state_path(project), state)
            result = drive(project)
            result["delivery_status"] = "completed-with-warnings"
            result["delivery_warnings"] = list(hard_issues)
            return result
        repairs[failure_fingerprint] = 1
        state["updated_at_ns"] = time.time_ns()
        write_json(state_path(project), state)
    return drive(project)


def advance(project: Path) -> dict[str, object]:
    project = project.resolve()
    state = load_state(project)
    quality_blocker = state.get("quality_blocker")
    if isinstance(quality_blocker, dict):
        action = state.get("next_action")
        if not isinstance(action, dict) or action.get("kind") != "stop-revision-hard-blocker":
            raise RuntimeError("revision quality blocker has no typed terminal action")
        return {
            "status": "failed",
            "phase": state["phase"],
            "revision": state["revision"],
            "action": action,
        }
    blocker = state.get("mechanical_blocker")
    if isinstance(blocker, dict):
        receipt = RECEIPT.project_artifact(
            project,
            blocker.get("receipt"),
            "revision mechanical failure receipt",
        )
        if blocker.get("receipt_sha256") != sha256(receipt):
            raise RuntimeError("revision mechanical failure receipt is stale")
        action = state.get("next_action")
        if int(blocker.get("recovery_attempts") or 0) >= 1:
            if not isinstance(action, dict) or action.get("kind") != "stop-revision-mechanical-blocker":
                return terminalize_mechanical_blocker(
                    project,
                    state,
                    "revision mechanical recovery was interrupted",
                )
            return {
                "status": "failed",
                "phase": state["phase"],
                "revision": state["revision"],
                "action": action,
            }
        if not isinstance(action, dict) or action.get("kind") != "repair-revision-mechanical":
            raise RuntimeError("revision mechanical blocker has no typed repair action")
        return {
            "status": "blocked",
            "phase": state["phase"],
            "revision": state["revision"],
            "action": action,
        }
    if state.get("phase") == "aborted":
        action = state.get("next_action")
        if not isinstance(action, dict) or action.get("kind") != "revision-aborted":
            raise RuntimeError("aborted revision workflow has no terminal action")
        return {
            "status": "aborted",
            "phase": "aborted",
            "revision": state["revision"],
            "action": action,
        }
    if state.get("phase") == "completed":
        report = RECEIPT.validate(project)
        if report.get("status") != "passed":
            raise RuntimeError(
                "completed revision receipt is invalid: "
                + " | ".join(str(item) for item in report.get("failures", []))
            )
        action = state.get("next_action")
        if not isinstance(action, dict) or action.get("kind") != "deliver-revision":
            raise RuntimeError("completed revision workflow has no delivery action")
        return {
            "status": "completed",
            "phase": "completed",
            "revision": state["revision"],
            "action": action,
        }
    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        set_phase(project, state, "manifest")
        return save_action(
            project,
            state,
            manifest_action(
                project,
                state,
                [str(item) for item in manifest_report.get("failures", [])],
            ),
        )
    manifest = load_object(manifest_path, "revision manifest")
    CONTEXT.capture(project)
    revision = int(state["revision"])
    plan_path = project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json"
    if not plan_path.is_file():
        set_phase(project, state, "authoring")
        return save_action(project, state, authoring_action(project, state, manifest))
    preflight = APPLY.preflight(project, plan_path)
    if preflight.get("status") != "passed":
        set_phase(project, state, "authoring")
        action = authoring_action(project, state, manifest)
        action["kind"] = "repair-revision-authoring"
        action["failures"] = preflight.get("failures", [])
        return save_action(project, state, action)
    active_path = project / "analysis" / "revision_active_export.json"
    active = load_object(active_path, "active revision export") if active_path.is_file() else {}
    if active.get("apply_plan_sha256") != sha256(plan_path):
        set_phase(project, state, "export")
        action = base_action(
            project,
            state,
            kind="run-revision-apply",
            read_paths=[manifest_path, plan_path],
            output_paths=[
                project / str(load_object(plan_path, "revision apply plan")["output"]),
                active_path,
            ],
            argv=[
                sys.executable,
                str(ENGINE_ENTRY),
                "revision-apply",
                "apply",
                str(project),
                str(plan_path),
            ],
            deterministic=True,
        )
        return save_action(project, state, action)
    output = RECEIPT.project_artifact(project, active.get("output"), "active revision output")
    integrity_path = project / "analysis" / "revision_integrity_report.json"
    integrity = load_object(integrity_path, "revision integrity") if integrity_path.is_file() else {}
    output_evidence = integrity.get("output")
    if (
        integrity.get("status") != "passed"
        or not isinstance(output_evidence, dict)
        or output_evidence.get("sha256") != active.get("output_sha256")
    ):
        set_phase(project, state, "qa")
        action = base_action(
            project,
            state,
            kind="run-revision-integrity",
            read_paths=[manifest_path, active_path, output],
            output_paths=[integrity_path],
            argv=[
                sys.executable,
                str(ENGINE_ENTRY),
                "revision-integrity",
                str(project),
                str(output),
            ],
            deterministic=True,
        )
        return save_action(project, state, action)
    qa_path, qa_failures = validate_qa(project, state, manifest, active)
    if qa_failures:
        set_phase(project, state, "qa")
        plan = load_object(plan_path, "revision apply plan")
        preexisting_delivery_warnings = plan.get("delivery_warnings", [])
        if not isinstance(preexisting_delivery_warnings, list):
            raise RuntimeError("revision apply plan delivery_warnings must be an array")
        action = base_action(
            project,
            state,
            kind="review-affected-pages",
            read_paths=[
                manifest_path,
                active_path,
                integrity_path,
                project / "analysis" / "revision-context" / "context.json",
            ] + [
                APPLY.revision_preview_path(project, revision, page)
                for page in sorted(APPLY.editable_output_slides(manifest))
            ],
            input_paths=[qa_path],
            output_paths=[qa_path],
            pages=[f"P{page:02d}" for page in sorted(APPLY.editable_output_slides(manifest))],
            qa_schema=QA_SCHEMA,
            preexisting_delivery_warnings=preexisting_delivery_warnings,
            completion_command=[
                sys.executable,
                str(Path(__file__).resolve()),
                "complete-qa",
                str(project),
                "--completion-json",
                "<JSON matching completion_schema>",
            ],
            completion_schema={
                "hard_issues": "array of visible quality blockers; use [] when none",
                "soft_issues": "array of non-blocking visible issues; use [] when none",
                "advisories": "array of invisible or render-equivalent notes; use [] when none",
                "review_summary": "optional concise visual-review summary",
            },
            instruction=(
                "Review the canonical previews and submit only visual QA judgments to "
                "completion_command. The compiler owns revision, output hash, page roster, "
                "preview paths/hashes, status, and the final receipt chain. Page warnings "
                "already disclosed in preexisting_delivery_warnings are compiler-owned; "
                "do not repeat them as new Hard repair requests. Do not write "
                "revision_qa.json directly."
            ),
            failures=qa_failures,
            hard_rule="Hard issues must be repaired; Soft issues and advisories are recorded but do not block delivery.",
        )
        return save_action(project, state, action)
    receipt_path = RECEIPT.receipt_path(project)
    if not receipt_path.is_file():
        set_phase(project, state, "receipt")
        action = base_action(
            project,
            state,
            kind="finalize-revision",
            read_paths=[manifest_path, active_path, integrity_path, qa_path],
            output_paths=[receipt_path],
            argv=[
                sys.executable,
                str(ENGINE_ENTRY),
                "revision-workflow",
                "finalize",
                str(project),
            ],
            deterministic=True,
        )
        return save_action(project, state, action)
    receipt_report = RECEIPT.validate(project)
    if receipt_report.get("status") != "passed":
        set_phase(project, state, "receipt")
        return save_action(
            project,
            state,
            base_action(
                project,
                state,
                kind="repair-revision-receipt",
                read_paths=[receipt_path, manifest_path, active_path, integrity_path, qa_path],
                output_paths=[receipt_path],
                failures=receipt_report.get("failures", []),
            ),
        )
    raise RuntimeError(
        "revision receipt was issued before controller finalization; reopen and finalize through revision-workflow"
    )


def finalize(project: Path) -> dict[str, object]:
    project = project.resolve()
    state = load_state(project)
    if state.get("phase") == "completed":
        return advance(project)
    if state.get("phase") != "receipt":
        raise RuntimeError("revision workflow is not ready for finalization")
    receipt_path = RECEIPT.receipt_path(project)
    if receipt_path.exists():
        raise RuntimeError("revision receipt already exists before controller finalization")
    manifest = load_object(
        project / "analysis" / "revision_manifest.json",
        "revision manifest",
    )
    active_path = project / "analysis" / "revision_active_export.json"
    active = load_object(active_path, "active revision export")
    qa_path, qa_failures = validate_qa(project, state, manifest, active)
    if qa_failures:
        raise RuntimeError("revision QA is not ready: " + " | ".join(qa_failures))
    timing_path = TIMING.output_path(project, "reviseExisting")
    old_state = state_path(project).read_bytes()
    old_timing = timing_path.read_bytes()
    try:
        TIMING.ensure_completed(project, "reviseExisting", "receipt")
        TIMING.ensure_started(project, "reviseExisting", "closeout")
        TIMING.ensure_completed(project, "reviseExisting", "closeout")
        output = RECEIPT.project_artifact(
            project,
            active.get("output"),
            "active revision output",
        )
        delivery = base_action(
            project,
            state,
            kind="deliver-revision",
            read_paths=[receipt_path, active_path],
            output_paths=[],
            output=str(output),
            output_sha256=active["output_sha256"],
        )
        state["phase"] = "completed"
        state["completed_at_ns"] = time.time_ns()
        state["next_action"] = delivery
        state["updated_at_ns"] = time.time_ns()
        write_json(state_path(project), state)
        RECEIPT.issue(project, qa_artifacts=[qa_path])
    except Exception:
        state_path(project).write_bytes(old_state)
        timing_path.write_bytes(old_timing)
        raise
    return advance(project)


def reopen(
    project: Path,
    feedback: str,
    *,
    target_slides: list[int] | None = None,
) -> dict[str, object]:
    project = project.resolve()
    if not feedback.strip():
        raise RuntimeError("revision feedback is required")
    state = load_state(project)
    if state.get("phase") != "completed":
        raise RuntimeError("only a completed revision can be reopened")
    receipt_report = RECEIPT.validate(project)
    if receipt_report.get("status") != "passed":
        raise RuntimeError(
            "cannot reopen an invalid revision receipt: "
            + " | ".join(str(item) for item in receipt_report.get("failures", []))
        )
    active = load_object(
        project / "analysis" / "revision_active_export.json",
        "active revision export",
    )
    previous_output = RECEIPT.project_artifact(
        project,
        active.get("output"),
        "active revision output",
    )
    prior_revision = int(state["revision"])
    next_revision = prior_revision + 1
    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest = load_object(manifest_path, "revision manifest")
    targets = target_slides if target_slides is not None else manifest.get("target_slides")
    if not isinstance(targets, list) or not targets or any(
        not isinstance(page, int) or page < 1 for page in targets
    ):
        raise RuntimeError("reopened revision requires one or more target slides")
    base = (
        project
        / "ppt-pro-inputs"
        / "revision-bases"
        / f"revision-{next_revision:03d}.pptx"
    )
    if base.exists():
        raise RuntimeError(f"reopened revision base already exists: {base}")
    history = (
        project
        / "analysis"
        / "revision-workflow"
        / "history"
        / f"revision-{prior_revision:03d}"
    )
    if history.exists():
        raise RuntimeError(f"revision workflow history already exists: {history}")
    page_count = MANIFEST.pptx_slide_count(previous_output)
    if any(page > page_count for page in targets):
        raise RuntimeError("reopened target slide exceeds the active output page count")

    history.mkdir(parents=True)
    for path in (
        state_path(project),
        manifest_path,
        project / "analysis" / "revision-context" / "context.json",
        project / "analysis" / "revision_integrity_report.json",
        project / "analysis" / "revision_qa.json",
        TIMING.output_path(project, "reviseExisting"),
        project / "analysis" / "revision_delta.json",
        project / "analysis" / "revision-plans" / f"revision-{prior_revision:03d}.json",
    ):
        if path.is_file():
            shutil.copy2(path, history / path.name)
    RECEIPT.reopen(project)
    base.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(previous_output, base)
    updated_manifest = {
        **manifest,
        "source": base.relative_to(project).as_posix(),
        "source_sha256": sha256(base),
        "source_page_count": page_count,
        "target_slides": targets,
        "neighbor_slides": [],
        "dependent_slides": [],
        "immutable_slides": [
            page for page in range(1, page_count + 1) if page not in set(targets)
        ],
        "allowed_surfaces": [],
        "insertions": [],
        "visual_context_sources": [],
        "changes": [
            {
                "location": f"P{page:02d}",
                "page_purpose": "",
                "requested_change": "",
                "evidence": "",
                "acceptance": "",
            }
            for page in targets
        ],
    }
    updated_manifest.pop("native_fill_plan", None)
    write_json(manifest_path, updated_manifest)
    delta = {
        "schema": "catalyst.ppt-revision-delta.v1",
        "revision": next_revision,
        "created_at_ns": time.time_ns(),
        "feedback": feedback.strip(),
        "target_slides": targets,
        "previous_output": previous_output.relative_to(project).as_posix(),
        "previous_output_sha256": active.get("output_sha256"),
        "new_base": base.relative_to(project).as_posix(),
        "new_base_sha256": sha256(base),
        "reuse": {
            "prior_revision_history": history.relative_to(project).as_posix(),
            "restore_scope": "state-and-target-only",
            "visual_context": "capture-target-only-after-manifest-completion",
            "authoring": "persist-new-revision-only; prior artifacts remain archived",
        },
    }
    write_json(project / "analysis" / "revision_delta.json", delta)
    if manifest.get("route") == "template-fill":
        APPLY.native_plan_path(project).unlink(missing_ok=True)
        (project / "analysis" / APPLY.NATIVE_CHECK_NAME).unlink(missing_ok=True)
        APPLY.inspect_native_edit_surfaces(project, base)
    for path in (
        project / "analysis" / "revision-context" / "context.json",
        project / "analysis" / "revision_integrity_report.json",
        project / "analysis" / "revision_qa.json",
        TIMING.output_path(project, "reviseExisting"),
    ):
        path.unlink(missing_ok=True)
    state = {
        "schema": SCHEMA,
        "revision": next_revision,
        "phase": "manifest",
        "route": manifest.get("route"),
        "source": base.relative_to(project).as_posix(),
        "source_sha256": sha256(base),
        "target_slides": targets,
        "created_at_ns": time.time_ns(),
        "updated_at_ns": time.time_ns(),
    }
    write_json(state_path(project), state)
    TIMING.ensure_started(project, "reviseExisting", "manifest")
    return save_action(
        project,
        state,
        manifest_action(project, state, include_source_summary=False),
    )


def abort(project: Path, reason: str) -> dict[str, object]:
    project = project.resolve()
    if not reason.strip():
        raise RuntimeError("revision abort reason is required")
    state = load_state(project)
    if state.get("phase") == "completed":
        raise RuntimeError("completed revision cannot be aborted")
    if state.get("phase") == "aborted":
        return advance(project)
    timing = TIMING.load(project, "reviseExisting")
    stages = timing.get("stages")
    active = next(
        (
            item
            for item in reversed(stages if isinstance(stages, list) else [])
            if isinstance(item, dict) and item.get("status") == "inProgress"
        ),
        None,
    )
    if not isinstance(active, dict) or not isinstance(active.get("stage"), str):
        raise RuntimeError("revision timing has no active stage to abort")
    TIMING.record(
        project,
        "reviseExisting",
        str(active["stage"]),
        "abort",
        reason.strip(),
    )
    action = base_action(
        project,
        state,
        kind="revision-aborted",
        read_paths=[state_path(project), TIMING.output_path(project, "reviseExisting")],
        output_paths=[],
        reason=reason.strip(),
    )
    state["phase"] = "aborted"
    state["aborted_at_ns"] = time.time_ns()
    state["next_action"] = action
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    return advance(project)


def execute_deterministic_action(
    project: Path,
    state: dict[str, Any],
    kind: str,
) -> dict[str, object] | None:
    """Execute one controller-owned mechanical revision action."""
    revision = int(state["revision"])
    if kind == "build-revision-apply-plan":
        return APPLY.build_apply_plan(project, revision=revision)
    if kind == "run-revision-apply":
        return APPLY.apply(
            project,
            project / "analysis" / "revision-plans" / f"revision-{revision:03d}.json",
        )
    if kind == "run-revision-integrity":
        active = load_object(
            project / "analysis" / "revision_active_export.json",
            "active revision export",
        )
        output = RECEIPT.project_artifact(
            project,
            active.get("output"),
            "active revision output",
        )
        report = INTEGRITY.build_report(project, output)
        INTEGRITY.write_json(
            project / "analysis" / "revision_integrity_report.json",
            report,
        )
        return report
    if kind == "finalize-revision":
        return finalize(project)
    raise RuntimeError(f"unsupported deterministic revision action: {kind}")


def recover_mechanical(project: Path) -> dict[str, object]:
    """Retry the recorded action, issue recovery evidence, clear, and resume."""
    project = project.resolve()
    state = load_state(project)
    blocker = state.get("mechanical_blocker")
    if not isinstance(blocker, dict):
        raise RuntimeError("revision has no mechanical blocker to recover")
    failure_path = RECEIPT.project_artifact(
        project,
        blocker.get("receipt"),
        "revision mechanical failure receipt",
    )
    if blocker.get("receipt_sha256") != sha256(failure_path):
        raise RuntimeError("revision mechanical failure receipt is stale")
    if int(blocker.get("recovery_attempts") or 0) >= 1:
        return advance(project)
    failure = load_object(failure_path, "revision mechanical failure receipt")
    if (
        failure.get("schema") != MECHANICAL_FAILURE_SCHEMA
        or failure.get("revision") != state.get("revision")
        or not isinstance(failure.get("action_kind"), str)
    ):
        raise RuntimeError("revision mechanical failure receipt is invalid")
    action_kind = str(failure["action_kind"])
    recorded_action = {
        "kind": action_kind,
        "argv": failure.get("action_argv", []),
        "read_paths": failure.get("read_paths", []),
        "input_paths": failure.get("input_paths", []),
    }
    if mechanical_input_fingerprint(recorded_action) != failure.get("input_fingerprint"):
        blocker["recovery_attempts"] = 1
        state["mechanical_blocker"] = blocker
        write_json(state_path(project), state)
        return terminalize_mechanical_blocker(
            project,
            state,
            "revision mechanical recovery input fingerprint changed",
        )
    recovery_path = mechanical_recovery_path(project, int(state["revision"]))
    if recovery_path.exists():
        raise RuntimeError("revision mechanical recovery receipt already exists")
    blocker["status"] = "recovery-running"
    blocker["recovery_attempts"] = 1
    state["mechanical_blocker"] = blocker
    state["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), state)
    try:
        execute_deterministic_action(project, state, action_kind)
    except Exception as exc:
        current = load_state(project)
        return terminalize_mechanical_blocker(
            project,
            current,
            str(exc).strip() or exc.__class__.__name__,
        )
    recovery = {
        "schema": MECHANICAL_RECOVERY_SCHEMA,
        "revision": state["revision"],
        "action_kind": action_kind,
        "failure_receipt": failure_path.relative_to(project).as_posix(),
        "failure_receipt_sha256": sha256(failure_path),
        "failure_fingerprint": blocker.get("failure_fingerprint"),
        "status": "recovered",
        "attempts": 1,
        "recovered_at_ns": time.time_ns(),
    }
    write_json(recovery_path, recovery)
    current = load_state(project)
    current_blocker = current.get("mechanical_blocker")
    if (
        not isinstance(current_blocker, dict)
        or current_blocker.get("receipt_sha256") != sha256(failure_path)
    ):
        raise RuntimeError("revision mechanical blocker changed during recovery")
    current.pop("mechanical_blocker", None)
    current.pop("next_action", None)
    current["mechanical_recovery"] = {
        "receipt": str(recovery_path),
        "receipt_sha256": sha256(recovery_path),
    }
    current["updated_at_ns"] = time.time_ns()
    write_json(state_path(project), current)
    return drive(project)


def drive(project: Path) -> dict[str, object]:
    project = project.resolve()
    for _ in range(MAX_DRIVE_STEPS):
        result = advance(project)
        action = result["action"]
        kind = action["kind"]
        if not action.get("deterministic"):
            return result
        state = load_state(project)
        try:
            executed = execute_deterministic_action(project, state, kind)
            if kind == "run-revision-integrity":
                report = executed
                if report.get("status") != "passed":
                    failures = report.get("failures")
                    message = "revision integrity failed"
                    if isinstance(failures, list) and failures:
                        message += ": " + " | ".join(str(item) for item in failures)
                    persist_mechanical_blocker(
                        project,
                        state,
                        action,
                        RuntimeError(message),
                    )
                    return terminalize_mechanical_blocker(
                        project,
                        load_state(project),
                        message + "; rebuild from the trusted source manifest",
                    )
            elif kind == "finalize-revision":
                assert isinstance(executed, dict)
                return executed
        except Exception as exc:
            return persist_mechanical_blocker(project, state, action, exc)
    raise RuntimeError("revision workflow exceeded its deterministic drive bound")


def main() -> int:
    parser = argparse.ArgumentParser(description="Control one existing-deck revision.")
    subparsers = parser.add_subparsers(dest="action", required=True)
    bootstrap_parser = subparsers.add_parser("bootstrap")
    bootstrap_parser.add_argument("project", type=Path)
    bootstrap_parser.add_argument("source", type=Path)
    bootstrap_parser.add_argument("--target-slide", type=int, action="append", default=[])
    bootstrap_parser.add_argument("--route", choices=sorted(MANIFEST.ROUTES), required=True)
    bootstrap_parser.add_argument("--json", action="store_true")
    for name in ("status", "advance", "drive", "finalize", "recover-mechanical"):
        child = subparsers.add_parser(name)
        child.add_argument("project", type=Path)
        child.add_argument("--json", action="store_true")
    reopen_parser = subparsers.add_parser("reopen")
    reopen_parser.add_argument("project", type=Path)
    reopen_parser.add_argument("--feedback", required=True)
    reopen_parser.add_argument("--target-slide", type=int, action="append")
    reopen_parser.add_argument("--json", action="store_true")
    abort_parser = subparsers.add_parser("abort")
    abort_parser.add_argument("project", type=Path)
    abort_parser.add_argument("--reason", required=True)
    abort_parser.add_argument("--json", action="store_true")
    completion_parser = subparsers.add_parser("complete-manifest")
    completion_parser.add_argument("project", type=Path)
    completion_parser.add_argument("--completion-json", required=True)
    completion_parser.add_argument("--json", action="store_true")
    qa_parser = subparsers.add_parser("complete-qa")
    qa_parser.add_argument("project", type=Path)
    qa_parser.add_argument("--completion-json", required=True)
    qa_parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        if args.action == "bootstrap":
            result = bootstrap(
                args.project,
                args.source,
                target_slides=args.target_slide,
                route=args.route,
            )
        elif args.action == "status":
            state = load_state(args.project.resolve())
            result = {
                "status": (
                    "completed"
                    if state.get("phase") == "completed"
                    else "aborted"
                    if state.get("phase") == "aborted"
                    else "ready"
                ),
                "phase": state.get("phase"),
                "revision": state.get("revision"),
                "action": state.get("next_action"),
            }
        elif args.action == "advance":
            result = advance(args.project)
        elif args.action == "finalize":
            result = finalize(args.project)
        elif args.action == "recover-mechanical":
            result = recover_mechanical(args.project)
        elif args.action == "reopen":
            result = reopen(
                args.project,
                args.feedback,
                target_slides=args.target_slide,
            )
        elif args.action == "abort":
            result = abort(args.project, args.reason)
        elif args.action == "complete-manifest":
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise RuntimeError("manifest completion JSON must be an object")
            result = complete_manifest(args.project, **completion)
        elif args.action == "complete-qa":
            completion = json.loads(args.completion_json)
            if not isinstance(completion, dict):
                raise RuntimeError("QA completion JSON must be an object")
            result = complete_qa(args.project, **completion)
        else:
            result = drive(args.project)
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError) as exc:
        result = {"status": "failed", "failures": [str(exc)]}
    print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else result)
    return 0 if result["status"] in {"ready", "completed", "aborted"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
