#!/usr/bin/env python3
"""Validate the portable Catalyst PPT Pro payload.

Boundary: standalone Skill validation. This gate performs read-only structure,
identity, resource, and host-capability checks; it does not register or install.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re


FORBIDDEN_ROOT_ENTRIES = {
    "ROADMAP.md",
    "evals",
    "release-candidate.json",
    "runtime",
    "templates",
    "tests",
}
FORBIDDEN_NAMES = {
    ".DS_Store",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
}
FORBIDDEN_SUFFIXES = {".pyc", ".pyo"}
FORBIDDEN_HOST_PATHS = {
    "scripts/presentation_engine/confirm_ui",
    "scripts/presentation_engine/image_backends",
    "scripts/presentation_engine/image_sources",
    "scripts/presentation_engine/svg_editor",
    "scripts/presentation_engine/tts_backends",
    "scripts/presentation_engine/image_gen.py",
    "scripts/presentation_engine/image_search.py",
    "scripts/presentation_engine/notes_to_audio.py",
    "scripts/presentation_engine/source_to_md/web_to_md.py",
}
REQUIRED_PATHS = {
    "SKILL.md",
    "scripts/render/catalyst_ppt_engine.py",
    "scripts/presentation_engine/svg_to_pptx.py",
    "scripts/presentation_engine/svg_to_pptx/drawingml/converter.py",
    "scripts/presentation_engine/pptx_to_svg.py",
    "scripts/presentation_engine/template_fill_pptx.py",
    "scripts/presentation_engine/pptx_template_import.py",
    "scripts/presentation_engine/source_to_md.py",
    "scripts/presentation_engine/finalize_svg.py",
    "assets/templates/finance-defaults.json",
    "assets/presentation-engine/templates/icons",
    "assets/presentation-engine/environment/requirements.txt",
    "assets/presentation-engine/environment/constraints-core-tested.txt",
    "assets/licenses/THIRD_PARTY_NOTICES.md",
    "references/generation-main-chain.md",
    "references/presentation-engine/shared-standards.md",
}
FROZEN_REFERENCE_MARKER = "Standard-Package-Frozen-Reference: non-executable"
RELATIVE_PYTHON_COMMAND = re.compile(
    r"(?<![\w/])python(?:3)?\s+scripts/[A-Za-z0-9_./-]+\.py"
)


def frontmatter_name(path: Path) -> str | None:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        return None
    end = text.find("\n---\n", 4)
    if end < 0:
        return None
    for line in text[4:end].splitlines():
        key, separator, value = line.partition(":")
        if separator and key.strip() == "name":
            return value.strip().strip("\"'")
    return None


def payload_summary(root: Path) -> dict[str, object]:
    digest = hashlib.sha256()
    file_count = 0
    logical_bytes = 0
    for path in sorted(root.rglob("*"), key=lambda item: item.relative_to(root).as_posix()):
        relative = path.relative_to(root).as_posix()
        if path.is_dir():
            digest.update(f"D\0{relative}\n".encode())
        elif path.is_file():
            data = path.read_bytes()
            file_count += 1
            logical_bytes += len(data)
            digest.update(
                f"F\0{relative}\0{len(data)}\0{hashlib.sha256(data).hexdigest()}\n".encode()
            )
    return {
        "algorithm": "sha256-tree-v1",
        "sha256": digest.hexdigest(),
        "file_count": file_count,
        "logical_bytes": logical_bytes,
    }


def validate(root: Path) -> dict[str, object]:
    failures: list[str] = []
    findings: list[str] = []
    if not root.is_dir():
        failures.append(f"standard Skill directory is missing: {root}")
        return {"schema": "catalyst.standard-skill-gate.v1", "status": "failed", "failures": failures}

    actual_root = {path.name for path in root.iterdir()}
    forbidden_root = sorted(actual_root & FORBIDDEN_ROOT_ENTRIES)
    failures.extend(
        f"development-only root entry is forbidden: {entry}"
        for entry in forbidden_root
    )
    for directory in ("scripts", "references", "assets"):
        if not (root / directory).is_dir():
            failures.append(f"required directory is missing: {directory}")
    if (root / "SKILL.md").is_file():
        name = frontmatter_name(root / "SKILL.md")
        if name != "catalyst-ppt-pro":
            failures.append(f"invalid Skill frontmatter name: {name!r}")
        skill_text = (root / "SKILL.md").read_text(encoding="utf-8")
        for forbidden_text in (
            "runtime/presentation_engine/",
            "private_skills.materialize_script",
            "returned absolute `entrypoint`",
            "release-candidate.json",
        ):
            if forbidden_text in skill_text:
                failures.append(f"SKILL.md retains non-standard release path: {forbidden_text}")
        if "<skill-dir>" not in skill_text:
            failures.append("SKILL.md does not define cwd-independent <skill-dir> execution")

    relative_command_docs: list[str] = []
    for path in root.rglob("*.md"):
        if RELATIVE_PYTHON_COMMAND.search(path.read_text(encoding="utf-8")):
            relative_command_docs.append(path.relative_to(root).as_posix())
    if relative_command_docs:
        failures.append(
            "repository-relative Python commands remain in documentation: "
            + ", ".join(sorted(relative_command_docs))
        )

    frozen_reference_root = root / "references/presentation-engine"
    unmarked_frozen_references: list[str] = []
    if frozen_reference_root.is_dir():
        for path in frozen_reference_root.rglob("*.md"):
            if FROZEN_REFERENCE_MARKER not in path.read_text(encoding="utf-8"):
                unmarked_frozen_references.append(path.relative_to(root).as_posix())
    if unmarked_frozen_references:
        failures.append(
            "frozen reference lacks non-executable boundary: "
            + ", ".join(sorted(unmarked_frozen_references))
        )

    main_chain_path = root / "references/generation-main-chain.md"
    if main_chain_path.is_file():
        main_chain = main_chain_path.read_text(encoding="utf-8")
        if "启动 `live-preview`" in main_chain:
            failures.append("generation main chain still requires excluded live-preview")
        if "references/strategist-contract.md" not in main_chain:
            failures.append("generation main chain lacks the standard Strategist contract")
        if "references/presentation-engine/strategist.md" in main_chain:
            failures.append("generation main chain still executes the frozen Strategist reference")

    for path in root.rglob("*"):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            failures.append(f"symbolic links are not allowed: {relative}")
        if any(part in FORBIDDEN_NAMES for part in path.relative_to(root).parts):
            findings.append(relative)
        if path.is_file() and path.suffix.lower() in FORBIDDEN_SUFFIXES:
            findings.append(relative)
    failures.extend(f"disposable artifact is forbidden: {item}" for item in sorted(set(findings)))

    for relative in sorted(REQUIRED_PATHS):
        if not (root / relative).exists():
            failures.append(f"required standard Skill path is missing: {relative}")
    for relative in sorted(FORBIDDEN_HOST_PATHS):
        if (root / relative).exists():
            failures.append(f"host capability must not be bundled: {relative}")
    requirements_path = root / "assets/presentation-engine/environment/requirements.txt"
    if requirements_path.is_file():
        requirements = requirements_path.read_text(encoding="utf-8").casefold()
        for host_dependency in ("edge-tts", "google-genai", "flask"):
            if host_dependency in requirements:
                failures.append(
                    f"host-only dependency remains in standard requirements: {host_dependency}"
                )

    leaked_absolute_paths: list[str] = []
    development_root = "/Users/" + "wright/Documents/Catalyst/catalyst-ppt-pro"
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in {".md", ".py", ".json", ".yaml", ".yml"}:
            continue
        try:
            if development_root in path.read_text(encoding="utf-8"):
                leaked_absolute_paths.append(path.relative_to(root).as_posix())
        except UnicodeDecodeError:
            continue
    if leaked_absolute_paths:
        failures.append("development absolute paths leaked into package: " + ", ".join(leaked_absolute_paths))

    return {
        "schema": "catalyst.standard-skill-gate.v1",
        "status": "passed" if not failures else "failed",
        "root": str(root),
        "root_entries": sorted(actual_root),
        "payload": payload_summary(root),
        "host_capabilities_excluded": sorted(FORBIDDEN_HOST_PATHS),
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    report = validate(args.root.resolve())
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Standard Skill gate: {report['status']}")
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
