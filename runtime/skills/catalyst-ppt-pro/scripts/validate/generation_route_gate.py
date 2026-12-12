#!/usr/bin/env python3
"""Prove that a deck used the complete Catalyst SVG generation main chain.

Boundary: deterministic standalone Skill validation. It inspects project
artifacts, freshness, hashes, and OOXML package integrity; it does not author
slides, make financial judgments, or modify Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import zipfile


USAGE_SCHEMA_SUFFIX = ".page-context-usage.v1"
ALLOWED_EXPORT_STATUS = {"passed"}
SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.validate import evidence_contracts as EVIDENCE


TEMPLATE_ROOT = (
    SKILL_ROOT / "assets" / "templates"
    if (SKILL_ROOT / "assets" / "templates").is_dir()
    else SKILL_ROOT / "templates"
)
FINANCE_DEFAULTS_PATH = TEMPLATE_ROOT / "finance-defaults.json"
SCAFFOLD_EVIDENCE_SCHEMA = "catalyst.finance-layout-geometry-scaffold-evidence.v1"
SCAFFOLD_CONTRACT_SCHEMA = "catalyst.finance-layout-geometry-authoring.v1"
TEXT_INTEGRITY_SCHEMA = "catalyst.finance-text-integrity.v1"
LAYOUT_DIVERSITY_SCHEMA = "catalyst.actual-layout-diversity-report.v1"
LAYOUT_CONTRACT_VERSION = 2
EXPORT_RECEIPT_SCHEMA = "catalyst.pptx-export-receipt.v1"
FINALIZATION_MANIFEST_SCHEMA = "catalyst.svg-finalization-manifest.v1"
POSTFLIGHT_REPORT_SCHEMAS = EVIDENCE.accepted_schemas("pptx-postflight-report.v1")


def workflow_route(spec: dict[str, object] | None) -> str | None:
    route = spec.get("workflow_route") if isinstance(spec, dict) else None
    return str(route) if route in {"direct-create", "full-create"} else None


def speaker_notes_requested(spec: dict[str, object] | None) -> bool:
    return bool(isinstance(spec, dict) and spec.get("speaker_notes") == "requested")


def validate_finalization_manifest(
    project: Path,
    source_files: list[Path],
    final_files: list[Path],
    failures: list[str],
) -> dict[str, object] | None:
    path = project / "analysis" / "svg_final_manifest.json"
    manifest = read_json(path, failures) if path.is_file() else None
    if manifest is None:
        if not path.is_file():
            failures.append(f"missing SVG finalization manifest: {path}")
        return None
    if (
        manifest.get("schema") != FINALIZATION_MANIFEST_SCHEMA
        or manifest.get("status") != "passed"
        or manifest.get("algorithm") != "sha256"
    ):
        failures.append("SVG finalization manifest schema or status is invalid")

    def records(files: list[Path]) -> list[dict[str, str]]:
        return [
            {"file": item.name, "sha256": sha256(item)}
            for item in sorted(files, key=lambda candidate: candidate.name)
        ]

    if manifest.get("source_files") != records(source_files):
        failures.append("SVG finalization manifest is stale for svg_output")
    if manifest.get("final_files") != records(final_files):
        failures.append("SVG finalization manifest is stale for svg_final")
    options = manifest.get("options")
    if not isinstance(options, dict) or set(options) != {
        "align_images",
        "embed_icons",
        "flatten_text",
    }:
        failures.append("SVG finalization manifest options are incomplete")
    return manifest


def _load_financial_model_gate():
    path = Path(__file__).with_name("financial_model_gate.py")
    spec = importlib.util.spec_from_file_location(
        "catalyst_financial_model_gate_for_generation_route",
        path,
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load financial model gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


FINANCIAL_MODEL_GATE = _load_financial_model_gate()


def _load_peer_gate(filename: str, module_name: str):
    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(module_name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load validation gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SCALE_READINESS_GATE = _load_peer_gate(
    "scale_readiness_gate.py", "catalyst_scale_readiness_for_generation_route"
)
STORYBOARD_GATE = SCALE_READINESS_GATE.STORYBOARD_GATE
EXECUTION_FIDELITY_GATE = _load_peer_gate(
    "execution_fidelity_gate.py", "catalyst_execution_fidelity_for_generation_route"
)
AUTHORING_PROVENANCE_GATE = EXECUTION_FIDELITY_GATE.AUTHORING_GATE
BENCHMARK_PARITY_GATE = _load_peer_gate(
    "benchmark_parity_gate.py", "catalyst_benchmark_parity_for_generation_route"
)
REPRESENTATIVE_REVIEW_GATE = _load_peer_gate(
    "representative_review_gate.py", "catalyst_representative_review_for_generation_route"
)
CONTEXT_PACKAGE_GATE = SCALE_READINESS_GATE.CONTEXT_GATE
TEMPLATE_INHERITANCE_GATE = SCALE_READINESS_GATE.TEMPLATE_INHERITANCE_GATE
TEMPLATE_ADAPTATION_GATE = _load_peer_gate(
    "template_adaptation_gate.py",
    "catalyst_template_adaptation_for_generation_route",
)
GOLDEN_PARITY_GATE = _load_peer_gate(
    "golden_parity_gate.py", "catalyst_golden_parity_for_generation_route"
)
VISUAL_DIVERSITY_GATE = _load_peer_gate(
    "visual_diversity_review_gate.py",
    "catalyst_visual_diversity_for_generation_route",
)
EXPORT_SURFACE_GATE = _load_peer_gate(
    "export_surface_gate.py",
    "catalyst_export_surface_for_generation_route",
)
VISUAL_TYPOGRAPHY_GATE = _load_peer_gate(
    "visual_typography_gate.py",
    "catalyst_visual_typography_for_generation_route",
)


def sha256(path: Path) -> str:
    return EVIDENCE.sha256_file(path)


def canonical_sha256(payload: object) -> str:
    encoded = json.dumps(
        payload,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def read_json(path: Path, failures: list[str]) -> dict[str, object] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid JSON {path}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"JSON root must be an object: {path}")
        return None
    return value


def representative_review_required(project: Path) -> bool:
    """Validate an optional representative review only when explicitly authored."""
    return (project / "analysis" / "representative_review.json").is_file()


def validate_visual_typography_evidence(
    project: Path,
    pptx: Path,
    report_path: Path,
    failures: list[str],
) -> dict[str, object] | None:
    """Recompute PPTX font routing and reject missing or stale evidence."""
    recomputed = VISUAL_TYPOGRAPHY_GATE.validate_project(project, pptx)
    if recomputed.get("status") != "passed":
        failures.extend(
            "visual typography gate: "
            + str(item.get("id", "failure"))
            + (f" ({item.get('text')})" if item.get("text") else "")
            for item in recomputed.get("failures", [])
        )
    if not report_path.is_file():
        failures.append(f"missing visual typography report: {report_path}")
        return None
    report = read_json(report_path, failures)
    if report != recomputed:
        failures.append("visual typography report is stale")
    return report


def authorized_reconstruction(project: Path) -> bool:
    """Return true only for an execution journal with validated recovery consent."""
    project = project.resolve()
    journal_path = project / "analysis" / "execution_journal.json"
    try:
        journal = json.loads(journal_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(journal, dict) or journal.get("recording_mode") != "reconstructed-authorized":
        return False
    recovery_failures: list[str] = []
    EXECUTION_FIDELITY_GATE.validate_recording_mode(
        project,
        journal,
        recovery_failures,
    )
    return not recovery_failures


def validate_usage(
    project: Path,
    usage_path: Path,
    expected_page: str,
    failures: list[str],
) -> dict[str, object] | None:
    record = read_json(usage_path, failures)
    if record is None:
        return None
    if not str(record.get("schema", "")).endswith(USAGE_SCHEMA_SUFFIX):
        failures.append(f"unexpected page-context schema: {usage_path}")
    if record.get("page") != expected_page:
        failures.append(f"page-context page mismatch: {usage_path}")
    if record.get("output_mode") != "bundle":
        failures.append(f"page-context was not recorded in bundle mode: {usage_path}")
    inputs = record.get("inputs")
    if not isinstance(inputs, list) or not inputs:
        failures.append(f"page-context has no input provenance: {usage_path}")
        return record
    for item in inputs:
        if not isinstance(item, dict):
            failures.append(f"invalid page-context input record: {usage_path}")
            continue
        relative = Path(str(item.get("path", "")))
        source = (project / relative).resolve()
        try:
            source.relative_to(project)
        except ValueError:
            failures.append(f"page-context input escapes project: {usage_path}")
            continue
        expected_exists = item.get("exists", True)
        if expected_exists is False:
            if source.exists():
                failures.append(f"stale absent page-context input: {source}")
        elif not source.is_file() or sha256(source) != item.get("sha256"):
            failures.append(f"stale page-context input: {source}")
    return record


def validate_scaffold_evidence(
    project: Path,
    evidence_path: Path,
    expected_page: str,
    failures: list[str],
) -> dict[str, object] | None:
    """Verify one finance scaffold against its exact current inputs."""
    record = read_json(evidence_path, failures)
    if record is None:
        return None
    if record.get("schema") != SCAFFOLD_EVIDENCE_SCHEMA:
        failures.append(f"unexpected page-scaffold evidence schema: {evidence_path}")
    if record.get("page") != expected_page:
        failures.append(f"page-scaffold page mismatch: {evidence_path}")
    if record.get("output_mode") != "bundle":
        failures.append(f"page-scaffold was not recorded in bundle mode: {evidence_path}")

    contract = record.get("contract")
    if not isinstance(contract, dict):
        failures.append(f"page-scaffold has no contract: {evidence_path}")
    else:
        if contract.get("schema") != SCAFFOLD_CONTRACT_SCHEMA:
            failures.append(f"unexpected page-scaffold contract schema: {evidence_path}")
        if contract.get("page") != expected_page:
            failures.append(f"page-scaffold contract page mismatch: {evidence_path}")
        if record.get("contract_sha256") != canonical_sha256(contract):
            failures.append(f"page-scaffold contract hash mismatch: {evidence_path}")

    inputs = record.get("inputs")
    if not isinstance(inputs, dict):
        failures.append(f"page-scaffold has no input provenance: {evidence_path}")
        return record
    expected_inputs = {
        "design_spec": project / "design_spec.md",
        "spec_lock": project / "spec_lock.md",
        "upstream_page_context_usage": (
            project / "analysis" / "page-context" / f"{expected_page}.usage.json"
        ),
        "finance_defaults": FINANCE_DEFAULTS_PATH,
    }
    for key, source in expected_inputs.items():
        item = inputs.get(key)
        if not isinstance(item, dict):
            failures.append(f"page-scaffold input is missing {key}: {evidence_path}")
            continue
        if not source.is_file() or item.get("sha256") != sha256(source):
            failures.append(f"stale page-scaffold input {key}: {evidence_path}")
    return record


def validate_quality_report(
    path: Path,
    stage: str,
    svg_files: list[Path],
    failures: list[str],
    require_fresh_hashes: bool,
) -> dict[str, object] | None:
    # ``require_fresh_hashes`` is retained for source compatibility, but every
    # production stage now binds exact current bytes. Disabling freshness was
    # the first-page bypass identified by the 2026-07-23 audit.
    del require_fresh_hashes
    report, report_failures = EVIDENCE.validate_quality_report_path(
        path,
        expected_stage=stage,
        expected_files=svg_files if stage == "final" else svg_files[:1],
        require_zero_warnings=False,
    )
    failures.extend(f"{item}: {path}" for item in report_failures)
    return report


def validate_geometry_report(
    path: Path,
    svg_files: list[Path],
    failures: list[str],
) -> dict[str, object] | None:
    report = read_json(path, failures)
    if report is None:
        return None
    if report.get("layout_contract_version") != LAYOUT_CONTRACT_VERSION:
        failures.append(
            f"layout geometry report uses a stale contract version: {path}"
        )
    if report.get("status") != "passed":
        failures.append(f"layout geometry report did not pass: {path}")
    warnings = report.get("warnings")
    if not isinstance(warnings, list):
        failures.append(f"layout geometry report warning roster is missing: {path}")
    fingerprint = report.get("source_fingerprint")
    if not isinstance(fingerprint, dict):
        failures.append(f"layout geometry report has no source fingerprint: {path}")
        return report
    if fingerprint.get("file_count") != len(svg_files):
        failures.append(f"layout geometry report file count mismatch: {path}")
    recorded = {
        item.get("file"): item.get("sha256")
        for item in fingerprint.get("files", [])
        if isinstance(item, dict)
    }
    for svg in svg_files:
        if recorded.get(svg.name) != sha256(svg):
            failures.append(f"layout geometry report is stale for {svg.name}")
    return report


def validate_text_integrity_report(
    path: Path,
    svg_files: list[Path],
    failures: list[str],
) -> dict[str, object] | None:
    report = read_json(path, failures)
    if report is None:
        return None
    if report.get("schema") != TEXT_INTEGRITY_SCHEMA:
        failures.append(f"unexpected financial text integrity schema: {path}")
    if report.get("status") != "passed":
        failures.append(f"financial text integrity report did not pass: {path}")
    fingerprint = report.get("source_fingerprint")
    if not isinstance(fingerprint, dict):
        failures.append(f"financial text integrity report has no source fingerprint: {path}")
        return report
    if fingerprint.get("file_count") != len(svg_files):
        failures.append(f"financial text integrity report file count mismatch: {path}")
    recorded = {
        item.get("file"): item.get("sha256")
        for item in fingerprint.get("files", [])
        if isinstance(item, dict)
    }
    for svg in svg_files:
        if recorded.get(svg.name) != sha256(svg):
            failures.append(f"financial text integrity report is stale for {svg.name}")
    return report


def validate_layout_diversity_report(
    path: Path,
    deck_plan_path: Path,
    svg_files: list[Path],
    failures: list[str],
) -> dict[str, object] | None:
    report = read_json(path, failures)
    if report is None:
        return None
    if report.get("schema") != LAYOUT_DIVERSITY_SCHEMA:
        failures.append(f"unexpected layout diversity schema: {path}")
    if report.get("mode") != "actual-svg-geometry":
        failures.append(f"layout diversity report did not inspect actual SVG geometry: {path}")
    if report.get("status") != "passed":
        failures.append(f"layout diversity report did not pass: {path}")
    fingerprint = report.get("source_fingerprint")
    if not isinstance(fingerprint, dict):
        failures.append(f"layout diversity report has no source fingerprint: {path}")
        return report
    if fingerprint.get("deck_plan_sha256") != sha256(deck_plan_path):
        failures.append("layout diversity report is stale for deck_plan.json")
    if fingerprint.get("file_count") != len(svg_files):
        failures.append(f"layout diversity report file count mismatch: {path}")
    recorded = {
        item.get("file"): item.get("sha256")
        for item in fingerprint.get("files", [])
        if isinstance(item, dict)
    }
    for svg in svg_files:
        if recorded.get(svg.name) != sha256(svg):
            failures.append(f"layout diversity report is stale for {svg.name}")
    return report


def validate_context_package_report(
    project: Path,
    presentation_spec: Path,
    design_spec: Path,
    report_path: Path,
    failures: list[str],
) -> dict[str, object] | None:
    if not report_path.is_file():
        failures.append(f"missing context package report: {report_path}")
        return None
    report = read_json(report_path, failures)
    if report is None:
        return None
    if report.get("status") != "passed":
        failures.append(f"context package gate did not pass: {report_path}")
    recomputed = CONTEXT_PACKAGE_GATE.validate_package(project)
    if recomputed.get("status") != "passed":
        failures.extend(
            f"context package gate: {item}"
            for item in recomputed.get("failures", [])
        )
    for key in ("source_fingerprints", "package_sha256", "route"):
        if report.get(key) != recomputed.get(key):
            failures.append(f"context package report is stale or forged for {key}")
    fingerprints = report.get("source_fingerprints")
    context_inputs = {
        "presentation_spec": presentation_spec,
        "preference_report": project / "analysis" / "preference_confirmation_report.json",
        "context_assessment": project / "context_assessment.json",
        "research_plan": project / "research_plan.json",
        "route_plan": project / "analysis" / "context-orchestration" / "context_route_plan.json",
        "coverage_report": project / "coverage_report.json",
        "facts": project / "facts.json",
        "evidence_map": project / "evidence_map.json",
        "research_manuscript": project / "research_manuscript.md",
    }
    if not isinstance(fingerprints, dict):
        failures.append(f"context package report has no source fingerprints: {report_path}")
    else:
        for key, path in context_inputs.items():
            current_hash = sha256(path) if path.is_file() else None
            if fingerprints.get(key) != current_hash:
                failures.append(f"context package report is stale for {key}")
    return report


def validate_recomputed_gate(
    project: Path,
    report_path: Path,
    gate: object,
    label: str,
    failures: list[str],
    validation_kwargs: dict[str, object] | None = None,
) -> dict[str, object] | None:
    """Require a stored report and re-run its deterministic checks at handoff."""
    if not report_path.is_file():
        failures.append(f"missing {label} report: {report_path}")
        return None
    stored = read_json(report_path, failures)
    if stored is None:
        return None
    if stored.get("status") != "passed":
        failures.append(f"{label} report did not pass: {report_path}")
    recomputed = gate.validate_project(project, **(validation_kwargs or {}))
    if recomputed.get("status") != "passed":
        failures.extend(f"{label}: {item}" for item in recomputed.get("failures", []))
    if stored.get("source_fingerprints") != recomputed.get("source_fingerprints"):
        failures.append(f"{label} report is stale")
    return recomputed


def validate_financial_model_evidence(
    project: Path,
    failures: list[str],
) -> dict[str, object]:
    """Conditionally require a fresh passed finance-model report."""
    model_path = project / "financial_model_map.json"
    report_path = project / "analysis" / "financial_model_report.json"
    evidence: dict[str, object] = {
        "required": model_path.is_file(),
        "status": "not-applicable",
        "model": str(model_path),
        "report": str(report_path),
        "verification": None,
    }
    if not model_path.is_file():
        return evidence

    facts_path = project / "facts.json"
    evidence_map_path = project / "evidence_map.json"
    missing = [
        path
        for path in (facts_path, evidence_map_path, report_path)
        if not path.is_file()
    ]
    if missing:
        for path in missing:
            failures.append(f"financial model requires artifact: {path}")
        evidence["status"] = "failed"
        return evidence

    verification = FINANCIAL_MODEL_GATE.verify_report(
        report_path,
        model_path,
        facts_path,
        evidence_map_path,
    )
    evidence["verification"] = verification
    if verification.get("status") != "passed":
        evidence["status"] = "failed"
        for failure in verification.get("failures", []):
            failures.append(f"financial model gate: {failure}")
    else:
        evidence["status"] = "passed"
    return evidence


def package_slide_count(path: Path, failures: list[str]) -> int | None:
    try:
        with zipfile.ZipFile(path) as package:
            corrupt = package.testzip()
            names = package.namelist()
    except (OSError, zipfile.BadZipFile) as exc:
        failures.append(f"invalid PPTX package {path}: {exc}")
        return None
    if corrupt is not None:
        failures.append(f"corrupt PPTX member {corrupt}: {path}")
    return sum(bool(re.fullmatch(r"ppt/slides/slide\d+\.xml", name)) for name in names)


def svg_source_fingerprint(svg_files: list[Path]) -> dict[str, object]:
    files: list[dict[str, object]] = []
    aggregate = hashlib.sha256()
    for path in sorted(svg_files, key=lambda item: item.name):
        digest = sha256(path)
        files.append({"file": path.name, "sha256": digest})
        aggregate.update(path.name.encode("utf-8"))
        aggregate.update(b"\0")
        aggregate.update(digest.encode("ascii"))
        aggregate.update(b"\n")
    return {
        "algorithm": "sha256",
        "digest": aggregate.hexdigest(),
        "file_count": len(files),
        "files": files,
    }


def validate_export_receipt(
    project: Path,
    svg_files: list[Path],
    failures: list[str],
    *,
    notes_requested: bool,
) -> tuple[Path | None, Path | None, Path | None, Path | None, dict[str, object] | None]:
    """Resolve the exact final export without guessing by directory mtime."""
    receipt_path = project / "exports" / "current_export_receipt.json"
    receipt = read_json(receipt_path, failures) if receipt_path.is_file() else None
    if receipt is None:
        if not receipt_path.is_file():
            failures.append(f"missing current export receipt: {receipt_path}")
        return None, None, None, None, None
    if receipt.get("schema") != EXPORT_RECEIPT_SCHEMA or receipt.get("status") != "passed":
        failures.append("current export receipt schema or status is not releasable")

    def bound_file(label: str) -> Path | None:
        value = receipt.get(label)
        if not isinstance(value, dict):
            failures.append(f"current export receipt is missing {label}")
            return None
        path = EVIDENCE.project_file(project, value.get("path"))
        if path is None or not path.is_file():
            failures.append(f"current export receipt {label} path is invalid")
            return None
        if value.get("sha256") != sha256(path):
            failures.append(f"current export receipt {label} hash is stale")
        return path

    output = bound_file("output")
    report_path = bound_file("postflight_report")
    trace_path = bound_file("conversion_trace")
    clean_base = bound_file("clean_export_base")
    exports = (project / "exports").resolve()
    if output is not None:
        try:
            output.resolve().relative_to(exports)
        except ValueError:
            failures.append("current export receipt output escapes project exports")
        if output.name == "template_clean_export_base.pptx":
            failures.append("current export receipt points to the clean base as output")

    expected_source = svg_source_fingerprint(svg_files)
    if receipt.get("source_fingerprint") != expected_source:
        failures.append("current export receipt is stale for authored SVG inputs")

    report: dict[str, object] | None = None
    if report_path is not None:
        report = read_json(report_path, failures)
    if report is not None:
        if report.get("schema") not in POSTFLIGHT_REPORT_SCHEMAS:
            failures.append("export postflight report schema is invalid")
        if report.get("status") not in ALLOWED_EXPORT_STATUS:
            failures.append("export postflight report status is not releasable")
        output_record = report.get("output")
        if not isinstance(output_record, dict) or output is None:
            failures.append("export postflight report output binding is missing")
        elif (
            Path(str(output_record.get("path", ""))).resolve() != output.resolve()
            or output_record.get("sha256") != sha256(output)
        ):
            failures.append("export postflight report is bound to a different PPTX")
        source_record = report.get("source")
        if (
            not isinstance(source_record, dict)
            or source_record.get("fingerprint") != expected_source
        ):
            failures.append("export postflight report is stale for authored SVG inputs")
        notes = report.get("speaker_notes")
        if not isinstance(notes, dict) or notes.get("status") != "passed":
            failures.append("export postflight speaker-note audit did not pass")
        elif notes_requested and (
            notes.get("enabled") is not True
            or notes.get("source_count") != len(svg_files)
            or notes.get("embedded_count") != len(svg_files)
        ):
            failures.append("export postflight report does not prove complete speaker notes")
        elif not notes_requested and (
            notes.get("enabled") is not False
            or notes.get("source_count") != 0
            or notes.get("embedded_count") != 0
        ):
            failures.append("export postflight report did not prove speaker notes were disabled")
    return output, report_path, trace_path, clean_base, report


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate evidence for the complete Catalyst PPT generation route."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        help="Proof output path (default: <project>/exports/generation_route_proof.json)",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    project = args.project.resolve()
    failures: list[str] = []
    if not project.is_dir():
        failures.append(f"project directory is missing: {project}")

    design_spec = project / "design_spec.md"
    spec_lock = project / "spec_lock.md"
    notes_total = project / "notes" / "total.md"
    presentation_spec = project / "presentation_spec.json"
    deck_plan = project / "deck_plan.json"
    preference_report_path = project / "analysis" / "preference_confirmation_report.json"
    storyboard_report_path = project / "analysis" / "storyboard_approval_report.json"
    context_report_path = project / "analysis" / "context_package_report.json"
    scale_report_path = project / "analysis" / "scale_readiness_report.json"
    execution_report_path = project / "analysis" / "execution_fidelity_report.json"
    authoring_report_path = project / "analysis" / "authoring_provenance_report.json"
    benchmark_report_path = project / "analysis" / "benchmark_parity_report.json"
    golden_report_path = project / "analysis" / "golden_parity_report.json"
    adaptation_report_path = project / "analysis" / "template_adaptation_report.json"
    representative_report_path = project / "analysis" / "representative_review_gate_report.json"
    template_inheritance_report_path = (
        project / "analysis" / "template_inheritance_report.json"
    )
    export_surface_report_path = project / "analysis" / "export_surface_report.json"
    export_visible_acceptance_path = (
        project / "analysis" / "export_visible_acceptance_report.json"
    )
    export_visible_gate_report_path = (
        project / "analysis" / "export_visible_acceptance_gate_report.json"
    )
    visual_typography_report_path = (
        project / "analysis" / "visual_typography_report.json"
    )
    spec_payload = read_json(presentation_spec, failures) if presentation_spec.is_file() else None
    route = workflow_route(spec_payload)
    notes_requested = speaker_notes_requested(spec_payload)
    if route is None:
        failures.append("presentation_spec workflow_route is invalid")
    required_artifacts = [presentation_spec, deck_plan, design_spec, spec_lock]
    if notes_requested:
        required_artifacts.append(notes_total)
    for required in required_artifacts:
        if not required.is_file():
            failures.append(f"missing required artifact: {required}")

    preference_report = None
    if not preference_report_path.is_file():
        failures.append(f"missing preference confirmation report: {preference_report_path}")
    else:
        preference_report = read_json(preference_report_path, failures)
        if preference_report and preference_report.get("status") != "passed":
            failures.append(f"preference confirmation did not pass: {preference_report_path}")
        if preference_report and preference_report.get("workflow_route") != route:
            failures.append("preference confirmation report is bound to another workflow route")
        if (
            preference_report
            and preference_report.get("confirmation_required") != (route == "full-create")
        ):
            failures.append("preference confirmation requirement does not match workflow route")
        if (
            preference_report
            and presentation_spec.is_file()
            and preference_report.get("presentation_spec_sha256") != sha256(presentation_spec)
        ):
            failures.append("preference confirmation report is stale")
        intake_assessment = project / "intake_assessment.json"
        if (
            preference_report
            and preference_report.get("intake_assessment_sha256") is not None
            and (
                not intake_assessment.is_file()
                or preference_report.get("intake_assessment_sha256")
                != sha256(intake_assessment)
            )
        ):
            failures.append("preference confirmation intake evidence is stale")
    for legacy in (
        project / "confirm_ui" / "recommendations.json",
        project / "confirm_ui" / "result.json",
    ):
        if legacy.exists():
            failures.append(f"legacy intermediate confirmation artifact is forbidden: {legacy}")

    context_report = validate_context_package_report(
        project,
        presentation_spec,
        design_spec,
        context_report_path,
        failures,
    )
    if route == "direct-create":
        storyboard_report = {"status": "not-required", "reason": "direct-create"}
    else:
        storyboard_report = validate_recomputed_gate(
            project,
            storyboard_report_path,
            STORYBOARD_GATE,
            "storyboard approval gate",
            failures,
        )
    scale_report = validate_recomputed_gate(
        project,
        scale_report_path,
        SCALE_READINESS_GATE,
        "scale readiness gate",
        failures,
    )
    authoring_report = validate_recomputed_gate(
        project,
        authoring_report_path,
        AUTHORING_PROVENANCE_GATE,
        "authoring provenance gate",
        failures,
    )
    benchmark_profile_path = project / "analysis" / "benchmark_profile.json"
    benchmark_required = benchmark_profile_path.is_file()
    if presentation_spec.is_file():
        benchmark_contract = spec_payload.get("quality_benchmark") if spec_payload else None
        benchmark_required = benchmark_required or (
            isinstance(benchmark_contract, dict)
            and benchmark_contract.get("required") is True
        )
    benchmark_report = None
    if benchmark_required:
        benchmark_report = validate_recomputed_gate(
            project,
            benchmark_report_path,
            BENCHMARK_PARITY_GATE,
            "benchmark parity gate",
            failures,
        )
    representative_required = representative_review_required(project)
    representative_report = None
    if representative_required:
        representative_report = validate_recomputed_gate(
            project,
            representative_report_path,
            REPRESENTATIVE_REVIEW_GATE,
            "representative review gate",
            failures,
        )
    golden_required = (project / "analysis" / "golden_parity_profile.json").is_file()
    golden_report = None
    if golden_required:
        golden_report = validate_recomputed_gate(
            project,
            golden_report_path,
            GOLDEN_PARITY_GATE,
            "golden parity gate",
            failures,
        )
    adaptation_required = (project / "analysis" / "template_adaptation_plan.json").is_file()
    adaptation_report = None
    if adaptation_required:
        adaptation_report = validate_recomputed_gate(
            project,
            adaptation_report_path,
            TEMPLATE_ADAPTATION_GATE,
            "template adaptation gate",
            failures,
        )
    financial_model_evidence = validate_financial_model_evidence(project, failures)

    svg_files = sorted((project / "svg_output").glob("*.svg"))
    final_svg_files = sorted((project / "svg_final").glob("*.svg"))
    if not svg_files:
        failures.append("svg_output contains no authored pages")
    if len(final_svg_files) != len(svg_files):
        failures.append("svg_final page count does not match svg_output")
    if {path.name for path in final_svg_files} != {path.name for path in svg_files}:
        failures.append("svg_final page roster does not match svg_output")
    finalization_manifest = validate_finalization_manifest(
        project, svg_files, final_svg_files, failures
    )
    page_notes = sorted(
        path for path in (project / "notes").glob("*.md") if path.name != "total.md"
    )
    if notes_requested:
        expected_note_names = {f"{path.stem}.md" for path in svg_files}
        if {path.name for path in page_notes} != expected_note_names:
            failures.append("per-page speaker-note roster does not match svg_output stems")
        for note in page_notes:
            if not note.read_text(encoding="utf-8").strip():
                failures.append(f"per-page speaker note is empty: {note}")
    elif page_notes or notes_total.is_file():
        failures.append("speaker notes are disabled but note artifacts were generated")

    usage_files = sorted((project / "analysis" / "page-context").glob("P*.usage.json"))
    scaffold_files = sorted(
        (project / "analysis" / "layout-geometry").glob("P*.scaffold.json")
    )
    if len(usage_files) != len(svg_files):
        failures.append(
            f"page-context usage count {len(usage_files)} does not match page count {len(svg_files)}"
        )
    if len(scaffold_files) != len(svg_files):
        failures.append(
            f"page-scaffold evidence count {len(scaffold_files)} does not match page count {len(svg_files)}"
        )
    for index, svg in enumerate(svg_files, start=1):
        page = f"P{index:02d}"
        usage = project / "analysis" / "page-context" / f"{page}.usage.json"
        if not usage.is_file():
            failures.append(f"missing page-context usage: {usage}")
            continue
        validate_usage(project, usage, page, failures)
        scaffold = project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"
        if not scaffold.is_file():
            failures.append(f"missing page-scaffold evidence: {scaffold}")
            continue
        validate_scaffold_evidence(project, scaffold, page, failures)

    canonical_first_report_path = (
        project / "analysis" / "page-authoring" / "P01.precomplete-quality.json"
    )
    legacy_first_report_path = project / "exports" / "svg_quality_first_page_report.json"
    first_report_path = (
        canonical_first_report_path
        if canonical_first_report_path.is_file()
        else legacy_first_report_path
    )
    final_report_path = project / "exports" / "svg_quality_report.json"
    geometry_report_path = project / "analysis" / "layout_geometry_report.json"
    diversity_report_path = project / "analysis" / "layout_diversity_report.json"
    visual_diversity_review_path = project / "analysis" / "visual_diversity_review.json"
    visual_diversity_gate_report_path = (
        project / "analysis" / "visual_diversity_review_gate_report.json"
    )
    text_integrity_report_path = project / "analysis" / "financial_text_integrity_report.json"
    first_report = None
    final_report = None
    if not first_report_path.is_file():
        failures.append(f"missing first-page gate report: {canonical_first_report_path}")
    elif svg_files:
        expected_first_stage = (
            "final" if first_report_path == canonical_first_report_path else "first-page"
        )
        first_report = validate_quality_report(
            first_report_path, expected_first_stage, svg_files[:1], failures, False
        )
    if not final_report_path.is_file():
        failures.append(f"missing final quality report: {final_report_path}")
    elif svg_files:
        final_report = validate_quality_report(
            final_report_path, "final", svg_files, failures, True
        )

    geometry_report = None
    if not geometry_report_path.is_file():
        failures.append(f"missing layout geometry report: {geometry_report_path}")
    elif svg_files:
        geometry_report = validate_geometry_report(geometry_report_path, svg_files, failures)

    diversity_report = None
    if not diversity_report_path.is_file():
        failures.append(f"missing layout diversity report: {diversity_report_path}")
    elif svg_files and deck_plan.is_file():
        diversity_report = validate_layout_diversity_report(
            diversity_report_path,
            deck_plan,
            svg_files,
            failures,
        )

    visual_diversity_report = None
    visual_diversity_status = "not-applicable: multimodal-review-not-provided"
    if visual_diversity_review_path.is_file():
        recomputed_visual_diversity = VISUAL_DIVERSITY_GATE.validate_review(
            project,
            visual_diversity_review_path,
        )
        if recomputed_visual_diversity.get("status") != "passed":
            failures.extend(
                f"visual diversity review: {item}"
                for item in recomputed_visual_diversity.get("failures", [])
            )
            visual_diversity_status = "failed"
        else:
            visual_diversity_status = "passed"
        if not visual_diversity_gate_report_path.is_file():
            failures.append(
                f"missing visual diversity review gate report: {visual_diversity_gate_report_path}"
            )
        else:
            visual_diversity_report = read_json(
                visual_diversity_gate_report_path,
                failures,
            )
            if visual_diversity_report and visual_diversity_report.get("status") != "passed":
                failures.append("visual diversity review gate report did not pass")

    text_integrity_report = None
    if not text_integrity_report_path.is_file():
        failures.append(f"missing financial text integrity report: {text_integrity_report_path}")
    elif svg_files:
        text_integrity_report = validate_text_integrity_report(
            text_integrity_report_path,
            svg_files,
            failures,
        )

    execution_report = validate_recomputed_gate(
        project,
        execution_report_path,
        EXECUTION_FIDELITY_GATE,
        "execution fidelity gate",
        failures,
        {"authoring_evidence": authoring_report},
    )

    exports = project / "exports"
    (
        selected_pptx,
        report_path,
        trace_path,
        clean_base_path,
        export_report,
    ) = validate_export_receipt(
        project,
        svg_files,
        failures,
        notes_requested=notes_requested,
    )
    export_surface_report = None
    export_visible_acceptance = None
    export_visible_gate_report = None
    visual_typography_report = None
    if selected_pptx is None:
        failures.append(f"missing receipt-bound exported PPTX under {exports}")
    else:
        slide_count = package_slide_count(selected_pptx, failures)
        if slide_count is not None and slide_count != len(svg_files):
            failures.append("PPTX slide count does not match authored SVG pages")
        visual_typography_report = validate_visual_typography_evidence(
            project,
            selected_pptx,
            visual_typography_report_path,
            failures,
        )
        recomputed_surface = None
        if trace_path is not None and clean_base_path is not None:
            recomputed_surface = EXPORT_SURFACE_GATE.validate(
                project,
                selected_pptx,
                trace_path,
                clean_base_path,
            )
            if recomputed_surface.get("status") != "passed":
                failures.extend(
                    f"export surface gate: {item}"
                    for item in recomputed_surface.get("failures", [])
                )
        if not export_surface_report_path.is_file():
            failures.append(f"missing export surface report: {export_surface_report_path}")
        else:
            export_surface_report = read_json(export_surface_report_path, failures)
            if export_surface_report and export_surface_report.get("status") != "passed":
                failures.append("export surface report did not pass")
            if export_surface_report and recomputed_surface and any(
                export_surface_report.get(key) != recomputed_surface.get(key)
                for key in (
                    "pptx",
                    "conversion_trace",
                    "clean_export_base",
                    "source_fingerprint",
                    "pages",
                )
            ):
                failures.append("export surface report is stale")
        export_visible_acceptance = VISUAL_DIVERSITY_GATE.validate_export_visible_acceptance(
            project,
            export_visible_acceptance_path,
        )
        if export_visible_acceptance.get("status") != "passed":
            failures.extend(
                f"export visible acceptance: {item}"
                for item in export_visible_acceptance.get("failures", [])
            )
        if not export_visible_gate_report_path.is_file():
            failures.append(
                f"missing export visible acceptance gate report: {export_visible_gate_report_path}"
            )
        else:
            export_visible_gate_report = read_json(
                export_visible_gate_report_path,
                failures,
            )
            if export_visible_gate_report and export_visible_gate_report.get("status") != "passed":
                failures.append("export visible acceptance gate report did not pass")
            if export_visible_gate_report and any(
                export_visible_gate_report.get(key) != export_visible_acceptance.get(key)
                for key in ("status", "review", "sample_pages", "failures")
            ):
                failures.append("export visible acceptance gate report is stale")

    template_inheritance_required = bool(
        spec_payload
        and spec_payload.get("template_adherence") in {"strict", "brand-recompose"}
    )
    template_inheritance_report = None
    if template_inheritance_required:
        if not template_inheritance_report_path.is_file():
            failures.append(
                f"missing native template inheritance report: {template_inheritance_report_path}"
            )
        else:
            template_inheritance_report = read_json(
                template_inheritance_report_path,
                failures,
            )
        if selected_pptx is not None:
            recomputed_template = TEMPLATE_INHERITANCE_GATE.validate_project(
                project,
                selected_pptx,
                phase="post-export",
            )
            if recomputed_template.get("status") != "passed":
                failures.extend(
                    f"native template inheritance: {item}"
                    for item in recomputed_template.get("failures", [])
                )
            if template_inheritance_report is not None:
                if template_inheritance_report.get("status") != "passed":
                    failures.append("native template inheritance report did not pass")
                if (
                    template_inheritance_report.get("source_fingerprints")
                    != recomputed_template.get("source_fingerprints")
                ):
                    failures.append("native template inheritance report is stale")

    proof = {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "authoring_route": "catalyst-svg-main-chain",
        "workflow_route": route,
        "speaker_notes": "requested" if notes_requested else "disabled",
        "project": str(project),
        "page_count": len(svg_files),
        "artifacts": {
            "presentation_spec": str(presentation_spec),
            "preference_confirmation_gate": str(preference_report_path),
            "deck_storyboard": str(project / "deck_storyboard.md"),
            "storyboard_approval": str(project / "analysis" / "storyboard_approval.json"),
            "storyboard_approval_gate": str(storyboard_report_path),
            "context_package_gate": str(context_report_path),
            "scale_readiness_gate": str(scale_report_path),
            "execution_fidelity_gate": str(execution_report_path),
            "authoring_provenance_gate": str(authoring_report_path),
            "benchmark_parity_gate": str(benchmark_report_path) if benchmark_required else None,
            "golden_parity_gate": str(golden_report_path) if golden_required else None,
            "template_adaptation_gate": str(adaptation_report_path) if adaptation_required else None,
            "representative_review_gate": str(representative_report_path) if representative_required else None,
            "financial_model_map": (
                financial_model_evidence["model"]
                if financial_model_evidence["required"]
                else None
            ),
            "financial_model_gate": (
                financial_model_evidence["report"]
                if financial_model_evidence["required"]
                else None
            ),
            "design_spec": str(design_spec),
            "spec_lock": str(spec_lock),
            "page_context_usage": [str(path) for path in usage_files],
            "page_scaffold_evidence": [str(path) for path in scaffold_files],
            "first_page_gate": str(first_report_path),
            "final_gate": str(final_report_path),
            "layout_geometry_gate": str(geometry_report_path),
            "layout_diversity_gate": str(diversity_report_path),
            "visual_diversity_review": str(visual_diversity_review_path),
            "visual_diversity_review_gate": str(visual_diversity_gate_report_path),
            "financial_text_integrity_gate": str(text_integrity_report_path),
            "visual_typography_gate": str(visual_typography_report_path),
            "export_surface_gate": str(export_surface_report_path),
            "export_visible_acceptance": str(export_visible_acceptance_path),
            "export_visible_acceptance_gate": str(export_visible_gate_report_path),
            "template_inheritance_gate": (
                str(template_inheritance_report_path)
                if template_inheritance_required
                else None
            ),
            "svg_output": [str(path) for path in svg_files],
            "svg_final": [str(path) for path in final_svg_files],
            "svg_final_manifest": finalization_manifest,
            "notes_total": str(notes_total) if notes_requested else None,
            "page_notes": [str(path) for path in page_notes],
            "export_receipt": str(exports / "current_export_receipt.json"),
            "export_postflight_report": str(report_path) if report_path else None,
            "pptx": str(selected_pptx) if selected_pptx else None,
        },
        "hashes": {
            "presentation_spec": sha256(presentation_spec) if presentation_spec.is_file() else None,
            "deck_storyboard": (
                sha256(project / "deck_storyboard.md")
                if (project / "deck_storyboard.md").is_file()
                else None
            ),
            "storyboard_approval": (
                sha256(project / "analysis" / "storyboard_approval.json")
                if (project / "analysis" / "storyboard_approval.json").is_file()
                else None
            ),
            "storyboard_approval_report": (
                sha256(storyboard_report_path)
                if storyboard_report_path.is_file()
                else None
            ),
            "context_package_report": sha256(context_report_path) if context_report_path.is_file() else None,
            "scale_readiness_report": sha256(scale_report_path) if scale_report_path.is_file() else None,
            "execution_fidelity_report": sha256(execution_report_path) if execution_report_path.is_file() else None,
            "authoring_provenance_report": sha256(authoring_report_path) if authoring_report_path.is_file() else None,
            "benchmark_parity_report": sha256(benchmark_report_path) if benchmark_report_path.is_file() else None,
            "golden_parity_report": sha256(golden_report_path) if golden_report_path.is_file() else None,
            "template_adaptation_report": sha256(adaptation_report_path) if adaptation_report_path.is_file() else None,
            "representative_review_report": (
                sha256(representative_report_path)
                if representative_required and representative_report_path.is_file()
                else None
            ),
            "financial_model_map": (
                sha256(project / "financial_model_map.json")
                if (project / "financial_model_map.json").is_file()
                else None
            ),
            "financial_model_report": (
                sha256(project / "analysis" / "financial_model_report.json")
                if (project / "analysis" / "financial_model_report.json").is_file()
                else None
            ),
            "design_spec": sha256(design_spec) if design_spec.is_file() else None,
            "spec_lock": sha256(spec_lock) if spec_lock.is_file() else None,
            "deck_plan": sha256(deck_plan) if deck_plan.is_file() else None,
            "layout_diversity_report": (
                sha256(diversity_report_path)
                if diversity_report_path.is_file()
                else None
            ),
            "visual_diversity_review": (
                sha256(visual_diversity_review_path)
                if visual_diversity_review_path.is_file()
                else None
            ),
            "visual_diversity_gate_report": (
                sha256(visual_diversity_gate_report_path)
                if visual_diversity_gate_report_path.is_file()
                else None
            ),
            "template_inheritance_report": (
                sha256(template_inheritance_report_path)
                if template_inheritance_report_path.is_file()
                else None
            ),
            "visual_typography_report": (
                sha256(visual_typography_report_path)
                if visual_typography_report_path.is_file()
                else None
            ),
            "export_surface_report": (
                sha256(export_surface_report_path)
                if export_surface_report_path.is_file()
                else None
            ),
            "export_visible_acceptance": (
                sha256(export_visible_acceptance_path)
                if export_visible_acceptance_path.is_file()
                else None
            ),
            "export_visible_acceptance_gate_report": (
                sha256(export_visible_gate_report_path)
                if export_visible_gate_report_path.is_file()
                else None
            ),
            "export_receipt": (
                sha256(exports / "current_export_receipt.json")
                if (exports / "current_export_receipt.json").is_file()
                else None
            ),
            "export_postflight_report": (
                sha256(report_path) if report_path and report_path.is_file() else None
            ),
            "svg_output": {path.name: sha256(path) for path in svg_files},
            "pptx": sha256(selected_pptx) if selected_pptx else None,
        },
        "checks": {
            "preference_confirmation_loaded": preference_report is not None,
            "storyboard_approval_loaded": storyboard_report is not None,
            "context_package_gate_loaded": context_report is not None,
            "scale_readiness_gate_loaded": scale_report is not None,
            "execution_fidelity_gate_loaded": execution_report is not None,
            "authoring_provenance_gate_loaded": authoring_report is not None,
            "benchmark_parity_gate_loaded": benchmark_report is not None,
            "benchmark_parity_required": benchmark_required,
            "golden_parity_gate_loaded": golden_report is not None,
            "golden_parity_required": golden_required,
            "template_adaptation_gate_loaded": adaptation_report is not None,
            "template_adaptation_required": adaptation_required,
            "representative_review_gate_loaded": representative_report is not None,
            "representative_review_required": representative_required,
            "financial_model_required": financial_model_evidence["required"],
            "financial_model_gate_status": financial_model_evidence["status"],
            "financial_model_gate_satisfied": financial_model_evidence["status"]
            in {"passed", "not-applicable"},
            "first_page_gate_loaded": first_report is not None,
            "final_gate_loaded": final_report is not None,
            "layout_geometry_gate_loaded": geometry_report is not None,
            "layout_diversity_gate_loaded": diversity_report is not None,
            "visual_diversity_review_gate_loaded": visual_diversity_report is not None,
            "visual_diversity_review_status": visual_diversity_status,
            "financial_text_integrity_gate_loaded": text_integrity_report is not None,
            "visual_typography_gate_loaded": visual_typography_report is not None,
            "template_inheritance_required": template_inheritance_required,
            "template_inheritance_gate_loaded": (
                template_inheritance_report is not None
            ),
            "page_scaffold_evidence_complete": (
                len(scaffold_files) == len(svg_files)
                and all(
                    (project / "analysis" / "layout-geometry" / f"P{index:02d}.scaffold.json").is_file()
                    for index in range(1, len(svg_files) + 1)
                )
            ),
            "export_report_loaded": export_report is not None,
            "export_surface_gate_loaded": export_surface_report is not None,
            "export_visible_acceptance_loaded": export_visible_acceptance is not None,
            "export_visible_acceptance_gate_loaded": export_visible_gate_report is not None,
        },
        "failures": failures,
    }
    output_path = (args.output or exports / "generation_route_proof.json").resolve()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(proof, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    if args.json:
        print(json.dumps(proof, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst generation route gate: {proof['status']}")
        print(f"- route: {proof['authoring_route']}")
        print(f"- pages: {proof['page_count']}")
        print(f"- proof: {output_path}")
        for failure in failures:
            print(f"ERROR: {failure}")
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
