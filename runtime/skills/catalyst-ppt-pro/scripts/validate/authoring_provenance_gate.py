#!/usr/bin/env python3
"""Validate one-page-at-a-time authoring provenance for Catalyst PPT projects.

Boundary: deterministic standalone Skill validation. It verifies page leases,
receipts, file chronology, and forbidden project-local page writers; it does
not author slide content or call Catalyst product services.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from typing import Any


SCHEMA = "catalyst.authoring-provenance-report.v1"
LEASE_SCHEMA = "catalyst.page-authoring-lease.v2"
RECEIPT_SCHEMA = "catalyst.page-authoring-receipt.v2"
LEGACY_LEASE_SCHEMA = "catalyst.page-authoring-lease.v1"
LEGACY_RECEIPT_SCHEMA = "catalyst.page-authoring-receipt.v1"
FREEZE_SCHEMA = "catalyst.page-authoring-freeze.v1"
AUTHOR_MODES = {
    "main-agent-direct",
    "main-agent-candidate-integration",
    "main-agent-repair",
}
CREATE_ROUTES = {"direct-create", "full-create"}
SOURCE_SUFFIXES = {".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".zsh"}
IGNORED_PARTS = {
    "assets", "backup", "exports", "rendered", "runtime", "source_flat_svg",
    "svg_final", "svg_output", "template_source", "templates", "vendor",
    "node_modules", "__pycache__",
}
COMPILED_SCAN_IGNORED_PARTS = IGNORED_PARTS - {"__pycache__"}
WRITE_MARKERS = re.compile(
    r"(?:write_text|write_bytes|writeFile(?:Sync)?|appendFile(?:Sync)?|"
    r"open\s*\([^\n]{0,180}['\"]w|\.write\s*\()"
)
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.validate import evidence_contracts as EVIDENCE


def sha256(path: Path) -> str:
    return EVIDENCE.sha256_file(path)


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    if not path.is_file():
        failures.append(f"missing {label}: {path}")
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object")
        return None
    return value


def load_object_with_hash(
    path: Path,
    label: str,
) -> tuple[dict[str, Any] | None, str | None, str | None]:
    """Read, parse and fingerprint one small authoring record exactly once."""
    if not path.is_file():
        return None, None, f"missing {label}: {path}"
    try:
        payload = path.read_bytes()
        value = json.loads(payload)
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        return None, None, f"invalid {label}: {exc}"
    if not isinstance(value, dict):
        return None, None, f"{label} root must be an object"
    return value, hashlib.sha256(payload).hexdigest(), None


def project_file(project: Path, value: object) -> Path | None:
    return EVIDENCE.project_file(project, value)


def candidate_roster_failures(
    *,
    page: str,
    candidate_required: bool,
    author_mode: object,
    lease: dict[str, Any],
    freeze: dict[str, Any],
    receipt: dict[str, Any],
) -> list[str]:
    failures: list[str] = []
    if author_mode == "main-agent-repair":
        roster = lease.get("candidate_sources_at_begin")
        if isinstance(roster, list) and roster:
            failures.append(f"{page} repair authoring declares page candidates")
        if any(
            value is not None
            for value in (
                freeze.get("candidate_source"),
                freeze.get("candidate_source_sha256"),
                receipt.get("candidate_source"),
                receipt.get("candidate_source_sha256"),
            )
        ):
            failures.append(f"{page} repair authoring declares candidate evidence")
    elif author_mode == "main-agent-candidate-integration":
        if candidate_required:
            candidate_record = {
                "path": freeze.get("candidate_source"),
                "sha256": freeze.get("candidate_source_sha256"),
            }
            roster = lease.get("candidate_sources_at_begin")
            bound_before_begin = (
                isinstance(roster, list)
                and any(
                    isinstance(item, dict)
                    and item.get("path") == candidate_record["path"]
                    and item.get("sha256") == candidate_record["sha256"]
                    for item in roster
                )
            )
            if not bound_before_begin:
                failures.append(
                    f"{page} candidate was not recorded before the authoring lease began"
                )
    elif candidate_required:
        failures.append(f"{page} create page lacks a bound page candidate")
        roster = lease.get("candidate_sources_at_begin")
        if isinstance(roster, list) and roster:
            failures.append(f"{page} direct authoring ignored an available page candidate")
    return failures


def page_candidate_required(
    workflow_route: str | None,
    page_index: int,
    page_count: int,
) -> bool:
    """Mirror the create route's domain candidate rule without host assumptions."""
    return page_index > 1 and (
        workflow_route == "full-create"
        or (workflow_route == "direct-create" and page_count > 2)
    )


def repair_evidence_failures(
    *,
    project: Path,
    page: str,
    author_mode: object,
    lease: dict[str, Any],
    freeze: dict[str, Any],
    receipt: dict[str, Any],
) -> list[str]:
    """Validate one immutable archived SVG source for repair authoring."""
    failures: list[str] = []
    fields = ("repair_source", "repair_source_sha256", "repair_reason")
    values = {
        field: (lease.get(field), freeze.get(field), receipt.get(field))
        for field in fields
    }
    any_repair_value = any(
        value is not None
        for field_values in values.values()
        for value in field_values
    )
    if author_mode != "main-agent-repair":
        if any_repair_value:
            failures.append(f"{page} non-repair authoring declares repair evidence")
        return failures

    for field, field_values in values.items():
        if field_values[0] != field_values[1] or field_values[1] != field_values[2]:
            failures.append(
                f"{page} lease, freeze, and receipt do not bind one {field}"
            )
    source_value = receipt.get("repair_source")
    source_hash = receipt.get("repair_source_sha256")
    reason = receipt.get("repair_reason")
    source = project_file(project, source_value)
    expected_root = (
        project / "analysis" / "page-authoring" / "history" / page
    ).resolve()
    if source is None or not source.is_file():
        failures.append(f"{page} repair source is missing")
    else:
        try:
            relative = source.resolve().relative_to(expected_root)
        except ValueError:
            failures.append(f"{page} repair source is outside its page history")
        else:
            if len(relative.parts) != 2 or relative.name != "original.svg":
                failures.append(f"{page} repair source path is invalid")
        if not isinstance(source_hash, str) or source_hash != sha256(source):
            failures.append(f"{page} repair source hash is stale")
    if not isinstance(reason, str) or not reason.strip():
        failures.append(f"{page} repair reason is missing")
    return failures


def structured_pptx_project(project: Path) -> bool:
    """Return whether the execution lock declares native structured output."""
    path = project / "spec_lock.md"
    if not path.is_file():
        return False
    in_structure = False
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if line.startswith("## "):
            in_structure = line[3:].strip().casefold() == "pptx_structure"
            continue
        if in_structure and line.casefold() == "- mode: structured":
            return True
    return False


def financial_text_report_failures(
    report: dict[str, Any],
    svg: Path,
) -> list[str]:
    failures: list[str] = []
    if report.get("schema") != "catalyst.finance-text-integrity.v1":
        failures.append("schema is invalid")
    if report.get("status") != "passed":
        failures.append("status is not passed")
    source = report.get("source")
    try:
        source_path = Path(source).resolve() if isinstance(source, str) else None
    except OSError:
        source_path = None
    if source_path != svg.resolve():
        failures.append("source does not match the authored SVG")
    fingerprint = report.get("source_fingerprint")
    files = fingerprint.get("files") if isinstance(fingerprint, dict) else None
    if not isinstance(fingerprint, dict) or fingerprint.get("file_count") != 1:
        failures.append("source fingerprint file count is not one")
    if not isinstance(files, list) or len(files) != 1 or not isinstance(files[0], dict):
        failures.append("source fingerprint file roster is invalid")
    elif files[0].get("file") != svg.name or files[0].get("sha256") != sha256(svg):
        failures.append(f"source fingerprint is stale for {svg.name}")
    report_failures = report.get("failures")
    if not isinstance(report_failures, list) or report_failures:
        failures.append("report contains failures or has an invalid failures list")
    return failures


def forbidden_page_writers(project: Path) -> list[str]:
    """Return project-local executables that can write authored SVG output."""
    findings: list[str] = []
    for root, directory_names, file_names in os.walk(project):
        directory_names[:] = [
            name for name in directory_names if name not in IGNORED_PARTS
        ]
        root_path = Path(root)
        for name in file_names:
            path = root_path / name
            if path.suffix.lower() not in SOURCE_SUFFIXES:
                continue
            relative = path.relative_to(project)
            try:
                text = path.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            normalized = text.replace("\\", "/")
            if "svg_output" in normalized and WRITE_MARKERS.search(text):
                findings.append(str(relative))
    return sorted(findings)


def orphaned_compiled_page_writers(project: Path) -> list[str]:
    """Find deleted project writers that survive only as executable bytecode."""
    findings: list[str] = []
    write_markers = (b"write", b"copy2", b"move", b"replace")
    for root, directory_names, file_names in os.walk(project):
        directory_names[:] = [
            name for name in directory_names
            if name not in COMPILED_SCAN_IGNORED_PARTS
        ]
        root_path = Path(root)
        for name in file_names:
            path = root_path / name
            if path.suffix.lower() != ".pyc":
                continue
            source_stem = path.stem.split(".cpython-", 1)[0]
            source = (
                path.parent.parent / f"{source_stem}.py"
                if path.parent.name == "__pycache__"
                else path.with_name(f"{source_stem}.py")
            )
            if source.is_file():
                continue
            try:
                payload = path.read_bytes()
            except OSError:
                continue
            if b"svg_output" in payload and any(
                marker in payload for marker in write_markers
            ):
                findings.append(str(path.relative_to(project)))
    return sorted(findings)


def validate_project(project: Path) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    journal_path = project / "analysis" / "execution_journal.json"
    if journal_path.is_file():
        journal = load_object(journal_path, failures, "execution journal")
        if journal is not None and journal.get("active_repair") is not None:
            failures.append("page suffix repair is still active")
    svg_dir = project / "svg_output"
    svg_files = sorted(svg_dir.glob("P*.svg")) if svg_dir.is_dir() else []
    expected_names = [f"P{index:02d}.svg" for index in range(1, len(svg_files) + 1)]
    if [path.name for path in svg_files] != expected_names:
        failures.append("authored SVG pages must be a contiguous P01..Pn sequence")

    writers = forbidden_page_writers(project)
    for writer in writers:
        failures.append(
            f"forbidden project-local executable can write svg_output: {writer}"
        )
    compiled_writers = orphaned_compiled_page_writers(project)
    for writer in compiled_writers:
        failures.append(
            "orphaned project-local bytecode can write svg_output: " + writer
        )

    records: list[dict[str, Any]] = []
    structured_project = structured_pptx_project(project)
    receipts_dir = project / "analysis" / "page-authoring"
    first_gate = receipts_dir / "P01.precomplete-quality.json"
    legacy_first_gate = project / "exports" / "svg_quality_first_page_report.json"
    historical_first_gate = (
        project
        / "analysis"
        / "quality-history"
        / "svg_quality_first_page_authoring_report.json"
    )
    accepted_legacy_first_gate_hashes: set[str] = set()
    historical_first_gate_hash: str | None = None
    current_first_gate_hash: str | None = None
    current_first_gate_report = None
    if svg_files and first_gate.is_file():
        current_first_gate_report, current_failures = (
            EVIDENCE.validate_quality_report_path(
                first_gate,
                expected_stage="final",
                expected_files=svg_files[:1],
                require_zero_warnings=False,
            )
        )
        failures.extend(
            f"current first-page quality report: {item}"
            for item in current_failures
        )
        if not current_failures:
            current_first_gate_hash = sha256(first_gate)
    if svg_files and legacy_first_gate.is_file():
        _, legacy_failures = EVIDENCE.validate_quality_report_path(
            legacy_first_gate,
            expected_stage="first-page",
            expected_files=svg_files[:1],
            require_zero_warnings=False,
        )
        if not legacy_failures:
            accepted_legacy_first_gate_hashes.add(sha256(legacy_first_gate))
    if svg_files and historical_first_gate.is_file():
        historical_report, history_failures = EVIDENCE.validate_quality_report_path(
            historical_first_gate,
            expected_stage="first-page",
            expected_files=svg_files[:1],
            require_zero_warnings=False,
        )
        if not history_failures:
            historical_first_gate_hash = sha256(historical_first_gate)
            accepted_legacy_first_gate_hashes.add(historical_first_gate_hash)
        else:
            failures.extend(
                f"historical first-page authoring report: {item}"
                for item in history_failures
            )
    previous_receipt: Path | None = None
    history_used = False
    first_content_number: int | None = None
    density_gate_hash: str | None = None
    workflow_route: str | None = None
    presentation_spec_path = project / "presentation_spec.json"
    if presentation_spec_path.is_file():
        presentation_spec = load_object(
            presentation_spec_path,
            failures,
            "presentation spec",
        )
        if presentation_spec is not None:
            route = presentation_spec.get("workflow_route")
            workflow_route = route if isinstance(route, str) else None
    deck_plan_path = project / "deck_plan.json"
    if deck_plan_path.is_file():
        plan = load_object(deck_plan_path, failures, "deck plan")
        slides = plan.get("slides") if isinstance(plan, dict) else None
        if isinstance(slides, list):
            for slide in slides:
                if not isinstance(slide, dict):
                    continue
                number = slide.get("slide_number")
                role = str(slide.get("role") or "")
                if isinstance(number, int) and number > 0 and role not in STRUCTURAL_ROLES:
                    first_content_number = number
                    break
    density_gate = project / "analysis" / "content_density_first_content_report.json"
    if density_gate.is_file():
        density_gate_hash = sha256(density_gate)
    authoring_paths: list[tuple[Path, str]] = []
    for index in range(1, len(svg_files) + 1):
        page = f"P{index:02d}"
        authoring_paths.extend((
            (receipts_dir / f"{page}.lease.json", f"{page} authoring lease"),
            (receipts_dir / f"{page}.receipt.json", f"{page} authoring receipt"),
        ))
    with ThreadPoolExecutor(max_workers=min(8, max(1, len(authoring_paths)))) as pool:
        loaded_values = list(pool.map(
            lambda item: load_object_with_hash(item[0], item[1]),
            authoring_paths,
        ))
    authoring_records = {
        path: loaded for (path, _), loaded in zip(authoring_paths, loaded_values)
    }
    for _, _, error in loaded_values:
        if error:
            failures.append(error)

    for index, svg in enumerate(svg_files, start=1):
        page = f"P{index:02d}"
        candidate_required = page_candidate_required(
            workflow_route,
            index,
            len(svg_files),
        )
        lease_path = receipts_dir / f"{page}.lease.json"
        receipt_path = receipts_dir / f"{page}.receipt.json"
        lease, lease_sha, _ = authoring_records[lease_path]
        receipt, _, _ = authoring_records[receipt_path]
        if lease is None or receipt is None:
            continue
        lease_schema = lease.get("schema")
        receipt_schema = receipt.get("schema")
        if lease_schema not in {LEASE_SCHEMA, LEGACY_LEASE_SCHEMA} or lease.get("page") != page:
            failures.append(f"{page} authoring lease schema or page is invalid")
        if lease.get("status") != "completed":
            failures.append(f"{page} authoring lease is not completed")
        if receipt_schema not in {RECEIPT_SCHEMA, LEGACY_RECEIPT_SCHEMA} or receipt.get("page") != page:
            failures.append(f"{page} authoring receipt schema or page is invalid")
        if (lease_schema == LEASE_SCHEMA) != (receipt_schema == RECEIPT_SCHEMA):
            failures.append(f"{page} authoring lease and receipt schema generations differ")
        author_mode = receipt.get("author_mode")
        if author_mode not in AUTHOR_MODES:
            failures.append(f"{page} author_mode is invalid")
        if candidate_required and receipt_schema != RECEIPT_SCHEMA:
            failures.append(
                f"{page} create candidate evidence requires a current authoring receipt"
            )
        if receipt.get("generator_command") not in (None, ""):
            failures.append(f"{page} authoring receipt declares a generator command")
        if receipt.get("batch_id") not in (None, ""):
            failures.append(f"{page} authoring receipt declares a batch id")
        if receipt.get("lease_sha256") != lease_sha:
            failures.append(f"{page} authoring receipt has a stale lease hash")
        if receipt.get("svg_sha256") != sha256(svg):
            failures.append(f"{page} authoring receipt has a stale SVG hash")
        if project_file(project, receipt.get("svg_path")) != svg:
            failures.append(f"{page} authoring receipt points to the wrong SVG")
        if receipt_schema == RECEIPT_SCHEMA:
            freeze_path = project_file(project, receipt.get("freeze_path"))
            if freeze_path is None or not freeze_path.is_file():
                failures.append(f"{page} receipt is missing frozen authoring evidence")
            else:
                freeze = load_object(freeze_path, failures, f"{page} freeze evidence")
                if freeze is not None and (
                    freeze.get("schema") != FREEZE_SCHEMA
                    or freeze.get("page") != page
                    or freeze.get("svg_sha256") != sha256(svg)
                ):
                    failures.append(f"{page} freeze evidence is invalid or stale")
                if receipt.get("freeze_sha256") != sha256(freeze_path):
                    failures.append(f"{page} receipt has a stale freeze evidence hash")
                if freeze is not None:
                    candidate_path = project_file(project, freeze.get("candidate_source"))
                    candidate_hash = freeze.get("candidate_source_sha256")
                    if author_mode == "main-agent-candidate-integration":
                        expected_root = (
                            project / "analysis" / "page-candidates" / page
                        ).resolve()
                        if candidate_path is None or not candidate_path.is_file():
                            failures.append(f"{page} candidate source is missing")
                        else:
                            try:
                                relative = candidate_path.resolve().relative_to(expected_root)
                            except ValueError:
                                failures.append(f"{page} candidate source is outside its page directory")
                            else:
                                if len(relative.parts) != 2 or relative.parts[1] != f"{page}.svg":
                                    failures.append(f"{page} candidate source path is invalid")
                            if candidate_hash != sha256(candidate_path):
                                failures.append(f"{page} candidate source hash is stale")
                        if (
                            receipt.get("candidate_source") != freeze.get("candidate_source")
                            or receipt.get("candidate_source_sha256") != candidate_hash
                        ):
                            failures.append(f"{page} receipt does not bind its candidate source")
                    elif any(
                        value is not None
                        for value in (
                            freeze.get("candidate_source"),
                            freeze.get("candidate_source_sha256"),
                            receipt.get("candidate_source"),
                            receipt.get("candidate_source_sha256"),
                        )
                    ):
                        failures.append(f"{page} direct authoring declares candidate evidence")
                    failures.extend(
                        candidate_roster_failures(
                            page=page,
                            candidate_required=candidate_required,
                            author_mode=author_mode,
                            lease=lease,
                            freeze=freeze,
                            receipt=receipt,
                        )
                    )
                    failures.extend(
                        repair_evidence_failures(
                            project=project,
                            page=page,
                            author_mode=author_mode,
                            lease=lease,
                            freeze=freeze,
                            receipt=receipt,
                        )
                    )
            for label in ("render", "review"):
                evidence_path = project_file(project, receipt.get(f"{label}_artifact"))
                if evidence_path is None or not evidence_path.is_file():
                    failures.append(f"{page} receipt is missing {label} evidence")
                elif receipt.get(f"{label}_artifact_sha256") != sha256(evidence_path):
                    failures.append(f"{page} receipt has stale {label} evidence")
        if structured_project or receipt_schema == RECEIPT_SCHEMA:
            expected_quality = receipts_dir / f"{page}.precomplete-quality.json"
            quality_path = project_file(
                project,
                receipt.get("precomplete_quality_report"),
            )
            if quality_path != expected_quality:
                failures.append(
                    f"{page} receipt points to the wrong pre-complete quality report"
                )
            elif not quality_path.is_file():
                failures.append(
                    f"{page} receipt is missing its pre-complete quality report"
                )
            else:
                quality_report, quality_failures = (
                    EVIDENCE.validate_quality_report_path(
                        quality_path,
                        expected_stage="final",
                        expected_files=[svg],
                        require_zero_warnings=False,
                    )
                )
                failures.extend(
                    f"{page} pre-complete quality report: {item}"
                    for item in quality_failures
                )
                if receipt.get("precomplete_quality_report_sha256") != sha256(quality_path):
                    failures.append(
                        f"{page} receipt has a stale pre-complete quality report hash"
                    )
        financial_path_value = receipt.get("precomplete_financial_text_report")
        financial_hash_value = receipt.get("precomplete_financial_text_report_sha256")
        if financial_path_value is not None or financial_hash_value is not None:
            expected_financial = (
                receipts_dir / f"{page}.precomplete-financial-text.json"
            )
            financial_path = project_file(project, financial_path_value)
            if financial_path != expected_financial:
                failures.append(
                    f"{page} receipt points to the wrong pre-complete financial text report"
                )
            elif not financial_path.is_file():
                failures.append(
                    f"{page} receipt is missing its pre-complete financial text report"
                )
            else:
                financial_report = load_object(
                    financial_path,
                    failures,
                    f"{page} pre-complete financial text report",
                )
                if financial_report is not None:
                    failures.extend(
                        f"{page} pre-complete financial text report: {item}"
                        for item in financial_text_report_failures(
                            financial_report,
                            svg,
                        )
                    )
                if financial_hash_value != sha256(financial_path):
                    failures.append(
                        f"{page} receipt has a stale pre-complete financial text report hash"
                    )
        expected_prior = [f"P{number:02d}.svg" for number in range(1, index)]
        if lease.get("existing_svg_pages") != expected_prior:
            failures.append(f"{page} lease proves later pages were pre-created")
        if receipt.get("existing_svg_pages_at_begin") != expected_prior:
            failures.append(f"{page} receipt does not prove a clean one-page authoring start")
        created_ns = lease.get("created_at_ns")
        lease_completed_ns = lease.get("completed_at_ns")
        frozen_ns = receipt.get("frozen_at_ns")
        completed_ns = receipt.get("completed_at_ns")
        chronology = [created_ns]
        if receipt_schema == RECEIPT_SCHEMA:
            chronology.append(frozen_ns)
        chronology.extend([lease_completed_ns, completed_ns])
        if any(not isinstance(value, int) for value in chronology):
            failures.append(f"{page} authoring chronology is missing")
        elif chronology != sorted(chronology):
            failures.append(f"{page} authoring chronology is inconsistent")
        if index > 1:
            previous_sha = (
                authoring_records[previous_receipt][1]
                if previous_receipt in authoring_records
                else None
            )
            if previous_receipt is None or receipt.get("previous_receipt_sha256") != previous_sha:
                failures.append(f"{page} does not chain to the previous completed page")
            receipt_gate_hash = receipt.get("first_page_gate_sha256")
            if receipt_schema == RECEIPT_SCHEMA:
                if current_first_gate_hash is None:
                    failures.append(
                        f"{page} is missing the current P01 pre-complete quality gate"
                    )
                elif receipt_gate_hash != current_first_gate_hash:
                    failures.append(
                        f"{page} was authored without the current first-page gate"
                    )
            elif receipt_gate_hash not in accepted_legacy_first_gate_hashes:
                failures.append(f"{page} was authored without a compatible first-page gate")
            elif receipt_gate_hash == historical_first_gate_hash:
                history_used = True
        if first_content_number is not None and index > first_content_number:
            if density_gate_hash is None:
                failures.append(
                    f"{page} was authored without a first-content density gate"
                )
            elif lease.get("first_content_density_gate_sha256") != density_gate_hash:
                failures.append(
                    f"{page} was authored without the current first-content density gate"
                )
        records.append({
            "page": page,
            "lease": str(lease_path),
            "receipt": str(receipt_path),
            "svg_sha256": sha256(svg),
            "author_mode": author_mode,
        })
        previous_receipt = receipt_path

    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "page_count": len(svg_files),
        "first_page_gate_history_used": history_used,
        "first_page_authoring_gate": (
            str(historical_first_gate)
            if history_used
            else str(first_gate if current_first_gate_hash is not None else legacy_first_gate)
        ),
        "forbidden_page_writers": writers,
        "orphaned_compiled_page_writers": compiled_writers,
        "pages": records,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate serial page authoring provenance.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project)
    output = (args.output or project / "analysis" / "authoring_provenance_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst authoring provenance gate: {report['status']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
