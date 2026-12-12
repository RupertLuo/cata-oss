#!/usr/bin/env python3
"""Prepare one uploaded PPTX as the canonical project template workspace.

Boundary: deterministic PPT template orchestration. It composes existing import,
authoring-view, mirror materialization, and Layout-definition tools and writes
their canonical path manifest; it does not interpret template meaning, choose
layouts, author slide content, or access Catalyst runtime/product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


SCHEMA = "catalyst.template-prepare-report.v1"
MANIFEST_SCHEMA = "catalyst.template-source-manifest.v1"
TOOLS_DIR = Path(__file__).resolve().parent
SKILL_SCRIPTS = TOOLS_DIR.parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))
if str(SKILL_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SKILL_SCRIPTS))

import process_control as PROCESS  # noqa: E402
import template_profile_contract as TEMPLATE_PROFILE  # noqa: E402
IMPORT_SCRIPT = TOOLS_DIR / "pptx_template_import.py"
AUTHORING_VIEW_SCRIPT = TOOLS_DIR / "svg_authoring_view.py"
MATERIALIZE_SCRIPT = TOOLS_DIR / "mirror_template_materialize.py"
LAYOUT_DEFINITIONS_SCRIPT = (
    SKILL_SCRIPTS / "render" / "materialize_layout_definitions.py"
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_object(path: Path) -> dict[str, object]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def write_json_atomic(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def run_step(label: str, command: list[str]) -> str:
    process = PROCESS.run(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        category="conversion",
        label=f"template-prepare-{label}",
    )
    if process.returncode != 0:
        raise RuntimeError(f"{label} failed: {process.stdout[-3000:]}")
    return process.stdout


def prototype_rows(execution_manifest: dict[str, object]) -> list[dict[str, object]]:
    rows = execution_manifest.get("templates")
    if not isinstance(rows, list):
        raise ValueError("template execution manifest has no templates array")
    prototypes: list[dict[str, object]] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        prototype = item.get("prototype")
        if not isinstance(prototype, str):
            continue
        stem = Path(prototype).stem
        match = re.match(r"^0*(\d+)[_-]", stem)
        page_type = item.get("page_type")
        layout = item.get("layout")
        if match is None and not (
            page_type == "layout-definition"
            and isinstance(layout, str)
            and bool(layout.strip())
        ):
            continue
        row: dict[str, object] = {
            "id": stem,
            "kind": "source-slide" if match is not None else "layout-definition",
            "prototype": f"../templates/{prototype}",
            "page_type": page_type,
            "master": item.get("master"),
            "layout": layout,
        }
        if match is not None:
            row["source_slide"] = int(match.group(1))
        prototypes.append(row)
    if not prototypes:
        raise ValueError(
            "template execution manifest has no source-slide or Layout-definition prototypes"
        )
    identifiers = [str(item["id"]) for item in prototypes]
    if len(identifiers) != len(set(identifiers)):
        raise ValueError("template execution manifest has duplicate prototype ids")
    return prototypes


def build_canonical_manifest(project: Path, source_pptx: Path) -> dict[str, object]:
    template_source = project / "template_source"
    import_workspace = template_source / "import"
    execution_manifest_path = project / "templates" / "template_execution_manifest.json"
    execution_manifest = read_object(execution_manifest_path)
    native_structure = import_workspace / "native_structure.json"
    if not native_structure.is_file():
        raise FileNotFoundError(f"native structure is missing: {native_structure}")
    return {
        "schema": MANIFEST_SCHEMA,
        "source_pptx": source_pptx.name,
        "source_pptx_sha256": sha256(source_pptx),
        "import_workspace": "import",
        "native_structure": "import/native_structure.json",
        "structured_workspace": "..",
        "template_graph_policy": "preserve-complete",
        "template_execution_manifest": "../templates/template_execution_manifest.json",
        "prototypes": prototype_rows(execution_manifest),
    }


def snapshot_files(project: Path) -> set[Path]:
    return {path.resolve() for path in project.rglob("*") if path.is_file()}


def remove_new_files(project: Path, before: set[Path]) -> None:
    for path in sorted(
        (item for item in project.rglob("*") if item.is_file()),
        key=lambda item: len(item.parts),
        reverse=True,
    ):
        if path.resolve() not in before:
            path.unlink(missing_ok=True)
    for path in sorted(
        (item for item in project.rglob("*") if item.is_dir()),
        key=lambda item: len(item.parts),
        reverse=True,
    ):
        try:
            path.rmdir()
        except OSError:
            pass


def prepare(project: Path, uploaded_pptx: Path) -> dict[str, object]:
    project = project.resolve()
    uploaded_pptx = uploaded_pptx.resolve()
    if not project.is_dir():
        raise FileNotFoundError(f"project does not exist: {project}")
    if not uploaded_pptx.is_file() or uploaded_pptx.suffix.casefold() != ".pptx":
        raise ValueError(f"uploaded template must be a PPTX file: {uploaded_pptx}")
    template_source = project / "template_source"
    if template_source.exists() and any(template_source.iterdir()):
        raise RuntimeError(
            "template_source is already populated; template preparation is single-run"
        )

    before = snapshot_files(project)
    canonical_source = template_source / "source.pptx"
    import_workspace = template_source / "import"
    authoring_workspace = import_workspace / "authoring-svg"
    try:
        template_source.mkdir(parents=True, exist_ok=True)
        shutil.copy2(uploaded_pptx, canonical_source)
        # The mirror materializer intentionally rejects overlapping input/output
        # roots. Import outside the project, materialize from that immutable
        # staging workspace, then publish the import facts into template_source.
        with tempfile.TemporaryDirectory(prefix="catalyst-template-import-") as raw:
            staged_import = Path(raw) / "import"
            staged_authoring = staged_import / "authoring-svg"
            run_step(
                "template import",
                [
                    sys.executable,
                    str(IMPORT_SCRIPT),
                    str(canonical_source),
                    "-o",
                    str(staged_import),
                    "--inheritance-mode",
                    "both",
                ],
            )
            run_step(
                "template authoring view",
                [
                    sys.executable,
                    str(AUTHORING_VIEW_SCRIPT),
                    str(staged_import / "svg"),
                    "-o",
                    str(staged_authoring),
                    "--projection-kind",
                    "layered",
                ],
            )
            run_step(
                "template materialization",
                [
                    sys.executable,
                    str(MATERIALIZE_SCRIPT),
                    str(staged_import),
                    str(project),
                ],
            )
            shutil.move(str(staged_import), str(import_workspace))
        # Publish the same canonical manifest twice inside this transaction: the
        # first copy lets the existing Layout-definition tool resolve the import
        # workspace, and the final copy incorporates its canonical Layout rows.
        manifest = build_canonical_manifest(project, canonical_source)
        manifest_path = template_source / "template_manifest.json"
        write_json_atomic(manifest_path, manifest)
        run_step(
            "template Layout definitions",
            [sys.executable, str(LAYOUT_DEFINITIONS_SCRIPT), str(project)],
        )
        write_json_atomic(
            manifest_path,
            build_canonical_manifest(project, canonical_source),
        )
        profile_report = TEMPLATE_PROFILE.prepare_profile(project)
    except Exception:
        remove_new_files(project, before)
        raise

    profile_ready = profile_report.get("status") == "completed-from-builtin-profile"
    return {
        "schema": SCHEMA,
        "status": "prepared",
        "project": str(project),
        "source_pptx": str(canonical_source),
        "source_pptx_sha256": sha256(canonical_source),
        "import_workspace": str(import_workspace),
        "authoring_workspace": str(authoring_workspace),
        "template_execution_manifest": str(
            project / "templates" / "template_execution_manifest.json"
        ),
        "template_manifest": str(template_source / "template_manifest.json"),
        "template_profile": profile_report,
        "next_action": (
            "complete-planning"
            if profile_ready
            else "complete-template-profile-then-complete-planning"
        ),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Prepare one uploaded PPTX as a canonical Catalyst project template."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("uploaded_pptx", type=Path)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    project = args.project.resolve()
    try:
        result = prepare(project, args.uploaded_pptx)
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        result = {
            "schema": SCHEMA,
            "status": "failed",
            "project": str(project),
            "issues": [str(exc)],
            "error": str(exc),
        }
    if project.is_dir():
        write_json_atomic(project / "analysis/template_prepare_report.json", result)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] == "prepared" else 1


if __name__ == "__main__":
    raise SystemExit(main())
