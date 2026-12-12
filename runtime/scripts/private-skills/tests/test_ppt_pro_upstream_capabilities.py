#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression tests for deterministic upstream
PPT capabilities; they do not own Catalyst product runtime, storage, prompts,
or business content.
"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET

from PIL import Image


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

import image_treat  # noqa: E402
import extract_svg_assets  # noqa: E402
from hyperlink_contract import (  # noqa: E402
    HyperlinkContractError,
    parse_hyperlink_target,
)
from pptx_to_svg.chart_to_svg import (  # noqa: E402
    _UnsupportedChart,
    _apply_plot_data_labels,
    _plot_series_identifiers,
)
from pptx_to_svg.color_resolver import ColorPalette  # noqa: E402
from pptx_to_svg.fill_to_svg import FillResult, resolve_fill  # noqa: E402
from pptx_to_svg.normalized_chart_svg import (  # noqa: E402
    SeriesVisualStyle,
    render_normalized_chart_svg,
)
from pptx_to_svg.prstgeom_to_svg import GeomResult  # noqa: E402
from pptx_to_svg.slide_to_svg import (  # noqa: E402
    _flatten_vector_custom_crop,
    _project_clip_into_nested_crop,
)
from svg_to_pptx.drawingml.context import ConvertContext  # noqa: E402
from svg_to_pptx.drawingml.converter import convert_svg_to_slide_shapes  # noqa: E402
from svg_to_pptx.drawingml.elements import _build_text_fill_xml  # noqa: E402
from svg_to_pptx.drawingml.utils import project_paint_reference_errors  # noqa: E402
from svg_to_pptx.drawingml.utils import EMU_PER_PX  # noqa: E402
from svg_to_pptx.native_objects.chart_data import (  # noqa: E402
    _chart_data,
    _chart_plot_area_layout,
)
from svg_to_pptx.native_objects.chart_xml import _chart_xml  # noqa: E402


SVG_NS = "http://www.w3.org/2000/svg"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
C_XML_NS = "http://schemas.openxmlformats.org/drawingml/2006/chart"


class ComplexPptxImportTests(unittest.TestCase):
    def test_group_fill_reuses_the_resolved_ancestor_paint(self) -> None:
        sp_pr = ET.fromstring(
            f'<p:spPr xmlns:p="urn:p" xmlns:a="{A_NS}"><a:grpFill/></p:spPr>'
        )
        ancestor = FillResult(attrs={"fill": "#C00000", "fill-opacity": "0.8"})

        result = resolve_fill(sp_pr, None, group_fill=ancestor)

        self.assertEqual(ancestor.attrs, result.attrs)
        self.assertIsNot(ancestor.attrs, result.attrs)
        with self.assertRaisesRegex(ValueError, "resolved ancestor"):
            resolve_fill(sp_pr, None)

    def test_vector_crop_projects_custom_geometry_into_nested_viewbox(self) -> None:
        wrapper = (
            '<svg x="100" y="50" width="200" height="100" '
            'viewBox="0 0 400 200"><image href="asset.svg"/></svg>'
        )
        projected = _project_clip_into_nested_crop(
            GeomResult(tag="path", path_d="M 100 50 L 300 150 Z"),
            wrapper,
        )

        self.assertEqual("M 0 0 L 400 200 Z", projected.path_d)

    def test_svg_custom_crop_can_flatten_to_full_vector_image(self) -> None:
        flattened = _flatten_vector_custom_crop(
            '<svg x="10" y="20" width="80" height="40" viewBox="0 0 20 10">'
            '<image x="-5" y="-2" width="30" height="14" '
            'preserveAspectRatio="xMidYMid slice" href="asset.svg?rev=1#logo"/>'
            '</svg>'
        )

        self.assertIsNotNone(flattened)
        assert flattened is not None
        self.assertIn('x="10"', flattened)
        self.assertIn('y="20"', flattened)
        self.assertIn('width="80"', flattened)
        self.assertIn('height="40"', flattened)
        self.assertIn('preserveAspectRatio="none"', flattened)
        self.assertIn('href="asset.svg?rev=1#logo"', flattened)

    def test_asset_extraction_rebases_relative_hrefs(self) -> None:
        root = ET.fromstring(
            f'<g xmlns="{SVG_NS}"><image href="images/logo.svg?rev=1#mark"/></g>'
        )

        rewritten = extract_svg_assets._rebase_external_hrefs(
            root,
            Path("/project/source"),
            Path("/project/source/icons"),
        )

        self.assertEqual(1, rewritten)
        image = next(root.iter(f"{{{SVG_NS}}}image"))
        self.assertEqual("../images/logo.svg?rev=1#mark", image.get("href"))

    def test_asset_extraction_deduplicates_and_prunes_definitions(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}"><defs>
            <linearGradient id="first"><stop offset="0" stop-color="#fff"/></linearGradient>
            <linearGradient id="duplicate"><stop offset="0" stop-color="#fff"/></linearGradient>
            <clipPath id="unused"><rect width="10" height="10"/></clipPath>
            </defs><rect width="10" height="10" fill="url(#duplicate)"/></svg>'''
        )

        self.assertEqual((1, 1), extract_svg_assets._optimize_definitions(root))
        serialized = ET.tostring(root, encoding="unicode")
        self.assertIn("url(#first)", serialized)
        self.assertNotIn("duplicate", serialized)
        self.assertNotIn("unused", serialized)

    def test_definition_pruning_preserves_style_text_references(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}"><defs>
            <linearGradient id="brand-gradient">
              <stop offset="0" stop-color="#fff"/>
            </linearGradient>
            </defs><style>.accent {{ fill: url(#brand-gradient); }}</style>
            <rect class="accent" width="10" height="10"/></svg>'''
        )

        extract_svg_assets._optimize_definitions(root)

        self.assertIsNotNone(root.find(f".//{{{SVG_NS}}}linearGradient"))

    def test_combo_series_identifiers_keep_source_idx_and_display_order(self) -> None:
        plot = ET.fromstring(
            f'''<c:lineChart xmlns:c="{C_XML_NS}">
            <c:ser><c:idx val="4"/><c:order val="0"/></c:ser>
            <c:ser><c:idx val="9"/><c:order val="1"/></c:ser>
            </c:lineChart>'''
        )

        self.assertEqual(
            ([4, 9], [0, 1]),
            _plot_series_identifiers(plot, "unsupported"),
        )

    def test_tolerant_chart_import_omits_only_series_data_labels(self) -> None:
        diagnostics: list[tuple[str, str, str]] = []
        palette = ColorPalette(
            None,
            None,
            strict=False,
            diagnostic_sink=lambda *values: diagnostics.append(values),
        )
        plot = ET.fromstring(
            f'''<c:lineChart xmlns:c="{C_XML_NS}">
            <c:ser><c:dLbls/></c:ser>
            </c:lineChart>'''
        )

        _apply_plot_data_labels({"type": "line"}, plot, palette=palette)

        self.assertEqual("chart-series-data-labels-omitted", diagnostics[0][0])
        with self.assertRaises(_UnsupportedChart):
            _apply_plot_data_labels({"type": "line"}, plot)

    def test_combo_chart_has_a_readable_normalized_svg_fallback(self) -> None:
        payload = {
            "type": "combo",
            "x": 0,
            "y": 0,
            "width": 640,
            "height": 360,
            "categories": ["A", "B", "C"],
            "plots": [
                {
                    "type": "column",
                    "series": [{"name": "Revenue", "values": [2, 4, 5]}],
                },
                {
                    "type": "line",
                    "series": [{"name": "Growth", "values": [1, 3, 4]}],
                },
            ],
            "show_legend": True,
        }
        styles = [
            SeriesVisualStyle(fill="#4472C4"),
            SeriesVisualStyle(
                fill=None,
                stroke="#ED7D31",
                marker_fill="#ED7D31",
            ),
        ]

        rendered = render_normalized_chart_svg(payload, styles)

        self.assertIsNotNone(rendered)
        assert rendered is not None
        self.assertIn("Revenue", rendered)
        self.assertIn("Growth", rendered)
        self.assertIn("#4472C4", rendered)
        self.assertIn("#ED7D31", rendered)


class NativeChartGeometryTests(unittest.TestCase):
    def test_plot_area_hole_size_and_bounded_title_survive(self) -> None:
        payload = {
            "type": "doughnut",
            "categories": ["A", "B"],
            "series": [{"name": "Share", "values": [60, 40]}],
            "hole_size": 62,
            "plot_area": {"x": 120, "y": 80, "width": 500, "height": 300},
            "title": {
                "text": "Bounded title",
                "x": 100,
                "y": 20,
                "width": 300,
                "height": 40,
            },
        }
        data = _chart_data(payload)
        chart_bounds = (0, 0, 1280 * EMU_PER_PX, 720 * EMU_PER_PX)
        layout = _chart_plot_area_layout(data, chart_bounds)
        self.assertEqual((0.09375, 80 / 720, 500 / 1280, 300 / 720), layout)
        elem = ET.fromstring(f'<g xmlns="{SVG_NS}"/>')
        xml = _chart_xml(
            elem,
            payload,
            chart_rels_id="rId1",
            chart_data=data,
            chart_bounds=chart_bounds,
        ).decode("utf-8")
        self.assertIn('<c:holeSize val="62"/>', xml)
        self.assertIn("<c:manualLayout>", xml)
        self.assertNotIn("Bounded title", xml)


class NonDestructiveImageTreatmentTests(unittest.TestCase):
    def test_derivative_preserves_source_dimensions_alpha_and_provenance(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            images = project / "images"
            images.mkdir()
            source = images / "hero.png"
            Image.new("RGBA", (12, 8), (200, 40, 20, 128)).save(source)
            source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
            (images / "image_sources.json").write_text(
                json.dumps({"items": [{"filename": "hero.png", "source_url": "https://example.com/a"}]}),
                encoding="utf-8",
            )

            result = image_treat.main([
                str(project),
                "hero.png",
                "--output",
                "hero_gray.png",
                "--grayscale",
            ])

            self.assertEqual(0, result)
            self.assertEqual(source_hash, hashlib.sha256(source.read_bytes()).hexdigest())
            with Image.open(images / "hero_gray.png") as derivative:
                self.assertEqual((12, 8), derivative.size)
                self.assertEqual(128, derivative.convert("RGBA").getpixel((0, 0))[3])
            manifest = json.loads((images / "image_sources.json").read_text(encoding="utf-8"))
            copied = next(item for item in manifest["items"] if item["filename"] == "hero_gray.png")
            self.assertEqual("hero.png", copied["derived_from"])


class EditableTextPictureFillTests(unittest.TestCase):
    def test_marked_pattern_exports_as_reused_native_blip_fill(self) -> None:
        pattern = ET.fromstring(
            f'''<pattern xmlns="{SVG_NS}" id="texture" data-pptx-text-image-fill="stretch">
            <image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="/>
            </pattern>'''
        )
        context = ConvertContext(defs={"texture": pattern}, image_optimize=False)
        first = _build_text_fill_xml("000000", "url(#texture)", None, context)
        second = _build_text_fill_xml("000000", "url(#texture)", None, context)
        self.assertIn("<a:blipFill>", first)
        self.assertIn("<a:stretch>", first)
        self.assertEqual(first, second)
        self.assertEqual(1, len(context.media_files))
        self.assertEqual(1, len(context.rel_entries))

    def test_marked_text_pattern_on_rect_fails_closed(self) -> None:
        root = ET.fromstring(
            f'''<svg xmlns="{SVG_NS}"><defs>
            <pattern id="texture" data-pptx-text-image-fill="tile"><image href="a.png"/></pattern>
            </defs><rect width="10" height="10" fill="url(#texture)"/></svg>'''
        )
        errors = project_paint_reference_errors(root)
        self.assertTrue(any("text" in error.lower() for error in errors))


class NativeHyperlinkTests(unittest.TestCase):
    def test_contract_rejects_local_and_out_of_roster_targets(self) -> None:
        self.assertEqual("external", parse_hyperlink_target("https://example.com").kind)
        self.assertEqual(2, parse_hyperlink_target("#slide-2", slide_count=2).slide_number)
        with self.assertRaises(HyperlinkContractError):
            parse_hyperlink_target("file:///tmp/a")
        with self.assertRaises(HyperlinkContractError):
            parse_hyperlink_target("#slide-3", slide_count=2)

    def test_svg_links_emit_external_and_internal_powerpoint_relationships(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            svg = Path(temporary_directory) / "slide.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
                <a href="https://example.com"><rect x="10" y="10" width="100" height="40" fill="#123456"/></a>
                <a href="#slide-2"><rect x="120" y="10" width="100" height="40" fill="#654321"/></a>
                </svg>''',
                encoding="utf-8",
            )
            slide_xml, _, relationships, _, _, _ = convert_svg_to_slide_shapes(
                svg,
                slide_num=1,
                slide_count=2,
                image_optimize=False,
            )
        self.assertEqual(2, slide_xml.count("<a:hlinkClick"))
        external = next(rel for rel in relationships if rel["target"] == "https://example.com")
        internal = next(rel for rel in relationships if rel["target"] == "slide2.xml")
        self.assertEqual("External", external["target_mode"])
        self.assertNotIn("target_mode", internal)
        self.assertIn('action="ppaction://hlinksldjump"', slide_xml)


if __name__ == "__main__":
    unittest.main()
