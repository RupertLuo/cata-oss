#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies deterministic
picture-effect, radial-focus, and chart-recall contracts and must not own
Catalyst product runtime, protocols, storage, presentation content, or model
behavior.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from xml.etree import ElementTree as ET


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

import chart_recall  # noqa: E402
from pptx_to_svg.effect_to_svg import convert_effects  # noqa: E402
from pptx_to_svg.fill_to_svg import resolve_fill  # noqa: E402
from svg_to_pptx.drawingml.context import ConvertContext  # noqa: E402
from svg_to_pptx.drawingml.elements import convert_image  # noqa: E402
from svg_to_pptx.drawingml.styles import build_gradient_fill  # noqa: E402
from svg_to_pptx.drawingml.utils import (  # noqa: E402
    is_picture_effect_carrier,
    project_gradient_errors,
)


SVG_NS = "http://www.w3.org/2000/svg"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"


class PictureEffectTests(unittest.TestCase):
    def test_cropped_svg_image_exports_one_native_picture_with_shadow(self) -> None:
        filter_elem = ET.fromstring(
            f'''<filter xmlns="{SVG_NS}" id="fx1">
            <feDropShadow dx="4" dy="5" stdDeviation="3"
              flood-color="#000000" flood-opacity="0.4"/>
            </filter>'''
        )
        image = ET.fromstring(
            f'''<image xmlns="{SVG_NS}" x="0" y="0" width="200" height="100"
              preserveAspectRatio="xMidYMid slice" filter="url(#fx1)"
              href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="/>'''
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            context = ConvertContext(
                defs={"fx1": filter_elem},
                svg_dir=Path(temporary_directory),
                image_optimize=False,
            )
            result = convert_image(image, context)
        self.assertIsNotNone(result)
        assert result is not None
        self.assertEqual(1, result.xml.count("<p:pic>"))
        self.assertIn("<a:srcRect", result.xml)
        self.assertIn("<a:outerShdw", result.xml)
        self.assertNotIn("<p:grpSp>", result.xml)

    def test_exact_clipped_picture_carrier_is_closed(self) -> None:
        carrier = ET.fromstring(
            f'''<g xmlns="{SVG_NS}" filter="url(#fx1)">
            <image href="asset.png" clip-path="url(#clip1)"/>
            </g>'''
        )
        self.assertTrue(is_picture_effect_carrier(carrier))
        carrier.set("data-pptx-placeholder", "picture")
        self.assertFalse(is_picture_effect_carrier(carrier))

    def test_outer_shadow_with_lossy_transform_fails_closed(self) -> None:
        sp_pr = ET.fromstring(
            f'''<p:spPr xmlns:p="{P_NS}" xmlns:a="{A_NS}">
            <a:effectLst><a:outerShdw blurRad="19050" dist="19050"
              dir="0" sx="90000"><a:srgbClr val="000000"/></a:outerShdw>
            </a:effectLst></p:spPr>'''
        )
        result = convert_effects(sp_pr, None)
        self.assertIsNone(result.filter_id)
        self.assertIn("sx", dict(result.metadata).get("data-pptx-effect-reason", ""))

    def test_rotated_default_shadow_fails_closed(self) -> None:
        sp_pr = ET.fromstring(
            f'''<p:spPr xmlns:p="{P_NS}" xmlns:a="{A_NS}">
            <a:effectLst><a:outerShdw blurRad="19050" dist="19050"
              dir="0"><a:srgbClr val="000000"/></a:outerShdw>
            </a:effectLst></p:spPr>'''
        )
        result = convert_effects(sp_pr, None, target_rotation_degrees=30)
        self.assertIsNone(result.filter_id)
        self.assertIn(
            "rotWithShape",
            dict(result.metadata).get("data-pptx-effect-reason", ""),
        )


class RadialFocusTests(unittest.TestCase):
    def test_svg_focus_exports_to_native_fill_rect(self) -> None:
        gradient = ET.fromstring(
            f'''<radialGradient xmlns="{SVG_NS}" id="g1" cx="0.5" cy="0.5"
              r="0.5" fx="0.3" fy="0.4">
              <stop offset="0" stop-color="#ffffff"/>
              <stop offset="1" stop-color="#000000"/>
            </radialGradient>'''
        )
        xml = build_gradient_fill(gradient)
        self.assertIn(
            '<a:fillToRect l="30000" t="40000" r="70000" b="60000"/>',
            xml,
        )

    def test_native_point_focus_imports_to_svg(self) -> None:
        sp_pr = ET.fromstring(
            f'''<p:spPr xmlns:p="{P_NS}" xmlns:a="{A_NS}">
            <a:gradFill><a:gsLst>
              <a:gs pos="0"><a:srgbClr val="FFFFFF"/></a:gs>
              <a:gs pos="100000"><a:srgbClr val="000000"/></a:gs>
            </a:gsLst><a:path path="circle">
              <a:fillToRect l="30000" t="40000" r="70000" b="60000"/>
            </a:path></a:gradFill></p:spPr>'''
        )
        result = resolve_fill(sp_pr, None)
        self.assertEqual(1, len(result.defs))
        self.assertIn('fx="0.3"', result.defs[0])
        self.assertIn('fy="0.4"', result.defs[0])

    def test_focus_outside_native_circle_is_rejected(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}"><defs>
            <radialGradient id="g1" cx="0.5" cy="0.5" r="0.5"
              fx="0" fy="0">
              <stop offset="0" stop-color="#ffffff"/>
              <stop offset="1" stop-color="#000000"/>
            </radialGradient></defs></svg>'''
        )
        errors = project_gradient_errors(root)
        self.assertTrue(any("canonical circle" in error for error in errors))


class ChartRecallTests(unittest.TestCase):
    def _catalog(self, root: Path) -> Path:
        path = root / "charts_index.json"
        path.write_text(
            json.dumps(
                {
                    "charts": {
                        "line_chart": {
                            "summary": "Pick for time series trends. Skip if categories are unordered."
                        },
                        "comparison_columns": {
                            "summary": "Pick for side-by-side entity comparisons. Skip if chronology is primary."
                        },
                    }
                }
            ),
            encoding="utf-8",
        )
        return path

    def test_low_confidence_blocks_no_match_until_semantic_review(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            catalog = self._catalog(Path(temporary_directory))
            with mock.patch.object(chart_recall, "_INDEX_PATH", catalog):
                bounded = chart_recall.recall_candidates(
                    "P03",
                    ["ecosystem", "capacity", "regional structure"],
                    6,
                )
                self.assertIn(bounded["confidence"], {"low", "none"})
                self.assertFalse(bounded["no_template_match"]["allowed"])
                self.assertNotIn("semantic_fallback", bounded)

                expanded = chart_recall.recall_candidates(
                    "P03",
                    ["ecosystem", "capacity", "regional structure"],
                    6,
                    force_semantic_fallback=True,
                )
                self.assertTrue(expanded["no_template_match"]["allowed"])
                self.assertEqual(
                    {"line_chart", "comparison_columns"},
                    set(expanded["semantic_fallback"]["catalog"]),
                )

    def test_high_confidence_remains_bounded(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            catalog = self._catalog(Path(temporary_directory))
            with mock.patch.object(chart_recall, "_INDEX_PATH", catalog):
                result = chart_recall.recall_candidates(
                    "P03",
                    ["time series", "trend", "chronology"],
                    3,
                )
        self.assertEqual("high", result["confidence"])
        self.assertTrue(result["no_template_match"]["allowed"])
        self.assertNotIn("semantic_fallback", result)


if __name__ == "__main__":
    unittest.main()
