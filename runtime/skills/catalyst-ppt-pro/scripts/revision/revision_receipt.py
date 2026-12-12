#!/usr/bin/env python3
"""Issue and validate the final receipt for an existing-deck revision.

Boundary: deterministic standalone Skill revision control. It binds a passed
manifest, integrity report, final PPTX, and optional QA artifacts; it does not
edit slides, judge presentation content, or write Catalyst product state.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import sys
import time
from typing import Any


SCHEMA = "catalyst.ppt-revision-receipt.v1"
REPORT_SCHEMA = "catalyst.ppt-revision-receipt-report.v1"
INTEGRITY_SCHEMA = "catalyst.ppt-revision-integrity-report.v1"
ACTIVE_EXPORT_SCHEMA = "catalyst.ppt-revision-active-export.v1"
SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.validate import evidence_contracts as EVIDENCE
from scripts.validate import revision_manifest_gate as MANIFEST
from scripts.revision import revision_integrity as INTEGRITY


def receipt_path(project: Path) -> Path:
    return project / "analysis" / "revision_receipt.json"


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


def project_artifact(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{label} path is missing")
    raw = Path(value)
    resolved = raw.resolve() if raw.is_absolute() else (project / raw).resolve()
    try:
        resolved.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"{label} escapes the task project") from exc
    if not resolved.is_file():
        raise RuntimeError(f"{label} is missing: {resolved}")
    return resolved


def history_revisions(project: Path) -> list[int]:
    root = project / "analysis" / "revision-receipt" / "history"
    revisions: list[int] = []
    if not root.is_dir():
        return revisions
    for candidate in root.glob("revision-*"):
        try:
            revisions.append(int(candidate.name.removeprefix("revision-")))
        except ValueError:
            continue
    return revisions


def integrity_evidence(
    project: Path,
    manifest: dict[str, Any],
    report_path: Path,
) -> tuple[dict[str, Any], Path, list[str]]:
    failures: list[str] = []
    try:
        report = load_object(report_path, "revision integrity report")
    except RuntimeError as exc:
        return {}, report_path, [str(exc)]
    if report.get("schema") != INTEGRITY_SCHEMA:
        failures.append("revision integrity report schema is invalid")
    if report.get("status") != "passed":
        failures.append("revision integrity report did not pass")
    source = report.get("source")
    if not isinstance(source, dict):
        failures.append("revision integrity report source evidence is missing")
    else:
        if source.get("expected_sha256") != manifest.get("source_sha256"):
            failures.append("revision integrity report is stale for source_sha256")
        if source.get("source_page_count") != manifest.get("source_page_count"):
            failures.append("revision integrity report is stale for source_page_count")
    output = report.get("output")
    if not isinstance(output, dict):
        failures.append("revision integrity report output evidence is missing")
        return report, report_path, failures
    try:
        output_path = project_artifact(project, output.get("path"), "revision output")
    except RuntimeError as exc:
        failures.append(str(exc))
        return report, report_path, failures
    output_hash = EVIDENCE.sha256_file(output_path)
    if output.get("sha256") != output_hash:
        failures.append("revision integrity report is stale for final PPTX")
    try:
        actual_page_count = MANIFEST.pptx_slide_count(output_path)
    except ValueError as exc:
        failures.append(str(exc))
        actual_page_count = 0
    if output.get("page_count") != actual_page_count:
        failures.append("revision integrity report output page_count is stale")
    stored_font_results = report.get("affected_font_results")
    if not isinstance(stored_font_results, list):
        failures.append("revision integrity report affected font evidence is missing")
    else:
        try:
            source_path = project_artifact(
                project,
                manifest.get("source"),
                "revision source",
            )
            current_font_results = INTEGRITY.affected_font_results(
                source_path,
                output_path,
                manifest,
            )
            if current_font_results != stored_font_results:
                failures.append("revision integrity report final font evidence is stale")
            for result in current_font_results:
                if result.get("status") == "failed":
                    detail = " | ".join(
                        str(item) for item in result.get("failures", [])
                    )
                    failures.append(
                        f"final PPTX font contract failed on output slide "
                        f"{result.get('output_slide')}: {detail}"
                    )
        except (RuntimeError, ValueError) as exc:
            failures.append(f"final PPTX font verification failed: {exc}")
    insertions = manifest.get("insertions")
    expected_page_count = manifest.get("source_page_count")
    if isinstance(expected_page_count, int) and isinstance(insertions, list):
        expected_page_count += len(insertions)
        if actual_page_count != expected_page_count:
            failures.append(
                "final PPTX page count does not match source_page_count plus insertions"
            )
    if manifest.get("semantic_intent_version") == 1:
        scope = report.get("revision_scope")
        if not isinstance(scope, dict):
            failures.append("revision integrity report scope evidence is missing")
        else:
            for field in ("target_slides", "immutable_slides", "insertions"):
                if scope.get(field) != manifest.get(field):
                    failures.append(
                        f"revision integrity report scope is stale for {field}"
                    )
            source_count = manifest.get("source_page_count")
            if isinstance(source_count, int) and isinstance(insertions, list):
                expected_mapping = {
                    str(source_slide): source_slide + sum(
                        1
                        for insertion in insertions
                        if isinstance(insertion, dict)
                        and isinstance(insertion.get("after_source_slide"), int)
                        and int(insertion["after_source_slide"]) < source_slide
                    )
                    for source_slide in range(1, source_count + 1)
                }
                if scope.get("immutable_source_to_output") != expected_mapping:
                    failures.append(
                        "revision integrity report source-to-output mapping is stale"
                    )
    return report, output_path, failures


def active_export_evidence(
    project: Path,
    output_path: Path,
    manifest: dict[str, Any] | None = None,
) -> tuple[Path, dict[str, Any], Path, list[str]]:
    failures: list[str] = []
    active_path = project / "analysis" / "revision_active_export.json"
    try:
        active = load_object(active_path, "active revision export")
    except RuntimeError as exc:
        return active_path, {}, active_path, [str(exc)]
    if active.get("schema") != ACTIVE_EXPORT_SCHEMA:
        failures.append("active revision export schema is invalid")
    expected_output = output_path.relative_to(project).as_posix()
    if active.get("output") != expected_output:
        failures.append("active revision export points to the wrong output")
    output_hash = EVIDENCE.sha256_file(output_path)
    if active.get("output_sha256") != output_hash:
        failures.append("active revision export output hash is stale")
    if manifest is None:
        manifest = load_object(
            project / "analysis" / "revision_manifest.json",
            "revision manifest",
        )
    source_count = manifest.get("source_page_count")
    insertions = manifest.get("insertions")
    targets = manifest.get("target_slides")
    if (
        isinstance(source_count, int)
        and isinstance(insertions, list)
        and isinstance(targets, list)
    ):
        output_count = source_count + len(insertions)
        mapping = INTEGRITY.source_to_output_mapping(
            manifest,
            source_count,
            output_count,
        )
        expected_pages = {
            mapping[source_page]
            for source_page in targets
            if isinstance(source_page, int) and source_page in mapping
        } | {
            int(insertion["output_slide"])
            for insertion in insertions
            if isinstance(insertion, dict)
            and isinstance(insertion.get("output_slide"), int)
        }
    else:
        expected_pages = set()
    previews = active.get("final_previews")
    if not isinstance(previews, list):
        failures.append("active revision export final preview evidence is missing")
    else:
        observed_pages: set[int] = set()
        for index, preview in enumerate(previews):
            if not isinstance(preview, dict) or not isinstance(
                preview.get("output_slide"), int
            ):
                failures.append(f"final_previews[{index}] is invalid")
                continue
            observed_pages.add(int(preview["output_slide"]))
            try:
                preview_path = project_artifact(
                    project,
                    preview.get("path"),
                    f"final_previews[{index}]",
                )
                if preview.get("sha256") != EVIDENCE.sha256_file(preview_path):
                    failures.append(f"final_previews[{index}] hash is stale")
            except RuntimeError as exc:
                failures.append(str(exc))
        if observed_pages != expected_pages:
            failures.append("active revision export final previews do not cover affected pages")
    try:
        apply_plan = project_artifact(
            project,
            active.get("apply_plan"),
            "active revision apply plan",
        )
        if active.get("apply_plan_sha256") != EVIDENCE.sha256_file(apply_plan):
            failures.append("active revision apply plan hash is stale")
        plan = load_object(apply_plan, "active revision apply plan")
        native_plan_value = plan.get("native_fill_plan")
        if native_plan_value is not None:
            native_plan = project_artifact(
                project,
                native_plan_value,
                "active native fill plan",
            )
            if plan.get("native_fill_plan_sha256") != EVIDENCE.sha256_file(native_plan):
                failures.append("active native fill plan hash is stale")
            native_validation = project_artifact(
                project,
                active.get("native_validation"),
                "active native fill validation",
            )
            if active.get("native_validation_sha256") != EVIDENCE.sha256_file(
                native_validation
            ):
                failures.append("active native fill validation hash is stale")
    except RuntimeError as exc:
        apply_plan = active_path
        failures.append(str(exc))
    return active_path, active, apply_plan, failures


def issue(
    project: Path,
    *,
    integrity_report: Path | None = None,
    qa_artifacts: list[Path] | None = None,
) -> dict[str, object]:
    project = project.resolve()
    current_receipt = receipt_path(project)
    if current_receipt.exists():
        raise RuntimeError("revision receipt already exists; use reopen before reissuing")

    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest = load_object(manifest_path, "revision manifest")
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        raise RuntimeError(
            "revision manifest did not pass: "
            + " | ".join(str(item) for item in manifest_report.get("failures", []))
        )
    manifest_report_path = project / "analysis" / "revision_manifest_report.json"
    write_json(manifest_report_path, manifest_report)

    integrity_path = (
        integrity_report.resolve()
        if integrity_report is not None and integrity_report.is_absolute()
        else project / (integrity_report or Path("analysis/revision_integrity_report.json"))
    ).resolve()
    try:
        integrity_path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError("revision integrity report escapes the task project") from exc
    integrity, output_path, failures = integrity_evidence(project, manifest, integrity_path)
    active_path, active, apply_plan, active_failures = active_export_evidence(
        project,
        output_path,
        manifest,
    )
    failures.extend(active_failures)
    if failures:
        raise RuntimeError("cannot issue revision receipt: " + " | ".join(failures))

    bound_qa: list[dict[str, object]] = []
    for raw in qa_artifacts or []:
        artifact = project_artifact(project, str(raw), "QA artifact")
        bound_qa.append({
            "path": artifact.relative_to(project).as_posix(),
            "sha256": EVIDENCE.sha256_file(artifact),
        })
    revision = max(history_revisions(project), default=0) + 1
    timing_path = project / "analysis" / "revision_timing.json"
    binding_root = project / "analysis" / "revision-receipt" / "bindings"

    def snapshot_optional(source: Path, name: str) -> Path | None:
        if not source.is_file():
            return None
        destination = binding_root / f"revision-{revision:03d}-{name}.json"
        if destination.exists():
            raise RuntimeError(f"revision receipt binding already exists: {destination}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)
        return destination

    workflow_path = snapshot_optional(
        project / "analysis" / "revision_workflow_state.json",
        "workflow-state",
    )
    delta_path = snapshot_optional(
        project / "analysis" / "revision_delta.json",
        "delta",
    )
    output = integrity["output"]
    receipt = {
        "schema": SCHEMA,
        "revision": revision,
        "issued_at_ns": time.time_ns(),
        "manifest": manifest_path.relative_to(project).as_posix(),
        "manifest_sha256": EVIDENCE.sha256_file(manifest_path),
        "manifest_report": manifest_report_path.relative_to(project).as_posix(),
        "manifest_report_sha256": EVIDENCE.sha256_file(manifest_report_path),
        "integrity_report": integrity_path.relative_to(project).as_posix(),
        "integrity_report_sha256": EVIDENCE.sha256_file(integrity_path),
        "output": output_path.relative_to(project).as_posix(),
        "output_sha256": output.get("sha256"),
        "output_page_count": output.get("page_count"),
        "active_export": active_path.relative_to(project).as_posix(),
        "active_export_sha256": EVIDENCE.sha256_file(active_path),
        "active_export_output_sha256": active.get("output_sha256"),
        "apply_plan": apply_plan.relative_to(project).as_posix(),
        "apply_plan_sha256": EVIDENCE.sha256_file(apply_plan),
        "revision_scope": integrity.get("revision_scope"),
        "affected_font_results": integrity.get("affected_font_results"),
        "final_render_evidence": active.get("final_previews"),
        "workflow_state": (
            workflow_path.relative_to(project).as_posix() if workflow_path is not None else None
        ),
        "workflow_state_sha256": (
            EVIDENCE.sha256_file(workflow_path) if workflow_path is not None else None
        ),
        "revision_delta": (
            delta_path.relative_to(project).as_posix() if delta_path is not None else None
        ),
        "revision_delta_sha256": (
            EVIDENCE.sha256_file(delta_path) if delta_path is not None else None
        ),
        "timing_report": (
            timing_path.relative_to(project).as_posix() if timing_path.is_file() else None
        ),
        "timing_report_sha256": (
            EVIDENCE.sha256_file(timing_path) if timing_path.is_file() else None
        ),
        "qa_artifacts": bound_qa,
    }
    write_json(current_receipt, receipt)
    return {
        "status": "issued",
        "revision": revision,
        "receipt": str(current_receipt),
        "output": str(output_path),
    }


def validate(project: Path) -> dict[str, object]:
    project = project.resolve()
    failures: list[str] = []
    current_receipt = receipt_path(project)
    try:
        receipt = load_object(current_receipt, "revision receipt")
    except RuntimeError as exc:
        receipt = {}
        failures.append(str(exc))
    if receipt.get("schema") != SCHEMA:
        failures.append("revision receipt schema is invalid")

    manifest_path = project / "analysis" / "revision_manifest.json"
    try:
        manifest = load_object(manifest_path, "revision manifest")
    except RuntimeError as exc:
        manifest = {}
        failures.append(str(exc))
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        failures.extend(
            f"revision manifest: {item}"
            for item in manifest_report.get("failures", [])
        )
    stored_report_path = project / "analysis" / "revision_manifest_report.json"
    try:
        stored_report = load_object(stored_report_path, "revision manifest report")
        if stored_report != manifest_report:
            failures.append("revision manifest report is stale")
    except RuntimeError as exc:
        failures.append(str(exc))

    try:
        integrity_path = project_artifact(
            project,
            receipt.get("integrity_report"),
            "revision integrity report",
        )
        _, output_path, integrity_failures = integrity_evidence(
            project,
            manifest,
            integrity_path,
        )
        failures.extend(integrity_failures)
    except RuntimeError as exc:
        integrity_path = project / "analysis" / "revision_integrity_report.json"
        output_path: Path | None = None
        failures.append(str(exc))

    bindings = (
        ("manifest", "manifest_sha256", manifest_path),
        ("manifest_report", "manifest_report_sha256", stored_report_path),
        ("integrity_report", "integrity_report_sha256", integrity_path),
    )
    for path_field, hash_field, expected in bindings:
        if receipt.get(path_field) != expected.relative_to(project).as_posix():
            failures.append(f"revision receipt points to the wrong {path_field}")
        elif not expected.is_file() or receipt.get(hash_field) != EVIDENCE.sha256_file(expected):
            failures.append(f"revision receipt has a stale {hash_field}")
    if output_path is not None:
        if receipt.get("output") != output_path.relative_to(project).as_posix():
            failures.append("revision receipt points to the wrong output")
        elif receipt.get("output_sha256") != EVIDENCE.sha256_file(output_path):
            failures.append("revision receipt has a stale output_sha256")
        try:
            output_page_count = MANIFEST.pptx_slide_count(output_path)
        except ValueError:
            output_page_count = 0
        if receipt.get("output_page_count") != output_page_count:
            failures.append("revision receipt has a stale output_page_count")
    else:
        output_page_count = 0

    if output_path is not None:
        active_path, active, apply_plan, active_failures = active_export_evidence(
            project,
            output_path,
            manifest,
        )
        failures.extend(active_failures)
        if receipt.get("active_export") != active_path.relative_to(project).as_posix():
            failures.append("revision receipt points to the wrong active_export")
        elif receipt.get("active_export_sha256") != EVIDENCE.sha256_file(active_path):
            failures.append("revision receipt has a stale active_export_sha256")
        if receipt.get("active_export_output_sha256") != active.get("output_sha256"):
            failures.append("revision receipt active output binding is stale")
        if receipt.get("apply_plan") != apply_plan.relative_to(project).as_posix():
            failures.append("revision receipt points to the wrong apply_plan")
        elif receipt.get("apply_plan_sha256") != EVIDENCE.sha256_file(apply_plan):
            failures.append("revision receipt has a stale apply_plan_sha256")
        if receipt.get("final_render_evidence") != active.get("final_previews"):
            failures.append("revision receipt has stale final render evidence")
        if manifest.get("semantic_intent_version") == 1:
            integrity_payload = load_object(integrity_path, "revision integrity report")
            if receipt.get("revision_scope") != integrity_payload.get("revision_scope"):
                failures.append("revision receipt has a stale revision_scope")
        integrity_payload = load_object(integrity_path, "revision integrity report")
        if receipt.get("affected_font_results") != integrity_payload.get(
            "affected_font_results"
        ):
            failures.append("revision receipt has stale affected font evidence")

    for path_field, hash_field in (
        ("workflow_state", "workflow_state_sha256"),
        ("revision_delta", "revision_delta_sha256"),
    ):
        stored = receipt.get(path_field)
        if stored is not None:
            try:
                expected = project_artifact(project, stored, path_field)
            except RuntimeError as exc:
                failures.append(str(exc))
                continue
            if receipt.get(hash_field) != EVIDENCE.sha256_file(expected):
                failures.append(f"revision receipt has a stale {hash_field}")
        elif receipt.get(hash_field) is not None:
            failures.append(f"revision receipt has an unexpected {hash_field}")

    timing_value = receipt.get("timing_report")
    if timing_value is not None:
        try:
            timing = project_artifact(project, timing_value, "revision timing report")
            if receipt.get("timing_report_sha256") != EVIDENCE.sha256_file(timing):
                failures.append("revision receipt has a stale timing_report_sha256")
        except RuntimeError as exc:
            failures.append(str(exc))
    qa = receipt.get("qa_artifacts")
    if not isinstance(qa, list):
        failures.append("revision receipt qa_artifacts must be an array")
    else:
        for index, item in enumerate(qa):
            if not isinstance(item, dict):
                failures.append(f"qa_artifacts[{index}] must be an object")
                continue
            try:
                artifact = project_artifact(
                    project,
                    item.get("path"),
                    f"qa_artifacts[{index}]",
                )
                if item.get("sha256") != EVIDENCE.sha256_file(artifact):
                    failures.append(f"qa_artifacts[{index}] hash is stale")
            except RuntimeError as exc:
                failures.append(str(exc))
    return {
        "schema": REPORT_SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "receipt": str(current_receipt),
        "revision": receipt.get("revision"),
        "output_page_count": output_page_count,
        "failures": failures,
    }


def reopen(project: Path) -> dict[str, object]:
    project = project.resolve()
    current_receipt = receipt_path(project)
    receipt = load_object(current_receipt, "revision receipt")
    if receipt.get("schema") != SCHEMA:
        raise RuntimeError("revision receipt schema is invalid")
    revision = receipt.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError("revision receipt revision is invalid")
    history = (
        project
        / "analysis"
        / "revision-receipt"
        / "history"
        / f"revision-{revision:03d}"
    )
    if history.exists():
        raise RuntimeError(f"revision receipt history already exists: {history}")
    history.mkdir(parents=True)
    archived = history / "receipt.json"
    shutil.copy2(current_receipt, archived)
    current_receipt.unlink()
    return {
        "status": "reopened",
        "revision": revision + 1,
        "history": str(archived),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Control the final PPT revision receipt.")
    parser.add_argument("action", choices=("issue", "validate", "reopen"))
    parser.add_argument("project", type=Path)
    parser.add_argument("--integrity-report", type=Path)
    parser.add_argument("--qa-artifact", action="append", type=Path, default=[])
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        actions = {
            "issue": lambda: issue(
                args.project,
                integrity_report=args.integrity_report,
                qa_artifacts=args.qa_artifact,
            ),
            "validate": lambda: validate(args.project),
            "reopen": lambda: reopen(args.project),
        }
        result = actions[args.action]()
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError) as exc:
        result = {"status": "failed", "error": str(exc)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT revision receipt: {result['status']}")
        if result.get("error"):
            print(f"ERROR: {result['error']}")
        for failure in result.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if result["status"] in {"issued", "passed", "reopened"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
