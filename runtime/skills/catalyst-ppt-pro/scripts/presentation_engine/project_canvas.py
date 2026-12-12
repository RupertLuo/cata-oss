#!/usr/bin/env python3
# Boundary: deterministic PPT Pro project-canvas resolution; reads task-local contracts only, never product state or model output.
"""Resolve one authoritative canvas for a PPT Pro project.

Boundary: deterministic task-local Skill runtime. A selected Frame Pack owns the
native canvas; registered project formats are fallback defaults only. This
module reads no user-level registry, calls no model or service, and writes no
artifacts.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re
from typing import Any

from config import CANVAS_FORMATS
from pptx_to_svg.emu_units import format_canvas_px_from_emu


FRAME_PACK_SCHEMA = "catalyst.ppt-template-frame-pack.v1"


@dataclass(frozen=True)
class ProjectCanvas:
    """One project canvas with integer raster bounds and exact PPTX size."""

    width: int
    height: int
    name: str
    source: str
    format_key: str | None = None
    width_emu: int | None = None
    height_emu: int | None = None

    @property
    def width_token(self) -> str:
        if self.width_emu is not None:
            return format_canvas_px_from_emu(self.width_emu)
        return str(self.width)

    @property
    def height_token(self) -> str:
        if self.height_emu is not None:
            return format_canvas_px_from_emu(self.height_emu)
        return str(self.height)

    @property
    def dimensions(self) -> str:
        return f"{self.width_token}×{self.height_token}"

    @property
    def viewbox(self) -> str:
        return f"0 0 {self.width_token} {self.height_token}"

    @property
    def format_label(self) -> str:
        if self.format_key is not None:
            return self.name
        return f"{self.name} ({self.dimensions})"


def _read_object(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"cannot read project canvas authority {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ValueError(f"project canvas authority must be a JSON object: {path}")
    return value


def _registered_canvas(format_key: str) -> ProjectCanvas:
    canvas = CANVAS_FORMATS.get(format_key)
    if not isinstance(canvas, dict):
        available = ", ".join(sorted(CANVAS_FORMATS))
        raise ValueError(
            f"unsupported fallback canvas format {format_key!r}; available: {available}"
        )
    return ProjectCanvas(
        width=int(canvas["width"]),
        height=int(canvas["height"]),
        name=str(canvas["name"]),
        source=f"registered-format:{format_key}",
        format_key=format_key,
    )


def _frame_pack_canvas(path: Path, *, source: str) -> ProjectCanvas:
    manifest = _read_object(path)
    if manifest.get("schema") != FRAME_PACK_SCHEMA:
        raise ValueError(f"selected Frame Pack has an unsupported schema: {path}")
    slide_size = manifest.get("slide_size")
    if not isinstance(slide_size, dict):
        raise ValueError(f"selected Frame Pack has no slide_size: {path}")
    width = slide_size.get("width_px")
    height = slide_size.get("height_px")
    if (
        not isinstance(width, int)
        or isinstance(width, bool)
        or width <= 0
        or not isinstance(height, int)
        or isinstance(height, bool)
        or height <= 0
    ):
        raise ValueError(f"selected Frame Pack has an invalid slide_size: {path}")
    width_emu, height_emu = _frame_pack_slide_size_emu(path, manifest)
    for format_key, canvas in CANVAS_FORMATS.items():
        if int(canvas["width"]) == width and int(canvas["height"]) == height:
            return ProjectCanvas(
                width=width,
                height=height,
                name=str(canvas["name"]),
                source=source,
                format_key=format_key,
                width_emu=width_emu,
                height_emu=height_emu,
            )
    return ProjectCanvas(
        width=width,
        height=height,
        name="Template native",
        source=source,
        width_emu=width_emu,
        height_emu=height_emu,
    )


def _frame_pack_slide_size_emu(
    manifest_path: Path,
    manifest: dict[str, Any],
) -> tuple[int | None, int | None]:
    """Read exact slide dimensions from the pack's canonical native graph."""
    pack_root = manifest_path.parent.resolve()
    candidates: list[Path] = []
    relative_value = manifest.get("native_structure")
    if isinstance(relative_value, str) and relative_value.strip():
        relative = Path(relative_value)
        if not relative.is_absolute() and ".." not in relative.parts:
            candidate = (pack_root / relative).resolve()
            if candidate.is_relative_to(pack_root):
                candidates.append(candidate)
    installed_candidate = pack_root / "import" / "native_structure.json"
    if installed_candidate not in candidates:
        candidates.append(installed_candidate)

    native_path = next((candidate for candidate in candidates if candidate.is_file()), None)
    if native_path is None:
        return None, None
    native = _read_object(native_path)
    source = native.get("source")
    pack_source = manifest.get("source_pptx")
    if (
        not isinstance(source, dict)
        or not isinstance(pack_source, dict)
        or source.get("sha256") != pack_source.get("sha256")
    ):
        raise ValueError("Frame Pack native structure identity does not match the manifest")
    slide_size = native.get("slideSize")
    width_emu = slide_size.get("width_emu") if isinstance(slide_size, dict) else None
    height_emu = slide_size.get("height_emu") if isinstance(slide_size, dict) else None
    if (
        not isinstance(width_emu, int)
        or isinstance(width_emu, bool)
        or width_emu <= 0
        or not isinstance(height_emu, int)
        or isinstance(height_emu, bool)
        or height_emu <= 0
    ):
        raise ValueError("Frame Pack native structure has an invalid exact slide size")
    return width_emu, height_emu


def _task_frame_pack(project_or_workspace: Path) -> Path | None:
    workspace = (
        project_or_workspace
        if (project_or_workspace / "ppt-pro-inputs").is_dir()
        else project_or_workspace.parent
    ).resolve()
    manifest_path = workspace / "ppt-pro-inputs" / "manifest.json"
    if not manifest_path.is_file():
        return None
    manifest = _read_object(manifest_path)
    rows = manifest.get("inputs")
    template_rows = [
        item
        for item in (rows if isinstance(rows, list) else [])
        if isinstance(item, dict) and item.get("role") == "template"
    ]
    if not template_rows:
        return None
    if len(template_rows) != 1:
        raise ValueError("task input manifest must declare at most one selected template")
    relative_value = template_rows[0].get("relativePath")
    if not isinstance(relative_value, str) or not relative_value.strip():
        raise ValueError("selected template input has no relativePath")
    relative = Path(relative_value)
    if relative.is_absolute() or relative.name != "frame-pack.json":
        return None
    path = (workspace / relative).resolve()
    try:
        path.relative_to(workspace)
    except ValueError as exc:
        raise ValueError("selected Frame Pack path escapes the task workspace") from exc
    if not path.is_file():
        raise ValueError(f"selected Frame Pack is missing: {path}")
    pack = _read_object(path)
    source = pack.get("source_pptx")
    source_hash = source.get("sha256") if isinstance(source, dict) else None
    identity = template_rows[0].get("framePackIdentity")
    if not isinstance(identity, dict) or (
        identity.get("sourceSha256") != source_hash
        or identity.get("compilerVersion") != pack.get("compiler_version")
    ):
        raise ValueError("selected Frame Pack identity does not match the task input")
    return path


def _format_from_project_name(project: Path) -> str | None:
    name = project.name.casefold()
    for format_key in sorted(CANVAS_FORMATS, key=len, reverse=True):
        if re.search(rf"_{re.escape(format_key)}(?:_\d{{8}})?$", name):
            return format_key
    return None


def resolve_project_canvas(
    project_or_workspace: str | Path,
    *,
    fallback_format: str | None = None,
) -> ProjectCanvas:
    """Resolve Frame Pack canvas first, then the registered fallback format."""
    root = Path(project_or_workspace).resolve()
    installed = root / "template_source" / "frame-pack.json"
    if installed.is_file():
        return _frame_pack_canvas(installed, source="installed-frame-pack")
    task_pack = _task_frame_pack(root)
    if task_pack is not None:
        return _frame_pack_canvas(task_pack, source="task-frame-pack")
    format_key = fallback_format or _format_from_project_name(root) or "ppt169"
    return _registered_canvas(format_key)
