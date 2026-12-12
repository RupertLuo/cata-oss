#!/usr/bin/env python3
"""Resolve the portable Catalyst PPT engine layout.

Boundary: standalone Skill path configuration. It maps explicit engine
environment variables to deterministic tool and resource directories; it must
not detect, import, or fall back to a legacy runtime layout.
"""

from __future__ import annotations

from dataclasses import dataclass
import os
from pathlib import Path
from typing import Mapping


ENGINE_ENV_KEYS = {
    "root": "CATALYST_PPT_ENGINE_ROOT",
    "scripts": "CATALYST_PPT_ENGINE_SCRIPTS_DIR",
    "templates": "CATALYST_PPT_ENGINE_TEMPLATES_DIR",
    "references": "CATALYST_PPT_ENGINE_REFERENCES_DIR",
    "workflows": "CATALYST_PPT_ENGINE_WORKFLOWS_DIR",
}


@dataclass(frozen=True)
class EnginePaths:
    """The resolved deterministic-tool paths for one Skill installation."""

    root: Path
    scripts: Path
    templates: Path
    references: Path
    workflows: Path
    environment: Path


def _path(value: str | None, default: Path) -> Path:
    return Path(value).expanduser().resolve() if value else default.resolve()


def resolve_engine_paths(skill_root: Path) -> EnginePaths:
    """Resolve standard paths, honoring only explicitly supplied overrides."""
    skill_root = skill_root.resolve()
    root = _path(os.environ.get(ENGINE_ENV_KEYS["root"]), skill_root)
    standard_layout = root == skill_root
    scripts_default = (
        skill_root / "scripts" / "presentation_engine"
        if standard_layout
        else root / "scripts"
    )
    templates_default = (
        skill_root / "assets" / "presentation-engine" / "templates"
        if standard_layout
        else root / "templates"
    )
    references_default = (
        skill_root / "references" / "presentation-engine"
        if standard_layout
        else root / "references"
    )
    workflows_default = (
        skill_root / "references" / "presentation-engine" / "workflows"
        if standard_layout
        else root / "workflows"
    )
    environment = (
        skill_root / "assets" / "presentation-engine" / "environment"
        if standard_layout
        else root
    )
    return EnginePaths(
        root=root,
        scripts=_path(os.environ.get(ENGINE_ENV_KEYS["scripts"]), scripts_default),
        templates=_path(
            os.environ.get(ENGINE_ENV_KEYS["templates"]), templates_default
        ),
        references=_path(
            os.environ.get(ENGINE_ENV_KEYS["references"]), references_default
        ),
        workflows=_path(
            os.environ.get(ENGINE_ENV_KEYS["workflows"]), workflows_default
        ),
        environment=environment.resolve(),
    )


def engine_environment(
    paths: EnginePaths, source: Mapping[str, str] | None = None
) -> dict[str, str]:
    """Return an environment that makes child engine tools use these paths."""
    environment = dict(os.environ if source is None else source)
    environment.update(
        {
            ENGINE_ENV_KEYS["root"]: str(paths.root),
            ENGINE_ENV_KEYS["scripts"]: str(paths.scripts),
            ENGINE_ENV_KEYS["templates"]: str(paths.templates),
            ENGINE_ENV_KEYS["references"]: str(paths.references),
            ENGINE_ENV_KEYS["workflows"]: str(paths.workflows),
        }
    )
    return environment
