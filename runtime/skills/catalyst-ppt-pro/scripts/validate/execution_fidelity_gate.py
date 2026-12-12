#!/usr/bin/env python3
"""Validate serial page execution and visible render acceptance.

Boundary: deterministic standalone Skill validation. It verifies hashes,
event ordering, and explicit visual-review results; it does not render,
review, author, or modify Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
from typing import Any


SCHEMA = "catalyst.execution-fidelity-report.v1"
JOURNAL_SCHEMA = "catalyst.serial-execution-journal.v2"
LEGACY_JOURNAL_SCHEMA = "catalyst.serial-execution-journal.v1"
VISUAL_SCHEMA = "catalyst.visible-acceptance.v1"
ORDER = ("context", "scaffold", "author", "render", "review", "complete")
LIVE_MODE = "live"
RECOVERY_MODE = "reconstructed-authorized"


def load_authoring_gate():
    path = Path(__file__).with_name("authoring_provenance_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_authoring_provenance_for_execution", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load authoring provenance gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


AUTHORING_GATE = load_authoring_gate()


def load_content_density_gate():
    path = Path(__file__).with_name("content_density_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_content_density_for_execution", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load content density gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CONTENT_DENSITY_GATE = load_content_density_gate()


def load_revision_manifest_gate():
    path = Path(__file__).with_name("revision_manifest_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_revision_manifest_for_execution", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load revision manifest gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


REVISION_MANIFEST_GATE = load_revision_manifest_gate()


def load_revision_receipt():
    path = Path(__file__).resolve().parents[1] / "revision" / "revision_receipt.py"
    spec = importlib.util.spec_from_file_location(
        "catalyst_revision_receipt_for_execution", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load revision receipt control: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


REVISION_RECEIPT = load_revision_receipt()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    if not path.is_file():
        failures.append(f"missing {label}: {path}")
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object")
        return None
    return value


def project_file(project: Path, value: object) -> Path | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = Path(value)
    if raw.is_absolute():
        return None
    resolved = (project / raw).resolve()
    try:
        resolved.relative_to(project)
    except ValueError:
        return None
    return resolved


def validate_recording_mode(
    project: Path,
    journal: dict[str, Any],
    failures: list[str],
) -> None:
    mode = journal.get("recording_mode")
    if mode == LIVE_MODE:
        return
    if mode != RECOVERY_MODE:
        failures.append("execution journal must declare recording_mode=live")
        return
    authorization = journal.get("recovery_authorization")
    if not isinstance(authorization, dict):
        failures.append("reconstructed execution journal has no recovery authorization")
        return
    path = project_file(project, authorization.get("artifact"))
    if path is None or not path.is_file():
        failures.append("recovery authorization artifact is missing or unsafe")
        return
    if authorization.get("sha256") != sha256(path):
        failures.append("recovery authorization artifact hash is stale")
        return
    payload = load_object(path, failures, "recovery authorization")
    if payload is None:
        return
    required = {
        "authorized": True,
        "authorization_type": "user-explicit",
        "scope": "execution-evidence-reconstruction",
        "disclosure": "post-hoc-reconstruction",
    }
    for key, expected in required.items():
        if payload.get(key) != expected:
            failures.append(f"recovery authorization has invalid {key}")


def validate_project(
    project: Path,
    authoring_evidence: dict[str, Any] | None = None,
) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    revision_manifest_path = project / "analysis" / "revision_manifest.json"
    revision_route = revision_manifest_path.is_file()
    if revision_route:
        readiness_path = project / "analysis" / "revision_manifest_report.json"
        recomputed_revision = REVISION_MANIFEST_GATE.validate(project)
        if recomputed_revision.get("status") != "passed":
            failures.extend(
                f"revision manifest: {item}"
                for item in recomputed_revision.get("failures", [])
            )
        readiness = load_object(readiness_path, failures, "revision manifest report")
        if readiness is not None and readiness != recomputed_revision:
            failures.append("revision manifest report is stale")
        receipt_report = REVISION_RECEIPT.validate(project)
        if receipt_report.get("status") != "passed":
            failures.extend(
                f"revision receipt: {item}"
                for item in receipt_report.get("failures", [])
            )
        current_receipt = project / "analysis" / "revision_receipt.json"
        return {
            "schema": SCHEMA,
            "status": "passed" if not failures else "failed",
            "project": str(project),
            "page_count": receipt_report.get("output_page_count", 0),
            "source_fingerprints": {
                "execution_journal": None,
                "visible_acceptance": None,
                "preflight_contract": (
                    sha256(readiness_path) if readiness_path.is_file() else None
                ),
                "scale_readiness": None,
                "revision_manifest": sha256(revision_manifest_path),
                "revision_receipt": (
                    sha256(current_receipt) if current_receipt.is_file() else None
                ),
                "first_content_density": None,
            },
            "authoring_provenance": {
                "status": "not-applicable",
                "reason": "existing-deck revision is bound by the deck-level revision receipt",
            },
            "first_content_density": None,
            "revision_receipt": receipt_report,
            "failures": failures,
        }

    journal_path = project / "analysis" / "execution_journal.json"
    visual_path = project / "analysis" / "visible_acceptance_report.json"
    readiness_path = project / "analysis" / (
        "revision_manifest_report.json" if revision_route else "scale_readiness_report.json"
    )
    density_path = project / "analysis" / "content_density_first_content_report.json"
    journal = load_object(journal_path, failures, "execution journal")
    visual = load_object(visual_path, failures, "visible acceptance report")
    readiness_label = "scale readiness report"
    readiness = load_object(readiness_path, failures, readiness_label)
    if readiness is not None and readiness.get("status") != "passed":
        failures.append("scale readiness did not pass before execution")
    density_report = None
    spec_path = project / "presentation_spec.json"
    try:
        presentation_spec = json.loads(spec_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        presentation_spec = {}
    if presentation_spec.get("information_density") == "finance-dense":
        density_report = load_object(
            density_path,
            failures,
            "first-content density report",
        )
        recomputed_density = CONTENT_DENSITY_GATE.validate_project(project)
        warning_passed = bool(
            density_report is not None
            and density_report.get("status") == "warning-passed"
        )
        if warning_passed:
            for key in (
                "schema",
                "page",
                "svg_sha256",
                "metrics",
                "thresholds",
                "failures",
            ):
                if density_report.get(key) != recomputed_density.get(key):
                    failures.append(f"first-content density report is stale for {key}")
            if (
                density_report.get("original_status") != "failed"
                or recomputed_density.get("status") != "failed"
            ):
                failures.append(
                    "first-content density warning must bind a current failed result"
                )
            cap_path = project_file(project, density_report.get("repair_cap_report"))
            cap = (
                load_object(cap_path, failures, "first-content density repair-cap report")
                if cap_path is not None
                else None
            )
            if cap_path is None:
                failures.append("first-content density repair-cap path is missing or unsafe")
            expected_page = density_report.get("page")
            expected_svg_sha = density_report.get("svg_sha256")
            if cap is not None and (
                cap.get("schema") != "catalyst.page-authoring-repair-cap.v1"
                or cap.get("page") != expected_page
                or cap.get("status") != "delivered-with-warning"
                or cap.get("gate_family") != "first-content-density"
                or not isinstance(cap.get("revision"), int)
                or cap.get("revision") < 2
                or cap.get("svg_sha256") != expected_svg_sha
            ):
                failures.append("first-content density repair-cap report is stale or invalid")
        else:
            if recomputed_density.get("status") != "passed":
                failures.extend(
                    f"first-content density: {item}"
                    for item in recomputed_density.get("failures", [])
                )
            if density_report is not None:
                for key in (
                    "schema",
                    "status",
                    "page",
                    "svg_sha256",
                    "metrics",
                    "thresholds",
                ):
                    if density_report.get(key) != recomputed_density.get(key):
                        failures.append(f"first-content density report is stale for {key}")
    authoring = (
        authoring_evidence
        if isinstance(authoring_evidence, dict)
        else AUTHORING_GATE.validate_project(project)
    )
    if authoring.get("status") != "passed":
        failures.extend(
            f"authoring provenance: {item}"
            for item in authoring.get("failures", [])
        )

    events = journal.get("events") if journal else None
    journal_schema = journal.get("schema") if journal is not None else None
    if journal is not None and journal_schema not in {JOURNAL_SCHEMA, LEGACY_JOURNAL_SCHEMA}:
        failures.append("execution journal schema is invalid")
    if journal is not None:
        validate_recording_mode(project, journal, failures)
    if not isinstance(events, list) or not events:
        failures.append("execution journal events must be a non-empty array")
        events = []
    page_events: dict[str, list[dict[str, Any]]] = {}
    for index, event in enumerate(events):
        if not isinstance(event, dict):
            failures.append(f"execution event {index} must be an object")
            continue
        page = event.get("page")
        stage = event.get("stage")
        if not isinstance(page, str) or not page.startswith("P") or stage not in ORDER:
            failures.append(f"execution event {index} has invalid page or stage")
            continue
        page_events.setdefault(page, []).append(event)

    expected_pages = [f"P{index:02d}" for index in range(1, len(list((project / "svg_output").glob("*.svg"))) + 1)]
    if sorted(page_events) != expected_pages:
        failures.append("execution journal page set does not match authored pages")
    flattened_expected: list[tuple[str, str]] = []
    for page in expected_pages:
        flattened_expected.extend((page, stage) for stage in ORDER)
    flattened_actual = [(str(event.get("page")), str(event.get("stage"))) for event in events if isinstance(event, dict)]
    if flattened_actual != flattened_expected:
        failures.append("pages were not executed strictly as Pn context→scaffold→author→render→review→complete")

    for page, page_items in page_events.items():
        for event in page_items:
            path = project_file(project, event.get("artifact"))
            if path is None or not path.is_file():
                failures.append(f"{page} {event.get('stage')} artifact is missing or unsafe")
            elif event.get("sha256") != sha256(path):
                failures.append(f"{page} {event.get('stage')} artifact hash is stale")
            if event.get("stage") == "author":
                if journal_schema == LEGACY_JOURNAL_SCHEMA:
                    expected = (
                        project / "analysis" / "page-authoring" / f"{page}.receipt.json"
                    ).resolve()
                    if path != expected:
                        failures.append(
                            f"{page} author event must bind the controlled page receipt"
                        )
                elif path is None or not path.name.startswith(f"{page}.freeze.r"):
                    failures.append(
                        f"{page} author event must bind the frozen page candidate"
                    )
            if event.get("stage") == "complete" and journal_schema == JOURNAL_SCHEMA:
                expected = (
                    project / "analysis" / "page-authoring" / f"{page}.receipt.json"
                ).resolve()
                if path != expected:
                    failures.append(
                        f"{page} complete event must bind the final page receipt"
                    )

    if visual is not None:
        if visual.get("schema") != VISUAL_SCHEMA:
            failures.append("visible acceptance schema is invalid")
        if visual.get("status") != "passed":
            failures.append("visible acceptance did not pass")
        if visual.get("font_substitutions") not in ([], None):
            failures.append("visible acceptance contains font substitutions")
        if visual.get("unresolved_warnings") not in ([], None):
            failures.append("visible acceptance contains unresolved warnings")
        pages = visual.get("pages")
        if not isinstance(pages, list) or len(pages) != len(expected_pages):
            failures.append("visible acceptance page count does not match authored pages")
            pages = []
        structured = bool(
            readiness
            and isinstance(readiness.get("template"), dict)
            and readiness["template"].get("required")
        )
        for index, page in enumerate(pages, start=1):
            if not isinstance(page, dict) or page.get("page") != f"P{index:02d}":
                failures.append(f"visible acceptance page {index} identity mismatch")
                continue
            for check in (
                "density_status",
                "font_status",
                "craft_status",
                "language_naturalness_status",
            ):
                if page.get(check) != "passed":
                    failures.append(f"P{index:02d} visible {check} did not pass")
            if structured and page.get("template_fidelity_status") != "passed":
                failures.append(f"P{index:02d} template fidelity did not pass")
            render = project_file(project, page.get("render_path"))
            if render is None or not render.is_file():
                failures.append(f"P{index:02d} visible render is missing or unsafe")
            elif page.get("render_sha256") != sha256(render):
                failures.append(f"P{index:02d} visible render hash is stale")

    fingerprints = {
        "execution_journal": sha256(journal_path) if journal_path.is_file() else None,
        "visible_acceptance": sha256(visual_path) if visual_path.is_file() else None,
        "preflight_contract": sha256(readiness_path) if readiness_path.is_file() else None,
        "scale_readiness": (
            sha256(readiness_path)
            if not revision_route and readiness_path.is_file()
            else None
        ),
        "revision_manifest": None,
        "revision_receipt": None,
        "first_content_density": sha256(density_path) if density_path.is_file() else None,
    }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "page_count": len(expected_pages),
        "source_fingerprints": fingerprints,
        "authoring_provenance": authoring,
        "first_content_density": density_report,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate serial execution and visible acceptance.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "execution_fidelity_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst execution fidelity gate: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
