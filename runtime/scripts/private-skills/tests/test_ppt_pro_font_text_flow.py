#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies deterministic
font semantics and multiline text-flow behavior and must not own Catalyst
product runtime, protocols, storage, presentation content, or model behavior.
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from xml.etree import ElementTree as ET


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
sys.path.insert(0, str(SKILL_ROOT))
sys.path.insert(0, str(ENGINE_ROOT))

from beautify_identity import _font_pair  # noqa: E402
from svg_quality_checker import SVGQualityChecker  # noqa: E402
from pptx_to_svg.txbody_to_svg import (  # noqa: E402
    TextRun,
    _resolve_theme_typeface,
    _run_tspan_attrs,
)
from svg_finalize.flatten_tspan import (  # noqa: E402
    flatten_text_with_tspans,
    nested_positional_tspan_errors,
)
from svg_to_pptx.drawingml.context import (  # noqa: E402
    TEXT_FLOW_PRESERVE,
    TEXT_FLOW_REFLOW,
    TEXT_FLOW_SPLIT,
    ConvertContext,
    resolve_text_flow,
)
from svg_to_pptx.drawingml.converter import collect_unsupported_visuals  # noqa: E402
from svg_to_pptx.drawingml.elements import (  # noqa: E402
    _SERIF_TEXT_WIDTH_HEADROOM_BASE,
    _SERIF_TEXT_WIDTH_HEADROOM_CAPS,
    _estimate_run_text_width,
    _estimate_text_runs_width,
    _is_serif_run,
    _uppercase_fraction,
    convert_text,
)
from svg_to_pptx.drawingml.theme_fonts import (  # noqa: E402
    apply_theme_font_spec,
    load_pptx_theme_font_spec,
    load_theme_font_spec,
)
from svg_to_pptx.drawingml.utils import (  # noqa: E402
    detect_text_lang,
    is_cjk_char,
    parse_font_family,
    resolve_text_run_fonts,
)
from svg_to_pptx.pptx_package.builder import (  # noqa: E402
    create_pptx_with_native_svg,
)
from scripts.validate.typography_contract import (  # noqa: E402
    DEFAULT_SVG_FONT_STACK,
    MIN_BODY_MEDIAN_PX,
    MIN_TITLE_PX,
    author_body_median_minimum,
    author_title_minimum,
    default_east_asian_font,
)
from scripts.validate import visual_typography_gate as TYPOGRAPHY_GATE  # noqa: E402


SVG_NS = "http://www.w3.org/2000/svg"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def svg_tree(body: str) -> ET.ElementTree:
    return ET.ElementTree(
        ET.fromstring(f'<svg xmlns="{SVG_NS}">{body}</svg>')
    )


def first_text(tree: ET.ElementTree) -> ET.Element:
    text = tree.getroot().find(f"{{{SVG_NS}}}text")
    if text is None:
        raise AssertionError("fixture has no text element")
    return text


class FontSemanticsTests(unittest.TestCase):
    def test_candidate_svg_requires_complete_locked_script_font_pair(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Arial, KaiTi
- title_family: Arial, KaiTi
- body_family: Arial, KaiTi
- latin_family: Arial
- east_asian_family: KaiTi
""",
                encoding="utf-8",
            )
            svg = project / "svg_output" / "P02.svg"
            svg.parent.mkdir()
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<rect id="background" x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
<text id="page-title" x="64" y="90" font-family="Arial" font-size="36" fill="#123047">具身智能 2026</text>
</svg>''',
                encoding="utf-8",
            )

            report = SVGQualityChecker().check_file(str(svg))

            self.assertFalse(report["passed"])
            self.assertTrue(
                any(
                    "locked typography font pair is incomplete or mismatched" in error
                    for error in report["errors"]
                ),
                report["errors"],
            )

            svg.write_text(
                svg.read_text(encoding="utf-8").replace(
                    'font-family="Arial"',
                    'font-family="Arial, KaiTi"',
                ),
                encoding="utf-8",
            )
            repaired = SVGQualityChecker().check_file(str(svg))
            self.assertFalse(
                any(
                    "locked typography font pair is incomplete or mismatched" in error
                    for error in repaired["errors"]
                ),
                repaired["errors"],
            )

    def test_final_pptx_rejects_partial_explicit_drawingml_font_slots(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            pptx = project / "partial-font-slots.pptx"
            layouts = project / "layouts"
            layouts.mkdir()
            theme = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="{A_NS}" name="Fixture"><a:themeElements><a:fontScheme name="Fixture">
<a:majorFont><a:latin typeface="Arial"/><a:ea typeface="KaiTi"/><a:cs typeface="Arial"/></a:majorFont>
<a:minorFont><a:latin typeface="Arial"/><a:ea typeface="KaiTi"/><a:cs typeface="Arial"/></a:minorFont>
</a:fontScheme></a:themeElements></a:theme>'''
            slide = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="{A_NS}">
<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:rPr><a:latin typeface="Arial"/></a:rPr><a:t>具身智能</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>'''
            with zipfile.ZipFile(pptx, "w") as archive:
                archive.writestr("ppt/theme/theme1.xml", theme)
                archive.writestr("ppt/slides/slide1.xml", slide)

            report = TYPOGRAPHY_GATE.validate(
                SimpleNamespace(
                    pptx=str(pptx),
                    layouts_dir=str(layouts),
                    project=None,
                    chinese_font="KaiTi",
                    latin_font="Arial",
                    min_title_px=28.0,
                    target_title_px=32.0,
                    min_body_median_px=14.0,
                    target_body_median_px=16.0,
                    cover_slides="",
                    title_exceptions="",
                )
            )

            missing_slots = {
                failure["slot"]
                for failure in report["failures"]
                if failure.get("id") == "missing-drawingml-font-slot"
            }
            self.assertEqual({"ea", "cs"}, missing_slots)

    def test_default_kaiti_contract_is_native_per_platform(self) -> None:
        self.assertEqual("Kaiti SC", default_east_asian_font("darwin"))
        self.assertEqual("KaiTi", default_east_asian_font("win32"))
        self.assertEqual(
            {"latin": "Arial", "ea": "Kaiti SC"},
            parse_font_family(DEFAULT_SVG_FONT_STACK),
        )

    def test_author_source_typography_uses_production_review_floors(self) -> None:
        self.assertEqual(MIN_TITLE_PX, author_title_minimum(20.0))
        self.assertEqual(MIN_BODY_MEDIAN_PX, author_body_median_minimum(10.0))
        self.assertEqual(32.0, author_title_minimum(40.0))
        self.assertEqual(16.0, author_body_median_minimum(20.0))

    def test_pptx_theme_font_slots_round_trip_through_role_specific_lock(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            source = project / "source.pptx"
            theme = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="{A_NS}" name="Source">
  <a:themeElements>
    <a:fontScheme name="Source">
      <a:majorFont><a:latin typeface="Times New Roman"/><a:ea typeface="楷体"/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="Arial"/><a:ea typeface="等线"/><a:cs typeface="Arial"/></a:minorFont>
    </a:fontScheme>
  </a:themeElements>
</a:theme>
"""
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("ppt/theme/theme1.xml", theme)

            source_spec = load_pptx_theme_font_spec(source)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Arial, 等线
- title_family: Times New Roman, 楷体
- body_family: Arial, 等线
- title_latin_family: Times New Roman
- title_east_asian_family: 楷体
- title_cs_family:
- body_latin_family: Arial
- body_east_asian_family: 等线
- body_cs_family: Arial
""",
                encoding="utf-8",
            )
            lock_spec = load_theme_font_spec(project)

            self.assertEqual(("Times New Roman", "楷体", ""), (
                source_spec.major.latin,
                source_spec.major.ea,
                source_spec.major.cs,
            ))
            self.assertEqual(("Arial", "等线", "Arial"), (
                source_spec.minor.latin,
                source_spec.minor.ea,
                source_spec.minor.cs,
            ))
            self.assertEqual(source_spec, lock_spec)
            extracted_theme = project / "extracted/ppt/theme/theme1.xml"
            extracted_theme.parent.mkdir(parents=True)
            extracted_theme.write_text(theme, encoding="utf-8")
            assert lock_spec is not None
            apply_theme_font_spec(project / "extracted", lock_spec)
            applied = ET.parse(extracted_theme).getroot()
            major = applied.find(f".//{{{A_NS}}}majorFont")
            minor = applied.find(f".//{{{A_NS}}}minorFont")
            assert major is not None and minor is not None
            self.assertEqual("", major.find(f"{{{A_NS}}}cs").get("typeface"))
            self.assertEqual("Arial", minor.find(f"{{{A_NS}}}cs").get("typeface"))

    def test_explicit_cjk_with_generic_serif_uses_portable_latin_fallback(self) -> None:
        self.assertEqual(
            {"latin": "Arial", "ea": "KaiTi"},
            parse_font_family("KaiTi, serif"),
        )

    def test_localized_simplified_chinese_family_is_routed_to_east_asian_slot(self) -> None:
        self.assertEqual(
            {"latin": "Corbel", "ea": "华文楷体"},
            parse_font_family("Corbel, 华文楷体"),
        )
        self.assertEqual(
            {"latin": "Arial", "ea": "楷体"},
            parse_font_family("Arial, 楷体"),
        )

    def test_explicit_script_slots_override_role_families(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Arial
- title_family: KaiTi
- body_family: KaiTi
- latin_family: Arial
- east_asian_family: KaiTi
""",
                encoding="utf-8",
            )

            spec = load_theme_font_spec(project)

            self.assertIsNotNone(spec)
            assert spec is not None
            self.assertEqual(
                ("Arial", "KaiTi"),
                (spec.major.latin, spec.major.ea),
            )
            self.assertEqual(
                ("Arial", "KaiTi"),
                (spec.minor.latin, spec.minor.ea),
            )
            self.assertEqual("Arial", spec.major.cs)

    def test_language_detection_and_east_asian_routing(self) -> None:
        self.assertEqual("zh-CN", detect_text_lang("智算中心"))
        self.assertEqual("ja-JP", detect_text_lang("AIセンター"))
        self.assertEqual("ko-KR", detect_text_lang("AI센터"))
        self.assertEqual("en-US", detect_text_lang("AI CENTER"))
        self.assertTrue(is_cjk_char("漢"))
        self.assertTrue(is_cjk_char("カ"))
        self.assertTrue(is_cjk_char("한"))
        self.assertFalse(is_cjk_char("A"))

        fonts = {"latin": "Arial", "ea": "Kaiti SC"}
        self.assertEqual(
            "Kaiti SC",
            resolve_text_run_fonts("センター", fonts)["ea"],
        )
        self.assertEqual(
            "Arial",
            resolve_text_run_fonts("CENTER", fonts)["ea"],
        )

    def test_theme_script_mappings_resolve_per_run(self) -> None:
        theme_fonts = {
            "minorLatin": "Arial",
            "minorScriptHans": "Kaiti SC",
            "minorScriptHant": "Kaiti TC",
            "minorScriptJpan": "Yu Gothic",
            "minorScriptHang": "Malgun Gothic",
        }
        self.assertEqual(
            "Kaiti SC",
            _resolve_theme_typeface(
                "+mn-ea", theme_fonts, text="智算", lang="zh-CN"
            ),
        )
        self.assertEqual(
            "Kaiti TC",
            _resolve_theme_typeface(
                "+mn-ea", theme_fonts, text="智算", lang="zh-TW"
            ),
        )
        self.assertEqual(
            "Yu Gothic",
            _resolve_theme_typeface(
                "+mn-ea", theme_fonts, text="センター", lang="ja-JP"
            ),
        )
        self.assertEqual(
            "Malgun Gothic",
            _resolve_theme_typeface(
                "+mn-ea", theme_fonts, text="센터", lang="ko-KR"
            ),
        )

    def test_theme_identity_and_tspan_keep_script_and_run_fonts(self) -> None:
        theme = ET.fromstring(
            f'''<a:theme xmlns:a="{A_NS}"><a:themeElements>
            <a:fontScheme><a:majorFont>
            <a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/>
            <a:font script="Hans" typeface="Kaiti SC"/>
            <a:font script="Jpan" typeface="Yu Gothic"/>
            </a:majorFont></a:fontScheme>
            </a:themeElements></a:theme>'''
        )
        self.assertEqual(
            {
                "latin": "Arial",
                "scripts": {"Hans": "Kaiti SC", "Jpan": "Yu Gothic"},
            },
            _font_pair(theme, "majorFont"),
        )

        run = TextRun(
            text="智算",
            font_size_px=24,
            font_family='Arial, &quot;Kaiti SC&quot;, sans-serif',
            fill="#111111",
        )
        attrs = _run_tspan_attrs(run)
        self.assertIn(
            'font-family="Arial, &quot;Kaiti SC&quot;, sans-serif"',
            attrs,
        )
        ET.fromstring(f"<tspan{attrs}/>")


class TextFlowTests(unittest.TestCase):
    def test_mode_resolution_preserves_legacy_aliases(self) -> None:
        self.assertEqual(TEXT_FLOW_PRESERVE, resolve_text_flow())
        self.assertEqual(TEXT_FLOW_REFLOW, resolve_text_flow(merge_paragraphs=True))
        self.assertEqual(TEXT_FLOW_SPLIT, resolve_text_flow(merge_paragraphs=False))
        with self.assertRaises(ValueError):
            resolve_text_flow(TEXT_FLOW_PRESERVE, True)
        with self.assertRaises(ValueError):
            resolve_text_flow("unknown")

    def test_native_text_break_is_editable_and_not_an_unsupported_visual(self) -> None:
        tree = svg_tree(
            '<text id="body" x="100" y="100" font-size="24">'
            '第一行<br/>Second line</text>'
        )

        self.assertEqual([], collect_unsupported_visuals(tree.getroot()))
        text = first_text(tree)
        result = convert_text(text, ConvertContext(text_flow=TEXT_FLOW_PRESERVE))

        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn("第一行", result.xml)
        self.assertIn("<a:br/>", result.xml)
        self.assertIn("Second line", result.xml)

    def test_text_break_with_visual_attributes_remains_unsupported(self) -> None:
        tree = svg_tree(
            '<text id="body" x="100" y="100">A<br fill="red"/>B</text>'
        )

        self.assertEqual(
            ["/svg[1]/text[1]/br"],
            collect_unsupported_visuals(tree.getroot()),
        )

    def test_preserve_emits_one_editable_frame_with_hard_break_and_autofit(self) -> None:
        tree = svg_tree(
            '<text id="body" x="100" y="100" font-family="Arial, Kaiti SC" '
            'font-size="24"><tspan x="100">第一行</tspan>'
            '<tspan x="100" dy="30">Second line</tspan></text>'
        )
        self.assertTrue(
            flatten_text_with_tspans(
                tree,
                merge_paragraphs=True,
                preserve_line_breaks=True,
            )
        )
        text = first_text(tree)
        children = list(text)
        self.assertEqual("1", children[1].get("data-paragraph-line-break"))

        result = convert_text(text, ConvertContext(text_flow=TEXT_FLOW_PRESERVE))
        self.assertIsNotNone(result)
        assert result is not None
        self.assertIn("<a:br/>", result.xml)
        self.assertIn('<a:bodyPr wrap="none"', result.xml)
        self.assertIn("<a:spAutoFit/>", result.xml)

    def test_placeholder_preserve_stays_fixed_and_reflow_wraps(self) -> None:
        body = (
            '<text id="body" x="100" y="100" font-family="Arial, Kaiti SC" '
            'font-size="24" data-pptx-placeholder-carrier="true">'
            '<tspan x="100">第一行</tspan>'
            '<tspan x="100" dy="30">Second line</tspan></text>'
        )
        preserve_tree = svg_tree(body)
        flatten_text_with_tspans(
            preserve_tree,
            merge_paragraphs=True,
            preserve_line_breaks=True,
        )
        preserve = convert_text(
            first_text(preserve_tree),
            ConvertContext(text_flow=TEXT_FLOW_PRESERVE),
        )
        self.assertIsNotNone(preserve)
        assert preserve is not None
        self.assertIn("<a:noAutofit/>", preserve.xml)

        reflow_tree = svg_tree(body)
        flatten_text_with_tspans(
            reflow_tree,
            merge_paragraphs=True,
            preserve_line_breaks=False,
        )
        reflow = convert_text(
            first_text(reflow_tree),
            ConvertContext(text_flow=TEXT_FLOW_REFLOW),
        )
        self.assertIsNotNone(reflow)
        assert reflow is not None
        self.assertNotIn("<a:br/>", reflow.xml)
        self.assertIn('<a:bodyPr wrap="square"', reflow.xml)
        self.assertIn("<a:noAutofit/>", reflow.xml)

    def test_split_and_nested_position_contracts_fail_closed(self) -> None:
        tree = svg_tree(
            '<text id="page-title" x="100" y="100"><tspan x="100">A</tspan>'
            '<tspan x="100" dy="30">B</tspan></text>'
        )
        self.assertTrue(flatten_text_with_tspans(tree, merge_paragraphs=False))
        split_text = tree.getroot().findall(f"{{{SVG_NS}}}text")
        self.assertEqual(2, len(split_text))
        self.assertEqual("page-title", split_text[0].get("id"))
        self.assertEqual(
            1,
            sum(item.get("id") == "page-title" for item in split_text),
        )

        nested = svg_tree(
            '<text id="nested" x="100" y="100"><tspan>A'
            '<tspan x="120">B</tspan></tspan></text>'
        )
        self.assertEqual(1, len(nested_positional_tspan_errors(nested.getroot())))
        with self.assertRaisesRegex(ValueError, "Unsupported nested positional"):
            flatten_text_with_tspans(
                nested,
                merge_paragraphs=True,
                preserve_line_breaks=True,
            )

    def test_positional_tspan_anchor_lowers_inside_translated_group(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            svg = project / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<rect x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
<g transform="translate(100 20)">
  <text x="300" y="120" font-family="Arial, 楷体" font-size="24" fill="#123047">
    <tspan x="300" text-anchor="end">右对齐 99%</tspan>
  </text>
</g>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"

            created = create_pptx_with_native_svg(
                [svg],
                output,
                canvas_format="ppt169",
                verbose=False,
                transition=None,
                enable_notes=False,
                image_optimize=False,
                pptx_structure="flat",
            )

            self.assertTrue(created)
            with zipfile.ZipFile(output) as archive:
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
            self.assertIn("右对齐", slide_xml)
            self.assertIn("99%", slide_xml)
            self.assertIn('algn="r"', slide_xml)

    def test_one_line_semantic_body_title_survives_real_svg_to_pptx_export(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            svg = project / "P02.svg"
            title = "量子优势来自概率幅干涉，产业瓶颈来自逻辑量子比特"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<rect x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
<text id="pptx-title-P02" data-pptx-role="title" x="64" y="76"
  font-family="Arial, Kaiti SC, STKaiti, KaiTi" font-size="36"
  font-weight="700" fill="#17212B">{title}</text>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"

            self.assertTrue(
                create_pptx_with_native_svg(
                    [svg],
                    output,
                    canvas_format="ppt169",
                    verbose=False,
                    transition=None,
                    enable_notes=False,
                    image_optimize=False,
                    pptx_structure="flat",
                )
            )
            with zipfile.ZipFile(output) as archive:
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
            self.assertIn(title, slide_xml)
            self.assertNotIn("<a:br", slide_xml)

    def test_first_export_uses_localized_template_theme_fonts(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Corbel, 华文楷体
- title_family: Corbel, 华文楷体
- body_family: Corbel, 华文楷体
- title_latin_family: Corbel
- title_east_asian_family: 华文楷体
- body_latin_family: Corbel
- body_east_asian_family: 华文楷体
""",
                encoding="utf-8",
            )
            svg = project / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<rect x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
<text id="page-title" x="64" y="90" font-family="Corbel, 华文楷体" font-size="36" fill="#123047">模板中文标题</text>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"
            spec = load_theme_font_spec(project)
            self.assertIsNotNone(spec)

            self.assertTrue(
                create_pptx_with_native_svg(
                    [svg],
                    output,
                    canvas_format="ppt169",
                    verbose=False,
                    transition=None,
                    enable_notes=False,
                    image_optimize=False,
                    pptx_structure="flat",
                    theme_font_spec=spec,
                )
            )
            with zipfile.ZipFile(output) as archive:
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
                theme_xml = archive.read("ppt/theme/theme1.xml").decode("utf-8")
            self.assertIn('typeface="华文楷体"', theme_xml)
            self.assertIn('typeface="+mn-ea"', slide_xml)
            self.assertNotIn('typeface="Microsoft YaHei"', slide_xml)

    def test_template_font_lock_overrides_agent_explicit_fonts(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Times New Roman, 华文楷体
- title_family: Times New Roman, 华文楷体
- body_family: Times New Roman, 华文楷体
- title_latin_family: Times New Roman
- title_east_asian_family: 华文楷体
- body_latin_family: Times New Roman
- body_east_asian_family: 华文楷体
- enforce_template_fonts: true
""",
                encoding="utf-8",
            )
            svg = project / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<text x="64" y="90" font-family="Arial, Microsoft YaHei" font-size="36">收入 93.5%</text>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"
            spec = load_theme_font_spec(project)
            assert spec is not None
            self.assertTrue(spec.enforce)

            self.assertTrue(
                create_pptx_with_native_svg(
                    [svg],
                    output,
                    canvas_format="ppt169",
                    verbose=False,
                    transition=None,
                    enable_notes=False,
                    image_optimize=False,
                    pptx_structure="flat",
                    theme_font_spec=spec,
                )
            )
            with zipfile.ZipFile(output) as archive:
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
                theme_xml = archive.read("ppt/theme/theme1.xml").decode("utf-8")
            self.assertIn('typeface="Times New Roman"', theme_xml)
            self.assertIn('typeface="华文楷体"', theme_xml)
            self.assertIn('typeface="+mn-lt"', slide_xml)
            self.assertIn('typeface="+mn-ea"', slide_xml)
            self.assertNotIn('typeface="Arial"', slide_xml)
            self.assertNotIn('typeface="Microsoft YaHei"', slide_xml)

    def test_font_stack_selects_exact_locked_east_asian_face(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            (project / "spec_lock.md").write_text(
                """# Execution Lock

## typography
- font_family: Arial, 楷体
- title_family: Arial, 楷体
- body_family: Arial, 楷体
- title_latin_family: Arial
- title_east_asian_family: 楷体
- body_latin_family: Arial
- body_east_asian_family: 楷体
""",
                encoding="utf-8",
            )
            svg = project / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<text id="page-title" x="64" y="90" font-family="KaiTi, STKaiti, 楷体" font-size="36">模板中文标题</text>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"
            spec = load_theme_font_spec(project)
            self.assertIsNotNone(spec)

            self.assertTrue(
                create_pptx_with_native_svg(
                    [svg],
                    output,
                    canvas_format="ppt169",
                    verbose=False,
                    transition=None,
                    enable_notes=False,
                    image_optimize=False,
                    pptx_structure="flat",
                    theme_font_spec=spec,
                )
            )
            with zipfile.ZipFile(output) as archive:
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
            self.assertIn('typeface="+mn-ea"', slide_xml)
            self.assertNotIn('typeface="KaiTi"', slide_xml)
            self.assertNotIn('typeface="STKaiti"', slide_xml)

    def test_mixed_font_headroom_is_applied_per_run(self) -> None:
        runs = [
            {
                "text": "I",
                "font_family": "Georgia, serif",
                "font_size": 20,
                "font_weight": "400",
                "letter_spacing": 0,
            },
            {
                "text": "OPERATING CAPACITY",
                "font_family": "Arial, sans-serif",
                "font_size": 20,
                "font_weight": "700",
                "letter_spacing": 0,
            },
        ]
        actual = _estimate_text_runs_width(runs)
        raw = sum(_estimate_run_text_width(run) for run in runs)
        caps = _uppercase_fraction(runs)
        legacy = raw * (
            _SERIF_TEXT_WIDTH_HEADROOM_BASE
            + (
                _SERIF_TEXT_WIDTH_HEADROOM_CAPS
                - _SERIF_TEXT_WIDTH_HEADROOM_BASE
            )
            * caps
        )
        self.assertTrue(_is_serif_run(runs[0]))
        self.assertLess(actual, legacy)


class FlatExportContractClosureTests(unittest.TestCase):
    def test_flat_export_closes_font_footer_and_trace_contracts(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            spec_lock = project / "spec_lock.md"
            spec_lock.write_text(
                """# Execution Lock

## typography
- font_family: Arial
- title_family: KaiTi
- body_family: KaiTi
- latin_family: Arial
- east_asian_family: KaiTi
""",
                encoding="utf-8",
            )
            svg = project / "P01.svg"
            svg.write_text(
                f'''<svg xmlns="{SVG_NS}" width="1280" height="720" viewBox="0 0 1280 720">
<rect id="background" x="0" y="0" width="1280" height="720" fill="#FFFFFF"/>
<text id="page-title" x="64" y="90" font-family="KaiTi, serif" font-size="36" fill="#123047">
  <tspan x="64">智算 AI</tspan><tspan x="64" dy="44">CENTER 2026</tspan>
</text>
</svg>''',
                encoding="utf-8",
            )
            output = project / "out.pptx"
            trace = project / "out.pptx.trace.json"
            spec = load_theme_font_spec(project)
            self.assertIsNotNone(spec)

            created = create_pptx_with_native_svg(
                [svg],
                output,
                canvas_format="ppt169",
                verbose=False,
                transition=None,
                enable_notes=False,
                image_optimize=False,
                conversion_trace_path=trace,
                structure_name="Contract Closure",
                pptx_structure="flat",
                theme_font_spec=spec,
            )

            self.assertTrue(created)
            self.assertTrue(output.is_file())
            with zipfile.ZipFile(output) as archive:
                names = archive.namelist()
                slide_xml = archive.read("ppt/slides/slide1.xml").decode("utf-8")
                theme_xml = archive.read("ppt/theme/theme1.xml").decode("utf-8")
                shell_parts = [
                    name
                    for name in names
                    if name.startswith(("ppt/slideMasters/", "ppt/slideLayouts/"))
                    and name.endswith(".xml")
                ]
                shell_xml = "\n".join(
                    archive.read(name).decode("utf-8") for name in shell_parts
                )

            self.assertIn('typeface="Arial"', theme_xml)
            self.assertIn('typeface="KaiTi"', theme_xml)
            self.assertIn('typeface="+mn-lt"', slide_xml)
            self.assertIn('typeface="+mn-ea"', slide_xml)
            self.assertNotIn('typeface="Times New Roman"', slide_xml)
            for placeholder_type in ("dt", "ftr", "sldNum"):
                self.assertNotIn(f'type="{placeholder_type}"', shell_xml)

            trace_payload = json.loads(trace.read_text(encoding="utf-8"))
            page_events = trace_payload["slides"][0]["events"]
            self.assertTrue(
                any(
                    event.get("id") == "page-title"
                    and event.get("decision") == "native"
                    for event in page_events
                )
            )


if __name__ == "__main__":
    unittest.main()
