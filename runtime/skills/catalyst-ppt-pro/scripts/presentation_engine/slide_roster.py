#!/usr/bin/env python3
"""
Boundary: frozen deterministic slide-roster helper. It orders local SVG
filenames and must not own presentation content, Catalyst runtime behavior,
storage, protocols, or model routing.

Orders slide SVG filenames by numeric segments for consistent page rosters.
"""

from __future__ import annotations

import re
from pathlib import Path


_NUMBER_RE = re.compile(r"(\d+)")


def _slide_filename_sort_key(
    path: Path,
) -> tuple[tuple[tuple[int, int | str], ...], str]:
    """Order numeric filename segments by value, then break ties by name."""
    name = path.name
    folded = name.casefold()
    segments = tuple(
        (0, int(segment)) if segment.isdigit() else (1, segment)
        for segment in _NUMBER_RE.split(folded)
    )
    return segments, name


def discover_slide_svgs(directory: Path) -> list[Path]:
    """Return direct child SVG files in numeric filename order."""
    return sorted(
        directory.glob("*.svg"),
        key=_slide_filename_sort_key,
    )
