#!/usr/bin/env python3
"""Regression tests for editable native line export.

Boundary: source-only private Skill regression test. It verifies deterministic
SVG-to-DrawingML line geometry and owns no Catalyst runtime or presentation content.
"""

from __future__ import annotations

from pathlib import Path
import sys
import unittest
from xml.etree import ElementTree as ET


ENGINE_ROOT = (
    Path(__file__).resolve().parents[3]
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

from svg_to_pptx.drawingml.context import ConvertContext  # noqa: E402
from svg_to_pptx.drawingml.elements import convert_line, convert_path  # noqa: E402


SVG_NS = "http://www.w3.org/2000/svg"


def line_element(x1: int, y1: int, x2: int, y2: int) -> ET.Element:
    return ET.fromstring(
        f'<line xmlns="{SVG_NS}" x1="{x1}" y1="{y1}" '
        f'x2="{x2}" y2="{y2}" stroke="#123456"/>'
    )


class NativeLineExportTests(unittest.TestCase):
    def test_open_multi_subpath_with_stroke_does_not_gain_black_fill(self) -> None:
        element = ET.fromstring(
            f'<path xmlns="{SVG_NS}" '
            'd="M-164 0 L-52 0 M52 0 L164 0 '
            'M0 -164 L0 -52 M0 52 L0 164" '
            'stroke="#123456" stroke-width="2"/>'
        )
        result = convert_path(element, ConvertContext())
        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn('<a:noFill/>', result.xml)
        self.assertNotIn('<a:solidFill><a:srgbClr val="000000"', result.xml)

    def test_explicit_fill_on_open_path_remains_authoritative(self) -> None:
        element = ET.fromstring(
            f'<path xmlns="{SVG_NS}" d="M0 0 L100 0 L50 100" '
            'fill="#ABCDEF" stroke="#123456"/>'
        )
        result = convert_path(element, ConvertContext())
        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn('val="ABCDEF"', result.xml)

    def test_plain_diagonal_line_uses_native_preset(self) -> None:
        result = convert_line(line_element(10, 20, 110, 120), ConvertContext())
        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn('<a:prstGeom prst="line">', result.xml)
        self.assertNotIn("<a:custGeom>", result.xml)

    def test_horizontal_and_vertical_lines_keep_nonzero_extents(self) -> None:
        horizontal = convert_line(line_element(10, 20, 110, 20), ConvertContext())
        vertical = convert_line(line_element(10, 20, 10, 120), ConvertContext())
        self.assertIsNotNone(horizontal)
        self.assertIsNotNone(vertical)
        assert horizontal is not None and vertical is not None
        self.assertIn('cy="1"', horizontal.xml)
        self.assertIn('cx="1"', vertical.xml)
        self.assertNotIn("<a:custGeom>", horizontal.xml + vertical.xml)

    def test_reversed_diagonal_preserves_direction_with_flips(self) -> None:
        result = convert_line(line_element(110, 120, 10, 20), ConvertContext())
        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn('flipH="1"', result.xml)
        self.assertIn('flipV="1"', result.xml)


if __name__ == "__main__":
    unittest.main()
