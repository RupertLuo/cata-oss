"""Boundary: shared deterministic PPT Pro typography thresholds; owns no content or workflow state."""

from __future__ import annotations

import sys


MIN_TITLE_PX = 28.0
TARGET_TITLE_PX = 34.0
MIN_BODY_MEDIAN_PX = 12.5
TARGET_BODY_MEDIAN_PX = 13.0
DEFAULT_LATIN_FONT = "Arial"
DEFAULT_MACOS_EAST_ASIAN_FONT = "Kaiti SC"
DEFAULT_WINDOWS_EAST_ASIAN_FONT = "KaiTi"
DEFAULT_SVG_FONT_STACK = 'Arial, "Kaiti SC", STKaiti, KaiTi'


def default_east_asian_font(platform: str | None = None) -> str:
    """Return the native PowerPoint Kaiti face for the current desktop OS."""
    target = sys.platform if platform is None else platform
    return (
        DEFAULT_MACOS_EAST_ASIAN_FONT
        if target == "darwin"
        else DEFAULT_WINDOWS_EAST_ASIAN_FONT
    )


def author_title_minimum(locked_title_px: float) -> float:
    """Apply both the project ramp and the production export floor."""
    return max(MIN_TITLE_PX, locked_title_px * 0.8)


def author_body_median_minimum(locked_body_px: float) -> float:
    """Apply both the project ramp and the production export floor."""
    return max(MIN_BODY_MEDIAN_PX, locked_body_px * 0.8)
