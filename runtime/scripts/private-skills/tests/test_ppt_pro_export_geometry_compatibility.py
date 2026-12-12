#!/usr/bin/env python3
"""Boundary: source-only tests for deterministic PPT export-geometry compatibility; owns no product state."""

from __future__ import annotations

import json
import math
from pathlib import Path
import sys
import tempfile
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

from svg_to_pptx import export_geometry_compatibility as COMPAT  # noqa: E402
from svg_to_pptx.drawingml.converter import convert_svg_to_slide_shapes  # noqa: E402


SVG_NS = "http://www.w3.org/2000/svg"


class ExportGeometryCompatibilityTests(unittest.TestCase):
    def test_large_open_ring_keeps_subpixel_chord_error_and_endpoints(self) -> None:
        points = COMPAT._flatten_path("M 368 614 A 218 218 0 1 1 586 396")[0]
        self.assertEqual((368, 614), points[0])
        self.assertEqual((586, 396), points[-1])
        for start, end in zip(points, points[1:]):
            midpoint = ((start[0] + end[0]) / 2, (start[1] + end[1]) / 2)
            error = 218 - math.hypot(midpoint[0] - 368, midpoint[1] - 396)
            self.assertLessEqual(error, 0.101)

    def test_large_beziers_preserve_curvature_without_oversampling_straight_paths(self) -> None:
        cases = [
            ("M 0 0 C 0 720 1280 720 1280 0", lambda t: (1280 * (3*t*t - 2*t*t*t), 2160*t*(1-t))),
            ("M 0 0 Q 640 720 1280 0", lambda t: (1280*t, 1440*t*(1-t))),
        ]
        for path, point_at in cases:
            points = COMPAT._flatten_path(path)[0]
            count = len(points) - 1
            for i, (start, end) in enumerate(zip(points, points[1:])):
                for fraction in (0.25, 0.5, 0.75):
                    actual = point_at((i + fraction) / count)
                    linear = tuple(start[k] + (end[k] - start[k]) * fraction for k in (0, 1))
                    self.assertLessEqual(math.dist(actual, linear), 0.101)
        self.assertEqual([(0, 0), (300, 0)], COMPAT._flatten_path("M 0 0 C 100 0 200 0 300 0")[0])

    def test_baseline_flattens_open_curve_and_materializes_marker(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}" data-layout-contract-version="2">
              <defs><marker id="arrow"><polygon points="0,0 8,4 0,8"/></marker></defs>
              <path id="growth-arrow" d="M 10 80 C 40 10 80 10 110 80"
                    fill="none" stroke="#123456" stroke-width="4"
                    marker-end="url(#arrow)" data-layout-obstacle="true"/>
            </svg>'''
        )

        result = COMPAT.normalize_tree(root, mode="baseline")

        self.assertGreater(result["flattened_open_curves"], 0)
        self.assertEqual(1, result["materialized_markers"])
        self.assertEqual(
            [
                {
                    "path": "/svg/path[2]",
                    "tag": "path",
                    "id": "growth-arrow",
                }
            ],
            result["source_replacements"],
        )
        self.assertFalse(any(element.get("marker-end") for element in root.iter()))
        self.assertFalse(
            any(
                any(command in (element.get("d") or "") for command in "CSQTAcsqta")
                for element in root.iter()
                if element.tag.rsplit("}", 1)[-1] == "path"
            )
        )
        self.assertGreaterEqual(
            sum(element.tag.rsplit("}", 1)[-1] == "line" for element in root.iter()),
            4,
        )
        self.assertGreaterEqual(
            sum(element.tag.rsplit("}", 1)[-1] == "polygon" for element in root.iter()),
            2,
        )

    def test_repair_mode_polygonizes_connector_without_touching_chart_line(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}" data-layout-contract-version="2">
              <line id="flow-connector" x1="10" y1="20" x2="110" y2="20"
                    stroke="#0066AA" stroke-width="4" data-pptx-object="connector"/>
              <line id="chart-grid" x1="10" y1="40" x2="110" y2="40"
                    stroke="#CCCCCC" stroke-width="1"/>
            </svg>'''
        )

        result = COMPAT.normalize_tree(root, mode="repair")

        self.assertEqual(1, result["polygonized_connectors"])
        ids = {element.get("id") for element in root.iter()}
        self.assertIn("chart-grid", ids)
        self.assertNotIn("flow-connector", ids)
        self.assertIn("flow-connector-segment-01", ids)

    def test_project_repair_receipt_is_idempotent_and_page_scoped(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            svg_dir.mkdir(parents=True)
            svg = svg_dir / "P01.svg"
            svg.write_text(f'<svg xmlns="{SVG_NS}"/>', encoding="utf-8")

            first = COMPAT.enable_project_page(project, "P01", "Office export lost an arrow")
            second = COMPAT.enable_project_page(project, "P01", "another wording")

            self.assertEqual("enabled", first["status"])
            self.assertEqual("existing", second["status"])
            self.assertEqual("repair", COMPAT.policy_for_svg(svg)["mode"])
            receipt = json.loads(COMPAT.receipt_path(project).read_text(encoding="utf-8"))
            self.assertEqual(["P01"], sorted(receipt["pages"]))
            self.assertEqual(1, receipt["pages"]["P01"]["attempts"])

    def test_generated_page_export_runs_baseline_normalization_in_memory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            svg_dir.mkdir(parents=True)
            svg = svg_dir / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" viewBox="0 0 1280 720"
                           data-layout-contract-version="2">
                  <defs><marker id="arrow"><polygon points="0,0 8,4 0,8"/></marker></defs>
                  <rect x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
                  <path id="growth-arrow" d="M 10 80 C 40 10 80 10 110 80"
                        fill="none" stroke="#123456" stroke-width="4"
                        marker-end="url(#arrow)" data-layout-obstacle="true"/>
                </svg>''',
                encoding="utf-8",
            )
            trace: list[dict[str, object]] = []

            slide_xml, *_ = convert_svg_to_slide_shapes(svg, trace_out=trace)

            self.assertIn("normalize-export-geometry-compatibility", json.dumps(trace))
            self.assertNotIn("tailEnd", slide_xml)
            self.assertGreaterEqual(slide_xml.count('<a:prstGeom prst="line">'), 4)
            self.assertGreaterEqual(slide_xml.count("<a:custGeom>"), 1)
            self.assertIn('C 40 10', svg.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
