#!/usr/bin/env python3
# Boundary: deterministic standalone PPT Pro command adapter; routes vendored tools, never presentation content or product state.
"""Catalyst PPT runtime command router.

Boundary: deterministic standalone Skill adapter. It selects a vendored engine
tool and forwards arguments; it does not generate presentation content, make
financial judgments, call Catalyst services, or write product state.
"""

from __future__ import annotations

import os
import importlib.util
import importlib.metadata
import json
from pathlib import Path
import subprocess
import sys


# The floor comes from the qualified core stack, not from this router's own syntax:
# Pillow 12.2.0 requires >= 3.10 (python-pptx 1.0.2 and XlsxWriter 3.2.9 accept
# >= 3.8). Below it there is no installable build of the qualified versions, so the
# dependency probe further down reports the core packages as missing and keeps
# reporting it after every reinstall — the interpreter is the thing to change, and
# nothing said so.
MINIMUM_PYTHON = (3, 10)


def interpreter_report() -> dict[str, object]:
    version = tuple(sys.version_info[:3])
    supported = version >= MINIMUM_PYTHON
    report: dict[str, object] = {
        "supported": supported,
        "version": ".".join(str(part) for part in version),
        "minimum": ".".join(str(part) for part in MINIMUM_PYTHON),
        "executable": sys.executable,
    }
    if not supported:
        report["remedy"] = (
            "Run this Skill with Python "
            + ".".join(str(part) for part in MINIMUM_PYTHON)
            + " or newer. The qualified core packages have no build for this "
            "interpreter, so installing them cannot succeed here."
        )
    return report


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts import process_control as PROCESS

LEGACY_ENGINE_ROOT = SKILL_ROOT / "runtime" / "presentation_engine"
STANDARD_ENGINE_SCRIPTS = SKILL_ROOT / "scripts" / "presentation_engine"
STANDARD_ENGINE_ASSETS = SKILL_ROOT / "assets" / "presentation-engine"
STANDARD_ENGINE_REFERENCES = SKILL_ROOT / "references" / "presentation-engine"
if LEGACY_ENGINE_ROOT.is_dir():
    ENGINE_ROOT = LEGACY_ENGINE_ROOT
    ENGINE_SCRIPTS = ENGINE_ROOT / "scripts"
    ENGINE_TEMPLATES = ENGINE_ROOT / "templates"
    ENGINE_REFERENCES = ENGINE_ROOT / "references"
    ENGINE_WORKFLOWS = ENGINE_ROOT / "workflows"
    ENGINE_ENVIRONMENT = ENGINE_ROOT
else:
    ENGINE_ROOT = SKILL_ROOT
    ENGINE_SCRIPTS = STANDARD_ENGINE_SCRIPTS
    ENGINE_TEMPLATES = STANDARD_ENGINE_ASSETS / "templates"
    ENGINE_REFERENCES = STANDARD_ENGINE_REFERENCES
    ENGINE_WORKFLOWS = STANDARD_ENGINE_REFERENCES / "workflows"
    ENGINE_ENVIRONMENT = STANDARD_ENGINE_ASSETS / "environment"

COMMANDS = {
    "project": "project_manager.py",
    "quality-check": "svg_quality_checker.py",
    "notes-split": "total_md_split.py",
    "finalize": "finalize_svg.py",
    "export": "svg_to_pptx.py",
    "source-intake": "source_to_md.py",
    "pptx-intake": "pptx_intake.py",
    "pptx-to-svg": "pptx_to_svg.py",
    "template-import": "pptx_template_import.py",
    "template-authoring-view": "svg_authoring_view.py",
    "template-materialize": "mirror_template_materialize.py",
    "template-fill": "template_fill_pptx.py",
    "template-preview": "template_preview_pptx.py",
    "chart-recall": "chart_recall.py",
    "chart-calibrate": "svg_position_calculator.py",
    "icon-sync": "icon_sync.py",
    "analyze-images": "analyze_images.py",
    "image-slice": "slice_images.py",
    "preset-shape": "preset_shape_svg.py",
    "batch-validate": "batch_validate.py",
}
if LEGACY_ENGINE_ROOT.is_dir():
    # Development-tree compatibility only. The standard package builder omits
    # these host capabilities; the command manifest remains the authoritative count.
    COMMANDS.update(
        {
            "image-generate": "image_gen.py",
            "image-search": "image_search.py",
            "live-preview": "svg_editor/server.py",
        }
    )

LOCAL_COMMANDS = {
    "template-prepare": SKILL_ROOT / "scripts" / "presentation_engine" / "template_prepare.py",
    "template-profile": SKILL_ROOT / "scripts" / "presentation_engine" / "template_profile_contract.py",
    "template-frame-pack": SKILL_ROOT / "scripts" / "presentation_engine" / "template_frame_pack.py",
    "template-frame-compile": SKILL_ROOT / "scripts" / "presentation_engine" / "template_frame_compile.py",
    "template-frame-install": SKILL_ROOT / "scripts" / "presentation_engine" / "template_frame_install.py",
    "workflow": SKILL_ROOT / "scripts" / "author" / "workflow_control.py",
    "context-gate": SKILL_ROOT / "scripts" / "validate" / "context_package_gate.py",
    "storyboard-gate": SKILL_ROOT / "scripts" / "validate" / "deck_storyboard_gate.py",
    "scale-gate": SKILL_ROOT / "scripts" / "validate" / "scale_readiness_gate.py",
    "content-density-check": SKILL_ROOT / "scripts" / "validate" / "content_density_gate.py",
    "execution-gate": SKILL_ROOT / "scripts" / "validate" / "execution_fidelity_gate.py",
    "generation-route-gate": SKILL_ROOT / "scripts" / "validate" / "generation_route_gate.py",
    "page-scaffold": SKILL_ROOT / "scripts" / "plan" / "page_geometry_context.py",
    "layout-geometry-check": SKILL_ROOT / "scripts" / "validate" / "layout_geometry_gate.py",
    "layout-diversity-check": SKILL_ROOT / "scripts" / "validate" / "layout_diversity_gate.py",
    "visual-diversity-review-gate": SKILL_ROOT / "scripts" / "validate" / "visual_diversity_review_gate.py",
    "render-review-surface": SKILL_ROOT / "scripts" / "presentation_engine" / "visual_review.py",
    "financial-text-gate": SKILL_ROOT / "scripts" / "validate" / "financial_text_integrity_gate.py",
    "refinement-closeout": SKILL_ROOT / "scripts" / "validate" / "refinement_closeout.py",
    "author-page": SKILL_ROOT / "scripts" / "author" / "page_authoring_state.py",
    "execution-event": SKILL_ROOT / "scripts" / "author" / "execution_journal.py",
    "workflow-timing": SKILL_ROOT / "scripts" / "author" / "workflow_timing.py",
    "source-analysis-cache": SKILL_ROOT / "scripts" / "revision" / "source_analysis_cache.py",
    "revision-context": SKILL_ROOT / "scripts" / "revision" / "revision_context.py",
    "revision-workflow": SKILL_ROOT / "scripts" / "revision" / "revision_workflow.py",
    "revision-apply": SKILL_ROOT / "scripts" / "revision" / "revision_apply.py",
    "revision-integrity": SKILL_ROOT / "scripts" / "revision" / "revision_integrity.py",
    "revision-receipt": SKILL_ROOT / "scripts" / "revision" / "revision_receipt.py",
    "revision-manifest-gate": SKILL_ROOT / "scripts" / "validate" / "revision_manifest_gate.py",
    "authoring-provenance-gate": SKILL_ROOT / "scripts" / "validate" / "authoring_provenance_gate.py",
    "benchmark-parity-gate": SKILL_ROOT / "scripts" / "validate" / "benchmark_parity_gate.py",
    "representative-review-gate": SKILL_ROOT / "scripts" / "validate" / "representative_review_gate.py",
    "template-layout-definitions": SKILL_ROOT / "scripts" / "render" / "materialize_layout_definitions.py",
    "template-inheritance-plan": SKILL_ROOT / "scripts" / "plan" / "template_inheritance_plan.py",
    "template-inheritance-gate": SKILL_ROOT / "scripts" / "validate" / "template_inheritance_gate.py",
    "export-surface-gate": SKILL_ROOT / "scripts" / "validate" / "export_surface_gate.py",
    "template-adaptation-plan": SKILL_ROOT / "scripts" / "plan" / "template_adaptation_plan.py",
    "template-adaptation-candidate": SKILL_ROOT / "scripts" / "render" / "template_adaptation_candidate.py",
    "template-adaptation-gate": SKILL_ROOT / "scripts" / "validate" / "template_adaptation_gate.py",
    "golden-parity-gate": SKILL_ROOT / "scripts" / "validate" / "golden_parity_gate.py",
}

PREFLIGHT_GATES = {
    "page-scaffold": "scale_readiness_gate.py",
    "author-page": "scale_readiness_gate.py",
    "notes-split": "execution_fidelity_gate.py",
    "finalize": "execution_fidelity_gate.py",
    "export": "execution_fidelity_gate.py",
}

COMMAND_MANIFEST_SCHEMA = "catalyst.ppt-engine-command-manifest.v2"
BOOTSTRAP_DOCTOR_ENV = "CATALYST_PPT_BOOTSTRAP_DOCTOR_JSON"
COMMAND_CONTRACTS: dict[str, dict[str, object]] = {
    "project": {
        "subcommands": {
            "bootstrap-create": {
                "positionals": ["project-slug"],
                "required_options": {
                    "--workflow-route": ["direct-create", "full-create"],
                    "--slides": "positive-integer",
                    "--dir": "absolute-or-task-relative-directory",
                },
                "optional_options": {
                    "--format": ["ppt169"],
                    "--speaker-notes": ["disabled", "requested"],
                },
                "outputs": [
                    "<project>/analysis/create_contract.json",
                    "<project>/analysis/context_contract.json",
                    "<project>/analysis/context_package_contract.json",
                    "<project>/analysis/planning_semantic_input.json",
                    "<project>/design_spec.md",
                    "<project>/spec_lock.md",
                    "<project>/analysis/workflow_timing.json",
                ],
                "next_action": "fill-create-contract",
            },
            "compile-create-contract": {
                "positionals": ["project"],
                "input": "<project>/analysis/create_contract.json",
                "outputs": [
                    "<project>/intake_assessment.json",
                    "<project>/presentation_spec.json",
                    "<project>/analysis/intake_guidance_report.json",
                    "<project>/analysis/preference_confirmation_report.json",
                    "<project>/analysis/create_contract_receipt.json",
                ],
                "next_action": "import-known-sources-or-start-context",
            },
            "compile-context-plan": {
                "positionals": ["project"],
                "input": "<project>/analysis/context_contract.json",
                "outputs": [
                    "<project>/context_assessment.json",
                    "<project>/research_plan.json (when gaps exist)",
                    "<project>/analysis/context-orchestration/context_route_plan.json",
                ],
                "next_action": "emit-context-work-items",
            },
            "compile-context-receipts": {
                "positionals": ["project"],
                "input": "<project>/analysis/context-orchestration/member-work/CTX-*/**",
                "outputs": [
                    "<project>/analysis/context-orchestration/member-receipts/CTX-*.json"
                ],
                "next_action": "synthesize-context-package-contract",
            },
            "compile-context-package": {
                "positionals": ["project"],
                "input": "<project>/analysis/context_package_contract.json",
                "outputs": [
                    "<project>/facts.json",
                    "<project>/evidence_map.json",
                    "<project>/coverage_report.json",
                    "<project>/analysis/context_package_report.json",
                ],
                "next_action": "complete-planning",
            },
            "compile-planning-contract": {
                "positionals": ["project"],
                "input": "<project>/analysis/planning_semantic_input.json",
                "outputs": [
                    "<project>/analysis/planning_contract.json",
                    "<project>/deck_plan.json",
                    "<project>/design_spec.md",
                    "<project>/spec_lock.md",
                    "<project>/analysis/scale_readiness_report.json (direct-create)",
                    "<project>/analysis/strategist_decision.json (full-create or structured template)",
                    "<project>/deck_storyboard.md (full-create)",
                    "<project>/analysis/storyboard_draft_report.json (full-create)",
                    "<project>/analysis/template_inheritance_plan.json (structured template)",
                ],
                "next_action": "author-pages-or-present-full-create-storyboard",
            },
            "import-sources": {
                "positionals": ["project", "source..."],
                "exclusive_options": ["--move", "--copy"],
                "outputs": ["<project>/sources/**", "<project>/analysis/**"],
                "next_action": "start-context",
            },
        }
    },
    "template-prepare": {
        "positionals": ["project", "uploaded-pptx"],
        "outputs": [
            "<project>/template_source/source.pptx",
            "<project>/template_source/import/**",
            "<project>/template_source/template_manifest.json",
            "<project>/templates/template_execution_manifest.json",
            "<project>/templates/layout_<layout-key>.svg",
            "<project>/analysis/template_profile_input.json",
            "<project>/analysis/template_brand_profile.json (builtin fast path)",
            "<project>/templates/design_spec.md (builtin fast path)",
        ],
        "next_action": "complete-template-profile-if-needed-then-complete-planning",
    },
    "template-profile": {
        "subcommands": {
            "prepare": {
                "positionals": ["project"],
                "outputs": [
                    "<project>/analysis/template_profile_input.json",
                    "<project>/analysis/template_brand_profile.json (builtin fast path)",
                    "<project>/templates/design_spec.md (builtin fast path)",
                ],
                "next_action": "complete-template-profile-if-needed",
            },
            "complete": {
                "positionals": ["project"],
                "required_options": {"--completion-json": "template-profile-completion"},
                "outputs": [
                    "<project>/analysis/template_brand_profile.json",
                    "<project>/templates/design_spec.md",
                ],
                "next_action": "complete-planning",
            },
        },
    },
    "template-frame-install": {
        "positionals": ["frame-pack", "project"],
        "outputs": [
            "<project>/analysis/template_frame_install_report.json",
            "<project>/template_source/template_manifest.json",
            "<project>/template_source/import/native_structure.json",
            "<project>/templates/frame_<role>.svg",
            "<project>/templates/layout_<layout-key>.svg",
            "<project>/analysis/template_brand_profile.json",
        ],
        "next_action": "complete-planning",
    },
    "template-fill": {
        "subcommands": {
            "analyze": {
                "positionals": ["source-pptx"],
                "required_options": {"--output": "slide-library-json"},
                "next_action": "scaffold-or-build-fill-plan",
            },
            "scaffold": {
                "positionals": ["slide-library-json"],
                "required_options": {"--output": "fill-plan-json"},
                "optional_options": ["--slides", "--include-empty"],
                "next_action": "fill-semantic-plan-then-check-plan",
            },
            "check-plan": {
                "positionals": ["slide-library-json", "fill-plan-json"],
                "optional_options": ["--output"],
                "next_action": "fix-errors-or-confirm-plan",
            },
            "apply": {
                "positionals": ["source-pptx", "fill-plan-json"],
                "required_options": {
                    "--catalyst-project": "project",
                    "--output": "project-export-pptx",
                },
                "optional_options": [
                    "--transition",
                    "--transition-duration",
                    "--force",
                ],
                "next_action": "revision-integrity",
            },
            "validate": {
                "positionals": ["project"],
                "next_action": "revision-integrity",
            },
        }
    },
    "workflow": {
        "positionals": ["project", "action", "candidate-id?"],
        "enums": {
            "action": [
                "status",
                "advance",
                "drive",
                "complete-context-plan",
                "complete-context-package",
                "complete-template-profile",
                "complete-template-style-fallback",
                "complete-planning",
                "complete-storyboard-approval",
                "complete-first-content-density-warning",
                "recover-deterministic",
                "recover-closeout-step",
                "research-main-completed",
                "research-main-failed",
                "candidate-ready",
                "complete-closeout-review",
                "repair-closeout-page",
                "resume-page-repair",
                "abort",
            ],
        },
        "state": "<project>/analysis/workflow_state.json",
        "max_candidate_slots_per_project": 6,
        "next_action": "read-command-response",
    },
    "workflow-timing": {
        "positionals": ["project", "route", "stage", "action"],
        "enums": {
            "route": ["create", "revision"],
            "action": ["start", "complete", "fail", "abort"],
        },
        "output": "<project>/analysis/workflow_timing.json",
    },
    "source-analysis-cache": {
        "positionals": ["action", "project", "project-local-source"],
        "enums": {"action": ["lookup", "store"]},
        "action_options": {
            "lookup": {"optional": ["--artifact"]},
            "store": {"required": {"--artifact": "one-or-more-project-relative-paths"}},
        },
        "next_actions": {
            "hit": "revision-manifest-gate",
            "miss": "analyze-source-once-then-store",
            "stored": "revision-manifest-gate",
        },
    },
    "revision-context": {
        "positionals": ["project"],
        "optional_options": ["--json"],
        "output": "<project>/analysis/revision-context/context.json",
        "next_action": "revision-workflow-advance",
    },
    "revision-workflow": {
        "positionals": ["action", "project", "source?"],
        "enums": {
            "action": ["bootstrap", "status", "advance", "drive", "finalize", "reopen"],
        },
        "action_options": {
            "bootstrap": ["--target-slide", "--route"],
            "reopen": ["--feedback", "--target-slide"],
        },
        "state": "<project>/analysis/revision_workflow_state.json",
        "next_action": "execute-exactly-the-returned-single-action",
    },
    "revision-manifest-gate": {
        "positionals": ["project"],
        "scaffold_options": {
            "--scaffold-source": "project-local-pptx",
            "--target-slide": "repeatable-positive-integer",
            "--route": [
                "template-fill",
                "clone-and-fill",
                "affected-page-regeneration",
            ],
        },
        "outputs": [
            "<project>/analysis/revision_manifest.json",
            "<project>/analysis/revision_manifest_report.json",
        ],
        "next_action": "execute-declared-revision-route",
    },
    "revision-apply": {
        "positionals": ["action", "project", "revision-apply-plan"],
        "enums": {"action": ["preflight", "apply"]},
        "plan_schema": "catalyst.ppt-revision-apply-plan.v1",
        "active_export": "<project>/analysis/revision_active_export.json",
        "next_action": "revision-integrity",
    },
    "revision-integrity": {
        "positionals": ["project", "project-local-output-pptx"],
        "optional_options": ["--output", "--json"],
        "output": "<project>/analysis/revision_integrity_report.json",
        "next_action": "revision-receipt-issue",
    },
    "revision-receipt": {
        "positionals": ["action", "project"],
        "enums": {"action": ["issue", "validate", "reopen"]},
        "action_options": {
            "issue": ["--integrity-report", "--qa-artifact"],
            "validate": [],
            "reopen": [],
        },
        "output": "<project>/analysis/revision_receipt.json",
        "next_actions": {
            "issue": "execution-gate",
            "validate": "deliver-if-passed",
            "reopen": "repair-then-reissue",
        },
    },
    "page-scaffold": {
        "positionals": ["project", "page"],
        "page_pattern": "P[0-9][0-9]",
        "required_options": ["--bundle", "--record-usage"],
        "output": "<project>/analysis/layout-geometry/<page>.scaffold.json",
        "next_action": "dispatch-or-author-page",
    },
    "author-page": {
        "positionals": ["project", "page", "action"],
        "enums": {
            "action": [
                "begin",
                "submit",
                "freeze",
                "review",
                "decide",
                "complete",
                "reopen",
                "restore",
            ]
        },
        "action_options": {
            "begin": ["--collaboration-fallback-reason"],
            "submit": ["--candidate-source"],
            "freeze": ["--candidate-source"],
            "decide": ["--decision", "--repair-reason"],
            "reopen": ["--cascade", "--repair-reason"],
        },
        "next_actions": {
            "begin": "author-then-submit",
            "submit": "model-visible-render-review",
            "freeze": "author-page-submit",
            "review": "author-page-decide",
            "decide": "next-page-or-bounded-repair",
            "complete": "next-page-or-closeout",
        },
    },
    "render-review-surface": {
        "positionals": ["project"],
        "required_options": {"--pages": "one-or-more-PNN"},
        "output": "<project>/analysis/renders/<page>.png",
        "next_action": "author-page-review",
    },
    "refinement-closeout": {
        "positionals": ["project"],
        "optional_options": ["--prepare-review"],
        "next_actions": {
            "review-ready": "model-visible-review-then-rerun",
            "passed": "deliver-receipt-bound-pptx",
        },
    },
}
DEPENDENCIES = {
    "core": {
        "pptx": "python-pptx",
        "xlsxwriter": "XlsxWriter",
        "PIL": "Pillow",
    },
    "optional": {
        "bs4": "beautifulsoup4",
        "ebooklib": "ebooklib",
        "fitz": "PyMuPDF",
        "mammoth": "mammoth",
        "markdownify": "markdownify",
        "nbconvert": "nbconvert",
        "numpy": "numpy",
        "openpyxl": "openpyxl",
        "requests": "requests",
    },
}
if LEGACY_ENGINE_ROOT.is_dir():
    DEPENDENCIES["optional"].update(
        {
            "flask": "flask",
            "google.genai": "google-genai",
        }
    )


_QUALIFICATION_OPERATORS = ("==", ">=", "<=", ">", "<")


def _numeric_release(version: str) -> tuple[int, ...] | None:
    parts = version.strip().split(".")
    if not parts or any(not part.isdigit() for part in parts):
        return None
    return tuple(int(part) for part in parts)


def _compare_releases(left: tuple[int, ...], right: tuple[int, ...]) -> int:
    width = max(len(left), len(right))
    normalized_left = left + (0,) * (width - len(left))
    normalized_right = right + (0,) * (width - len(right))
    return (normalized_left > normalized_right) - (normalized_left < normalized_right)


def version_satisfies_qualification(version: str, constraint: str) -> bool:
    """Evaluate the deterministic numeric subset used by core constraints.

    Fail closed for prereleases, local versions, unsupported operators, empty
    clauses, and malformed release numbers. Core packages publish ordinary
    dotted numeric releases, so accepting a broader PEP 440 surface here would
    add ambiguity without improving the production contract.
    """
    release = _numeric_release(version)
    if release is None:
        return False
    exact_release = _numeric_release(constraint)
    if exact_release is not None:
        return _compare_releases(release, exact_release) == 0
    clauses = [clause.strip() for clause in constraint.split(",")]
    if not clauses or any(not clause for clause in clauses):
        return False
    comparisons = {
        "==": lambda result: result == 0,
        ">=": lambda result: result >= 0,
        "<=": lambda result: result <= 0,
        ">": lambda result: result > 0,
        "<": lambda result: result < 0,
    }
    for clause in clauses:
        operator = next(
            (candidate for candidate in _QUALIFICATION_OPERATORS if clause.startswith(candidate)),
            None,
        )
        if operator is None:
            return False
        expected = _numeric_release(clause[len(operator) :])
        if expected is None or not comparisons[operator](_compare_releases(release, expected)):
            return False
    return True


def qualified_core_versions() -> dict[str, str]:
    path = ENGINE_ENVIRONMENT / "constraints-core-tested.txt"
    versions: dict[str, str] = {}
    if not path.is_file():
        return versions
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        split_at = min(
            (index for operator in _QUALIFICATION_OPERATORS if (index := line.find(operator)) > 0),
            default=-1,
        )
        if split_at < 1:
            continue
        distribution = line[:split_at].strip()
        constraint = line[split_at:].strip()
        if distribution and constraint:
            versions[distribution.casefold()] = constraint
    return versions


def officecli_render_smoke_test() -> dict[str, object]:
    """Load the canonical visual-review smoke probe without duplicating it."""
    module_path = STANDARD_ENGINE_SCRIPTS / "visual_review.py"
    spec = importlib.util.spec_from_file_location(
        "_catalyst_ppt_visual_review_doctor",
        module_path,
    )
    if spec is None or spec.loader is None:
        return {
            "status": "blocked",
            "officecli": None,
            "mode_order": [],
            "attempts": [],
            "error": f"cannot load canonical visual review module: {module_path}",
        }
    module = importlib.util.module_from_spec(spec)
    scripts_dir = str(STANDARD_ENGINE_SCRIPTS)
    original_sys_path = list(sys.path)
    try:
        sys.path.insert(0, scripts_dir)
        spec.loader.exec_module(module)
    finally:
        sys.path[:] = original_sys_path

    return module.officecli_render_smoke_test()


def print_help() -> None:
    print("Catalyst PPT Engine")
    print("Usage: catalyst_ppt_engine.py <command> [arguments...]\n")
    print("Commands:")
    for name in (*COMMANDS, *LOCAL_COMMANDS):
        print(f"  {name}")
    print("\nAll remaining arguments are forwarded to the selected deterministic tool.")
    print("Use --command-manifest for the machine-readable command inventory.")
    print("Use --doctor to check the current Python environment.")


def command_manifest() -> dict[str, object]:
    commands: list[dict[str, object]] = []
    for name, script_name in COMMANDS.items():
        commands.append(
            {
                "name": name,
                "kind": "skill-script",
                "script": (ENGINE_SCRIPTS / script_name)
                .relative_to(SKILL_ROOT)
                .as_posix(),
                "preflight": PREFLIGHT_GATES.get(name),
                "contract": COMMAND_CONTRACTS.get(name),
            }
        )
    for name, script in LOCAL_COMMANDS.items():
        commands.append(
            {
                "name": name,
                "kind": "skill-local",
                "script": script.relative_to(SKILL_ROOT).as_posix(),
                "preflight": PREFLIGHT_GATES.get(name),
                "contract": COMMAND_CONTRACTS.get(name),
            }
        )
    return {
        "schema": COMMAND_MANIFEST_SCHEMA,
        "command_count": len(commands),
        "commands": commands,
        "contract_policy": {
            "unknown_fields": "fail",
            "help_required_on_happy_path": False,
            "one_next_action": True,
        },
        "dependency_groups": DEPENDENCIES,
    }


def print_command_help(command: str, script: Path) -> None:
    """Print dependency-free router help before project preflight/imports."""
    print(f"Catalyst PPT Engine command: {command}")
    print(f"Usage: catalyst_ppt_engine.py {command} [arguments...]")
    print(f"Implementation: {script.relative_to(SKILL_ROOT).as_posix()}")
    gate = PREFLIGHT_GATES.get(command)
    if gate:
        print(f"Mandatory preflight: {gate}")
    print(
        "Run this command without --help to invoke the implementation-specific "
        "argument parser."
    )


def dependency_report() -> dict[str, object]:
    groups: dict[str, list[dict[str, object]]] = {}
    missing_core: list[str] = []
    missing_optional: list[str] = []
    qualification = qualified_core_versions()
    core_qualified = True
    for group, dependencies in DEPENDENCIES.items():
        items: list[dict[str, object]] = []
        for module, distribution in dependencies.items():
            try:
                available = importlib.util.find_spec(module) is not None
            except ModuleNotFoundError:
                # Dotted optional modules raise when their parent distribution is
                # absent in a clean Runtime. That is an ordinary optional-missing
                # result, not a failed environment diagnostic.
                available = False
            try:
                version = importlib.metadata.version(distribution) if available else None
            except importlib.metadata.PackageNotFoundError:
                version = None
            qualified_version = qualification.get(distribution.casefold())
            qualified = (
                group != "core"
                or (
                    version is not None
                    and qualified_version is not None
                    and version_satisfies_qualification(version, qualified_version)
                )
            )
            items.append(
                {
                    "module": module,
                    "distribution": distribution,
                    "available": available,
                    "version": version,
                    "qualified_version": qualified_version,
                    "qualified": qualified,
                }
            )
            if group == "core" and not qualified:
                core_qualified = False
            if not available:
                (missing_core if group == "core" else missing_optional).append(
                    distribution
                )
        groups[group] = items
    interpreter = interpreter_report()
    rendering = officecli_render_smoke_test()
    rendering_ready = rendering.get("status") == "passed"
    return {
        "schema": "catalyst.ppt-engine-environment-report.v1",
        # An unsupported interpreter blocks regardless of what is importable: the
        # qualified versions cannot be present on it, so a "passed" verdict here
        # would be describing an environment that cannot render a deck.
        "status": (
            "passed"
            if not missing_core and interpreter["supported"] and rendering_ready
            else "blocked"
        ),
        "interpreter": interpreter,
        "core_ready": not missing_core and rendering_ready,
        "core_qualified": not missing_core and core_qualified and rendering_ready,
        "optional_ready": not missing_optional,
        "missing_core": missing_core,
        "missing_optional": missing_optional,
        "dependency_groups": groups,
        "rendering": rendering,
        "requirements_file": (ENGINE_ENVIRONMENT / "requirements.txt")
        .relative_to(SKILL_ROOT)
        .as_posix(),
        "qualification_file": (ENGINE_ENVIRONMENT / "constraints-core-tested.txt")
        .relative_to(SKILL_ROOT)
        .as_posix(),
    }


def public_line(line: str) -> str:
    """Remove legacy implementation branding from user-visible CLI output."""
    return (
        line.replace("PPT Master", "Catalyst PPT Engine")
        .replace("PPT-Master", "Catalyst-PPT-Engine")
        .replace("ppt-master", "catalyst-ppt-engine")
    )


def prepare_project_bootstrap(
    command: str,
    forwarded: list[str],
    env: dict[str, str],
) -> int:
    """Run the single qualified Doctor check required by project bootstrap-create."""
    if command != "project" or forwarded[:1] != ["bootstrap-create"]:
        return 0
    report = dependency_report()
    qualified = (
        report.get("status") == "passed"
        and report.get("core_ready") is True
        and report.get("core_qualified") is True
    )
    if not qualified:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        print(
            "BLOCKED: project bootstrap-create requires a qualified core environment",
            file=sys.stderr,
        )
        return 1
    env[BOOTSTRAP_DOCTOR_ENV] = json.dumps(
        {
            "schema": report["schema"],
            "status": "passed",
            "core_ready": True,
            "core_qualified": True,
            "interpreter": report["interpreter"],
            "rendering": report.get("rendering"),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return 0


def run_preflight(
    command: str, forwarded: list[str], env: dict[str, str]
) -> tuple[int, list[str]]:
    gate_name = PREFLIGHT_GATES.get(command)
    project_arg: str | None = forwarded[0] if forwarded else None
    cleaned = list(forwarded)
    if command == "template-fill" and forwarded[:1] == ["apply"]:
        gate_name = "scale_readiness_gate.py"
        try:
            marker = cleaned.index("--catalyst-project")
            project_arg = cleaned[marker + 1]
        except (ValueError, IndexError):
            print(
                "template-fill apply requires --catalyst-project <project> for mandatory preflight",
                file=sys.stderr,
            )
            return 4, cleaned
        del cleaned[marker : marker + 2]
    if gate_name is None:
        return 0, cleaned
    if project_arg is None or project_arg.startswith("-"):
        print(
            f"{command} requires a project path so its mandatory preflight can run",
            file=sys.stderr,
        )
        return 4, cleaned
    project = Path(project_arg).resolve()
    if command in {"page-scaffold", "author-page", "template-fill"} and (
        project / "analysis" / "revision_manifest.json"
    ).is_file():
        gate_name = "revision_manifest_gate.py"
    gate = SKILL_ROOT / "scripts" / "validate" / gate_name
    result = PROCESS.run(
        [sys.executable, str(gate), str(project)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        category="validator",
        label=f"preflight-{gate_name}",
        receipt_dir=project / "analysis" / "process-timeouts",
    )
    if result.stdout:
        sys.stdout.write(public_line(result.stdout))
    if result.returncode != 0:
        print(
            f"BLOCKED: {command} cannot run until {gate_name} passes",
            file=sys.stderr,
        )
    return result.returncode, cleaned


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[1] in {"-h", "--help", "help"}:
        print_help()
        return 0

    if argv[1] == "--command-manifest":
        print(json.dumps(command_manifest(), ensure_ascii=False, indent=2))
        return 0
    if argv[1] == "--doctor":
        report = dependency_report()
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if report["status"] == "passed" else 1

    # Checked after --help/--doctor and before any command runs: help must stay
    # readable on any interpreter, --doctor exists precisely to report this, and
    # everything else would otherwise fail later inside a vendored tool as an
    # ImportError naming a package the user cannot install here.
    interpreter = interpreter_report()
    if not interpreter["supported"]:
        print(
            f"Catalyst PPT Engine requires Python {interpreter['minimum']} or newer; "
            f"this interpreter is {interpreter['version']} ({interpreter['executable']}).",
            file=sys.stderr,
        )
        print(str(interpreter["remedy"]), file=sys.stderr)
        return 4

    command = argv[1]
    script_name = COMMANDS.get(command)
    local_script = LOCAL_COMMANDS.get(command)
    if script_name is None and local_script is None:
        print(f"Unknown Catalyst PPT command: {command}", file=sys.stderr)
        print_help()
        return 2

    script = local_script or (ENGINE_SCRIPTS / str(script_name))
    if not script.is_file():
        print(f"Vendored engine tool is missing: {script}", file=sys.stderr)
        return 3

    if any(argument in {"-h", "--help", "help"} for argument in argv[2:]):
        print_command_help(command, script)
        return 0

    env = os.environ.copy()
    env["CATALYST_PPT_ENGINE_ROOT"] = str(ENGINE_ROOT)
    env["CATALYST_PPT_ENGINE_SCRIPTS_DIR"] = str(ENGINE_SCRIPTS)
    env["CATALYST_PPT_ENGINE_TEMPLATES_DIR"] = str(ENGINE_TEMPLATES)
    env["CATALYST_PPT_ENGINE_REFERENCES_DIR"] = str(ENGINE_REFERENCES)
    env["CATALYST_PPT_ENGINE_WORKFLOWS_DIR"] = str(ENGINE_WORKFLOWS)
    if prepare_project_bootstrap(command, argv[2:], env) != 0:
        return 1
    preflight, forwarded = run_preflight(command, argv[2:], env)
    if preflight != 0:
        return preflight
    receipt_dir: Path | None = None
    for value in forwarded:
        if value.startswith("-"):
            continue
        candidate = Path(value).expanduser().resolve()
        if candidate.is_dir() and (candidate / "analysis").is_dir():
            receipt_dir = candidate / "analysis" / "process-timeouts"
            break
    category = (
        "export"
        if command in {"refinement-closeout", "template-fill", "svg-to-pptx"}
        else "render"
        if command in {"visual-review", "render-slides", "page-render"}
        else "conversion"
        if command in {"source-to-md", "pptx-to-svg", "template-prepare"}
        else "validator"
    )
    try:
        process = PROCESS.run_streaming(
            [sys.executable, str(script), *forwarded],
            category=category,
            label=f"engine-{command}",
            receipt_dir=receipt_dir,
            env=env,
            on_line=lambda line: sys.stdout.write(public_line(line)),
        )
    except PROCESS.ProcessDeadlineExceeded as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        return 124
    return process.returncode


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
