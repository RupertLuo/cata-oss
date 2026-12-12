#!/usr/bin/env python3
"""Boundary: source-only deterministic reusable PPT template Frame Pack tests."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
import zipfile
from xml.etree import ElementTree as ET


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_PATH = REPO_ROOT / "skills/catalyst-ppt-pro/SKILL.md"
SCRIPT = REPO_ROOT / "skills/catalyst-ppt-pro/scripts/presentation_engine/template_frame_pack.py"
SPEC = importlib.util.spec_from_file_location("catalyst_template_frame_pack", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

ENGINE_ROOT = SCRIPT.parent
sys.path.insert(0, str(ENGINE_ROOT))
COMPILE_SCRIPT = ENGINE_ROOT / "template_frame_compile.py"
COMPILE_SPEC = importlib.util.spec_from_file_location(
    "catalyst_template_frame_compile", COMPILE_SCRIPT
)
assert COMPILE_SPEC is not None and COMPILE_SPEC.loader is not None
COMPILE = importlib.util.module_from_spec(COMPILE_SPEC)
COMPILE_SPEC.loader.exec_module(COMPILE)
INSTALL_SCRIPT = ENGINE_ROOT / "template_frame_install.py"
INSTALL_SPEC = importlib.util.spec_from_file_location(
    "catalyst_template_frame_install", INSTALL_SCRIPT
)
assert INSTALL_SPEC is not None and INSTALL_SPEC.loader is not None
INSTALL = importlib.util.module_from_spec(INSTALL_SPEC)
INSTALL_SPEC.loader.exec_module(INSTALL)
PLANNING_SCRIPT = ENGINE_ROOT / "planning_contract.py"
PLANNING_SPEC = importlib.util.spec_from_file_location(
    "catalyst_planning_contract", PLANNING_SCRIPT
)
assert PLANNING_SPEC is not None and PLANNING_SPEC.loader is not None
PLANNING = importlib.util.module_from_spec(PLANNING_SPEC)
PLANNING_SPEC.loader.exec_module(PLANNING)
PLAN_SCRIPT = ENGINE_ROOT.parent / "plan" / "template_inheritance_plan.py"
PLAN_SPEC = importlib.util.spec_from_file_location(
    "catalyst_template_inheritance_plan", PLAN_SCRIPT
)
assert PLAN_SPEC is not None and PLAN_SPEC.loader is not None
PLAN = importlib.util.module_from_spec(PLAN_SPEC)
PLAN_SPEC.loader.exec_module(PLAN)
PROJECT_MANAGER_SCRIPT = ENGINE_ROOT / "project_manager.py"
PROJECT_MANAGER_SPEC = importlib.util.spec_from_file_location(
    "catalyst_frame_pack_project_manager", PROJECT_MANAGER_SCRIPT
)
assert PROJECT_MANAGER_SPEC is not None and PROJECT_MANAGER_SPEC.loader is not None
PROJECT_MANAGER = importlib.util.module_from_spec(PROJECT_MANAGER_SPEC)
PROJECT_MANAGER_SPEC.loader.exec_module(PROJECT_MANAGER)
SCALE_SCRIPT = ENGINE_ROOT.parent / "validate" / "scale_readiness_gate.py"
SCALE_SPEC = importlib.util.spec_from_file_location(
    "catalyst_frame_pack_scale_readiness", SCALE_SCRIPT
)
assert SCALE_SPEC is not None and SCALE_SPEC.loader is not None
SCALE = importlib.util.module_from_spec(SCALE_SPEC)
SCALE_SPEC.loader.exec_module(SCALE)
from template_import import manifest as IMPORT_MANIFEST  # noqa: E402
TYPOGRAPHY_SCRIPT = ENGINE_ROOT.parent / "validate" / "visual_typography_gate.py"
TYPOGRAPHY_SPEC = importlib.util.spec_from_file_location(
    "catalyst_frame_pack_visual_typography", TYPOGRAPHY_SCRIPT
)
assert TYPOGRAPHY_SPEC is not None and TYPOGRAPHY_SPEC.loader is not None
TYPOGRAPHY = importlib.util.module_from_spec(TYPOGRAPHY_SPEC)
TYPOGRAPHY_SPEC.loader.exec_module(TYPOGRAPHY)
PAGE_CONTEXT_SCRIPT = ENGINE_ROOT / "page_context.py"
PAGE_CONTEXT_SPEC = importlib.util.spec_from_file_location(
    "catalyst_frame_pack_page_context", PAGE_CONTEXT_SCRIPT
)
assert PAGE_CONTEXT_SPEC is not None and PAGE_CONTEXT_SPEC.loader is not None
PAGE_CONTEXT = importlib.util.module_from_spec(PAGE_CONTEXT_SPEC)
sys.modules[PAGE_CONTEXT_SPEC.name] = PAGE_CONTEXT
PAGE_CONTEXT_SPEC.loader.exec_module(PAGE_CONTEXT)
GEOMETRY_SCRIPT = ENGINE_ROOT.parent / "plan" / "page_geometry_context.py"
GEOMETRY_SPEC = importlib.util.spec_from_file_location(
    "catalyst_frame_pack_page_geometry", GEOMETRY_SCRIPT
)
assert GEOMETRY_SPEC is not None and GEOMETRY_SPEC.loader is not None
GEOMETRY = importlib.util.module_from_spec(GEOMETRY_SPEC)
sys.modules[GEOMETRY_SPEC.name] = GEOMETRY
GEOMETRY_SPEC.loader.exec_module(GEOMETRY)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class TemplateFramePackTests(unittest.TestCase):
    def test_inventory_parses_shared_layout_and_master_once(self) -> None:
        from unittest.mock import patch
        from collections import Counter
        reads = Counter()
        original = IMPORT_MANIFEST.load_xml_from_zip
        def count(archive, part):
            reads[part] += 1
            return original(archive, part)
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "shared.pptx"
            pns = IMPORT_MANIFEST.NS["p"]
            rns = IMPORT_MANIFEST.NS["r"]
            relns = IMPORT_MANIFEST.NS["rel"]
            def rel(kind, target):
                return f'<Relationships xmlns="{relns}"><Relationship Id="rId1" Type="{rns}/{kind}" Target="{target}"/></Relationships>'
            with zipfile.ZipFile(source, "w") as package:
                package.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
                package.writestr("ppt/presentation.xml", f'<p:presentation xmlns:p="{pns}" xmlns:r="{rns}"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst>' + ''.join(f'<p:sldId id="{256+i}" r:id="rId1"/>' for i in range(20)) + '</p:sldIdLst></p:presentation>')
                package.writestr("ppt/_rels/presentation.xml.rels", rel("slide", "slides/slide1.xml"))
                package.writestr("ppt/slides/slide1.xml", f'<p:sld xmlns:p="{pns}"><p:cSld><p:spTree/></p:cSld></p:sld>')
                package.writestr("ppt/slides/_rels/slide1.xml.rels", rel("slideLayout", "../slideLayouts/slideLayout1.xml"))
                package.writestr("ppt/slideLayouts/slideLayout1.xml", f'<p:sldLayout xmlns:p="{pns}"><p:cSld><p:spTree/></p:cSld></p:sldLayout>')
                package.writestr("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rel("slideMaster", "../slideMasters/slideMaster1.xml"))
                package.writestr("ppt/slideMasters/slideMaster1.xml", f'<p:sldMaster xmlns:p="{pns}"><p:cSld><p:spTree/></p:cSld></p:sldMaster>')
            with patch.object(IMPORT_MANIFEST, "load_xml_from_zip", count):
                manifest = IMPORT_MANIFEST.build_manifest(source, Path(directory), export_assets=False)
        self.assertEqual(20, len(manifest["slides"]))
        self.assertTrue(manifest["slides"])
        shared = {part: count for part, count in reads.items() if part.startswith(("ppt/slideLayouts/", "ppt/slideMasters/"))}
        self.assertTrue(shared)
        self.assertTrue(all(count == 1 for count in shared.values()), shared)

    def test_body_safe_area_prefers_layout_title_over_generic_master_title(self) -> None:
        slide = {
            "placeholders": [
                {"semanticRole": "title", "geometry": None},
            ],
            "textRegions": [],
        }
        layout = {
            "placeholders": [
                {
                    "semanticRole": "title",
                    "geometry": {"x": 212, "y": 23, "width": 826, "height": 61},
                },
            ],
        }
        master = {
            "placeholders": [
                {
                    "semanticRole": "title",
                    "geometry": {"x": 88, "y": 38, "width": 1104, "height": 139},
                },
                {
                    "semanticRole": "body",
                    "geometry": {"x": 88, "y": 192, "width": 1104, "height": 457},
                },
            ],
        }

        title, content = COMPILE._safe_areas(
            "body", slide, layout, master, 1280, 720
        )

        self.assertEqual(
            {"x": 212, "y": 23, "width": 826, "height": 61},
            title,
        )
        self.assertEqual(
            {"x": 88, "y": 192, "width": 1104, "height": 457},
            content,
        )

    @staticmethod
    def _write_typography_fixture(project: Path, *, slide_count: int = 1) -> Path:
        (project / "analysis/pptx-layouts").mkdir(parents=True)
        (project / "spec_lock.md").write_text(
            """# Execution Lock
## typography
- font_family: Arial, KaiTi
- title_family: Arial, KaiTi
- body_family: Arial, KaiTi
- title_latin_family: Arial
- title_east_asian_family: KaiTi
- body_latin_family: Arial
- body_east_asian_family: KaiTi
""",
            encoding="utf-8",
        )
        output = project / "out.pptx"
        theme = """<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:fontScheme name="Fixture"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface="KaiTi"/><a:cs typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface="KaiTi"/><a:cs typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>"""
        presentation = """<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>"""
        slide = """<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="571500" y="381000"/><a:ext cx="7620000" cy="571500"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400"/><a:t>Fixture title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"""
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("ppt/presentation.xml", presentation)
            archive.writestr("ppt/theme/theme1.xml", theme)
            for number in range(1, slide_count + 1):
                archive.writestr(f"ppt/slides/slide{number}.xml", slide)
        return output

    def test_layout_evidence_is_generated_from_and_bound_to_current_export(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project, slide_count=2)
            receipt = project / "exports/current_export_receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "output": {
                            "path": output.relative_to(project).as_posix(),
                            "sha256": sha256(output),
                        },
                    }
                ),
                encoding="utf-8",
            )

            manifest = TYPOGRAPHY.generate_layout_evidence(project, output)

            self.assertEqual([1, 2], [item["slide"] for item in manifest["slides"]])
            self.assertEqual(sha256(output), manifest["pptx_sha256"])
            self.assertEqual(sha256(receipt), manifest["export_receipt_sha256"])
            layout = json.loads(
                (project / "analysis/pptx-layouts/P01.layout.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("Fixture title", layout["elements"][0]["text"])
            self.assertEqual(32.0, layout["elements"][0]["paragraphs"][0]["runs"][0]["fontSize"])

            output.write_bytes(output.read_bytes() + b"stale")
            failures = TYPOGRAPHY._layout_evidence_failures(
                project,
                output,
                project / "analysis/pptx-layouts",
                sorted((project / "analysis/pptx-layouts").glob("*.layout.json")),
            )
            self.assertTrue(any(item["id"] == "stale-layout-evidence-pptx" for item in failures))

    def test_cli_project_defaults_to_generated_layout_evidence_directory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project)
            receipt = project / "exports/current_export_receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "output": {
                            "path": output.relative_to(project).as_posix(),
                            "sha256": sha256(output),
                        },
                    }
                ),
                encoding="utf-8",
            )
            TYPOGRAPHY.generate_layout_evidence(project, output)

            report = TYPOGRAPHY.validate_project(project, output)

            self.assertFalse(
                any(item["id"] == "missing-slide-layout-evidence" for item in report["failures"]),
                report,
            )

    def test_compiler_contract_is_v7(self) -> None:
        self.assertEqual(COMPILE.COMPILER_VERSION, "7")

    def test_visual_typography_matches_semantic_title_below_legacy_top_band(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project)
            receipt = project / "exports/current_export_receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "output": {
                            "path": output.relative_to(project).as_posix(),
                            "sha256": sha256(output),
                        },
                    }
                ),
                encoding="utf-8",
            )
            TYPOGRAPHY.generate_layout_evidence(project, output)
            layout_path = project / "analysis/pptx-layouts/P01.layout.json"
            layout = json.loads(layout_path.read_text(encoding="utf-8"))
            layout["elements"][0]["bbox"][1] = 157.0
            layout_path.write_text(json.dumps(layout), encoding="utf-8")
            manifest_path = project / "analysis/pptx-layouts/manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["slides"][0]["sha256"] = sha256(layout_path)
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            (project / "svg_output").mkdir()
            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text id="pptx-title-01" data-pptx-role="title">Fixture title</text>'
                '</svg>',
                encoding="utf-8",
            )

            report = TYPOGRAPHY.validate_project(project, output)

            self.assertFalse(
                any(item["id"] == "title-too-small" for item in report["failures"]),
                report,
            )
            self.assertEqual(32.0, report["slides"][0]["title_px"])

    def test_visual_typography_requires_layout_evidence_for_every_slide(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project, slide_count=2)

            report = TYPOGRAPHY.validate(
                SimpleNamespace(
                    pptx=str(output),
                    layouts_dir=str(project / "analysis/pptx-layouts"),
                    project=str(project),
                    chinese_font="KaiTi",
                    latin_font="Arial",
                    min_title_px=28.0,
                    target_title_px=34.0,
                    min_body_median_px=13.0,
                    cover_slides="",
                    title_exceptions="",
                )
            )

            failure = next(
                item for item in report["failures"]
                if item["id"] == "missing-slide-layout-evidence"
            )
            self.assertEqual([1, 2], failure["slides"])
            self.assertEqual("failed", report["status"])

    def test_visual_typography_warns_on_small_first_content_title(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project)
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"slide_number": 1, "role": "content"}]}),
                encoding="utf-8",
            )
            (project / "analysis/pptx-layouts/P01.layout.json").write_text(
                json.dumps(
                    {
                        "slide": {"slide": 1},
                        "elements": [
                            {
                                "text": "第一页内容标题",
                                "bbox": [60, 40, 800, 50],
                                "paragraphs": [
                                    {
                                        "resolvedTextStyle": {"fontSize": 26},
                                        "runs": [{"fontSize": 26}],
                                    }
                                ],
                            },
                            {
                                "text": "正文",
                                "bbox": [60, 150, 800, 40],
                                "paragraphs": [
                                    {
                                        "resolvedTextStyle": {"fontSize": 16},
                                        "runs": [{"fontSize": 16}],
                                    }
                                ],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            report = TYPOGRAPHY.validate(
                SimpleNamespace(
                    pptx=str(output),
                    layouts_dir=str(project / "analysis/pptx-layouts"),
                    project=None,
                    chinese_font="KaiTi",
                    latin_font="Arial",
                    min_title_px=TYPOGRAPHY.MIN_TITLE_PX,
                    target_title_px=TYPOGRAPHY.TARGET_TITLE_PX,
                    min_body_median_px=TYPOGRAPHY.MIN_BODY_MEDIAN_PX,
                    target_body_median_px=TYPOGRAPHY.TARGET_BODY_MEDIAN_PX,
                    cover_slides="",
                    title_exceptions="",
                )
            )

            self.assertEqual("passed", report["status"], report)
            warning = next(
                item for item in report["warnings"]
                if item["id"] == "title-below-target" and item["slide"] == 1
            )
            self.assertEqual(28.0, warning["review_floor"])
            self.assertEqual(26.0, warning["actual"])

    def test_visual_typography_accepts_export_quantized_12_5px_as_warning(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = self._write_typography_fixture(project)
            layouts = project / "analysis/pptx-layouts"
            (layouts / "P01.layout.json").write_text(
                json.dumps(
                    {
                        "slide": {"slide": 1},
                        "elements": [
                            {
                                "text": "标题",
                                "bbox": [60, 40, 800, 50],
                                "paragraphs": [{"runs": [{"fontSize": 32.0}]}],
                            },
                            {
                                "text": "正文",
                                "bbox": [60, 150, 800, 40],
                                "paragraphs": [{"runs": [{"fontSize": 12.533}]}],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            report = TYPOGRAPHY.validate(
                SimpleNamespace(
                    pptx=str(output),
                    layouts_dir=str(layouts),
                    project=None,
                    chinese_font="KaiTi",
                    latin_font="Arial",
                    min_title_px=28.0,
                    target_title_px=34.0,
                    min_body_median_px=TYPOGRAPHY.MIN_BODY_MEDIAN_PX,
                    target_body_median_px=TYPOGRAPHY.TARGET_BODY_MEDIAN_PX,
                    cover_slides="",
                    title_exceptions="",
                )
            )

            self.assertEqual("passed", report["status"], report)
            self.assertFalse(
                any(item["id"] == "body-too-small" for item in report["failures"])
            )
            self.assertTrue(
                any(item["id"] == "body-below-target" for item in report["warnings"])
            )

            layout = json.loads((layouts / "P01.layout.json").read_text(encoding="utf-8"))
            layout["elements"][1]["paragraphs"][0]["runs"][0]["fontSize"] = 12.49
            (layouts / "P01.layout.json").write_text(
                json.dumps(layout),
                encoding="utf-8",
            )
            report = TYPOGRAPHY.validate(
                SimpleNamespace(
                    pptx=str(output),
                    layouts_dir=str(layouts),
                    project=None,
                    chinese_font="KaiTi",
                    latin_font="Arial",
                    min_title_px=28.0,
                    target_title_px=34.0,
                    min_body_median_px=TYPOGRAPHY.MIN_BODY_MEDIAN_PX,
                    target_body_median_px=TYPOGRAPHY.TARGET_BODY_MEDIAN_PX,
                    cover_slides="",
                    title_exceptions="",
                )
            )
            self.assertEqual("passed", report["status"], report)
            warning = next(
                item for item in report["warnings"]
                if item["id"] == "body-below-target"
            )
            self.assertEqual(TYPOGRAPHY.MIN_BODY_MEDIAN_PX, warning["review_floor"])
            self.assertEqual(12.49, warning["actual"])

    def test_role_selection_is_narrow_required_and_unique(self) -> None:
        valid = {
            "schema": COMPILE.SELECTION_SCHEMA,
            "roles": {
                "cover": 1,
                "body": 8,
                "toc": None,
                "section": 12,
                "ending": None,
            },
        }
        self.assertEqual([], COMPILE._selection_issues(valid, 20))
        valid["roles"]["cover"] = None
        valid["roles"]["ending"] = 8
        issues = COMPILE._selection_issues(valid, 20)
        self.assertTrue(any("cover: required" in item for item in issues))
        self.assertTrue(any("ending: source slide is already assigned" in item for item in issues))

    def test_automatic_role_selection_uses_bounded_positional_signals(self) -> None:
        pages = [
            {
                "index": 1,
                "page_type_candidate": "cover_candidate",
                "text_samples": ["再融资项目建议书", "二〇二六年八月"],
                "shape_count": 8,
            },
            {
                "index": 2,
                "page_type_candidate": "toc_candidate",
                "text_samples": ["目录", "第一章 项目背景 3", "第二章 交易方案 8"],
                "shape_count": 12,
            },
            {
                "index": 3,
                "page_type_candidate": "chapter_candidate",
                "text_samples": ["第一章", "项目背景"],
                "shape_count": 6,
            },
            {
                "index": 4,
                "page_type_candidate": "content_candidate",
                "text_samples": ["项目概览", "交易背景", "核心诉求", "初步判断"],
                "shape_count": 22,
            },
            {
                "index": 5,
                "page_type_candidate": "content_candidate",
                "text_samples": ["后续工作安排", "本周完成材料清单"],
                "shape_count": 18,
            },
            {
                "index": 6,
                "page_type_candidate": "ending_candidate",
                "text_samples": ["谢谢", "联系方式"],
                "shape_count": 5,
            },
        ]

        selection = COMPILE.select_roles({"slide_count": len(pages), "pages": pages})

        self.assertEqual(
            {"cover": 1, "body": 4, "toc": 2, "section": 3, "ending": 6},
            selection["roles"],
        )

    def test_automatic_role_selection_leaves_optional_roles_absent(self) -> None:
        pages = [
            {
                "index": 1,
                "page_type_candidate": "cover_candidate",
                "text_samples": ["公司介绍"],
                "shape_count": 5,
            },
            {
                "index": 2,
                "page_type_candidate": "content_candidate",
                "text_samples": ["公司概览", "业务结构", "财务表现", "竞争优势"],
                "shape_count": 20,
            },
            {
                "index": 3,
                "page_type_candidate": "content_candidate",
                "text_samples": ["近期经营情况", "收入增长", "利润改善", "现金流稳定"],
                "shape_count": 18,
            },
        ]

        selection = COMPILE.select_roles({"slide_count": len(pages), "pages": pages})

        self.assertEqual(
            {"cover": 1, "body": 2, "toc": None, "section": None, "ending": None},
            selection["roles"],
        )

    def test_body_cleaning_removes_local_title_band_and_business_region(self) -> None:
        source = ET.fromstring(
            """
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
              <rect id="background" x="0" y="0" width="1280" height="720"/>
              <g id="title-band" data-pptx-frame="40 30 1200 90"><rect width="1200" height="90"/><text>Old title</text></g>
              <g id="inherited-title-rule" data-pptx-layer="layout" data-pptx-frame="40 115 1200 4"><rect width="1200" height="4"/></g>
              <g id="business-chart" data-pptx-frame="100 180 1080 420"><rect width="1080" height="420"/><text>Revenue</text></g>
              <g id="footer" data-pptx-frame="40 670 1200 20"><path d="M0 0L1200 0"/></g>
            </svg>
            """
        )
        cleaned = COMPILE._clean_slide_local(
            source,
            role="body",
            title_area={"x": 40, "y": 30, "width": 1200, "height": 90},
            content_area={"x": 80, "y": 150, "width": 1120, "height": 500},
            header_bottom=124,
            width=1280,
            height=720,
        )
        ids = {item.get("id") for item in cleaned}
        self.assertIn("background", ids)
        self.assertNotIn("title-band", ids)
        self.assertIn("inherited-title-rule", ids)
        self.assertIn("footer", ids)
        self.assertNotIn("business-chart", ids)
        self.assertFalse(
            any(item.tag.rsplit("}", 1)[-1] == "text" for item in cleaned.iter())
        )

    def test_header_bottom_closes_the_gap_between_title_and_content_safe_areas(self) -> None:
        layout = ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<rect data-pptx-frame="0 89.9 1280 4.8" width="1280" height="4.8"/>'
            '</svg>'
        )
        source = ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<rect id="background" x="0" y="0" width="1280" height="720"/>'
            '<rect id="stale-blue-bar" data-pptx-frame="120 113.5 566 34.4"/>'
            '<g id="business" data-pptx-frame="88 192 1104 457"/>'
            '<path id="footer" data-pptx-frame="40 675 1200 2"/>'
            '</svg>'
        )
        title = {"x": 212, "y": 23, "width": 826, "height": 61}
        content = {"x": 88, "y": 192, "width": 1104, "height": 457}

        header_bottom = COMPILE._derive_header_bottom(
            title,
            content,
            layout,
            ET.fromstring('<svg xmlns="http://www.w3.org/2000/svg"/>'),
            1280,
            720,
        )
        cleaned = COMPILE._clean_slide_local(
            source,
            role="body",
            title_area=title,
            content_area=content,
            header_bottom=header_bottom,
            width=1280,
            height=720,
        )

        self.assertAlmostEqual(94.7, header_bottom, places=1)
        self.assertEqual(
            {"background", "footer"},
            {item.get("id") for item in cleaned if item.get("id")},
        )
        self.assertEqual(
            [],
            COMPILE._slide_local_cleanliness_issues(
                cleaned,
                header_bottom=header_bottom,
                content_area=content,
                width=1280,
                height=720,
            ),
        )

    def test_body_content_safe_area_is_rebased_from_the_resolved_header(self) -> None:
        content = {"x": 88, "y": 192, "width": 1104, "height": 457}

        rebased = COMPILE._rebase_body_content_area(
            content,
            header_bottom=94.7,
            width=1280,
            height=720,
        )

        self.assertEqual(88, rebased["x"])
        self.assertEqual(1104, rebased["width"])
        self.assertLessEqual(rebased["y"], 120)
        self.assertEqual(649, rebased["y"] + rebased["height"])
        self.assertGreater(rebased["height"], content["height"])

        portrait = COMPILE._rebase_body_content_area(
            {"x": 48, "y": 400, "width": 624, "height": 500},
            header_bottom=120,
            width=720,
            height=960,
        )
        self.assertEqual(154, portrait["y"])
        self.assertEqual(900, portrait["y"] + portrait["height"])

    def test_inherited_master_and_layout_text_is_removed_before_composition(self) -> None:
        for source in (
            '<svg xmlns="http://www.w3.org/2000/svg"><g><text>Confidential</text><path d="M0 0L1 1"/></g></svg>',
            '<svg xmlns="http://www.w3.org/2000/svg"><text>Old section name</text><rect width="10" height="10"/></svg>',
        ):
            root = ET.fromstring(source)
            COMPILE._strip_text(root)
            self.assertFalse(
                any(item.tag.rsplit("}", 1)[-1] == "text" for item in root.iter())
            )
            self.assertTrue(
                any(
                    item.tag.rsplit("}", 1)[-1] in {"path", "rect"}
                    for item in root.iter()
                )
            )

    def test_static_brand_lockup_text_is_preserved_without_encoded_metadata(self) -> None:
        root = ET.fromstring(
            """
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
              <g id="brand-lockup" data-pptx-object="group"
                 data-pptx-shape-scope="layout" data-pptx-layer="layout"
                 data-pptx-frame="1092.9 34 206.8 37">
                <path data-pptx-frame="1174.2 35.7 118.1 35.3"
                      d="M1174 35L1292 35L1280 70L1162 70Z" fill="#0055A4"/>
                <g data-pptx-object="text" data-pptx-shape-scope="layout"
                   data-pptx-frame="1092.9 34 206.8 32.3"
                   data-pptx-text-sha256="abc">
                  <metadata data-pptx-part="txbody" data-pptx-encoding="base64">c2VjcmV0</metadata>
                  <text>国泰海通  投资银行</text>
                </g>
              </g>
              <g id="central-label" data-pptx-object="group"
                 data-pptx-shape-scope="layout" data-pptx-frame="500 35 220 35">
                <rect width="220" height="35" fill="#0055A4"/>
                <text>Old section name</text>
              </g>
            </svg>
            """
        )

        COMPILE._mark_static_brand_labels(
            root,
            role="body",
            title_area={"x": 212, "y": 23, "width": 826, "height": 61},
            content_area={"x": 88, "y": 119, "width": 1104, "height": 530},
            header_bottom=94.73,
            width=1280,
            height=720,
        )
        COMPILE._strip_text(root, preserve_static_brand=True)

        brand = next(item for item in root.iter() if item.get("id") == "brand-lockup")
        central = next(item for item in root.iter() if item.get("id") == "central-label")
        self.assertEqual("true", brand.get("data-catalyst-static-brand-label"))
        self.assertEqual(
            ["国泰海通  投资银行"],
            [
                "".join(item.itertext()).strip()
                for item in brand.iter()
                if item.tag.rsplit("}", 1)[-1] == "text"
            ],
        )
        self.assertIsNone(central.get("data-catalyst-static-brand-label"))
        self.assertFalse(
            any(item.tag.rsplit("}", 1)[-1] == "text" for item in central.iter())
        )
        self.assertFalse(
            any(
                item.tag.rsplit("}", 1)[-1] == "metadata"
                and item.get("data-pptx-part") == "txbody"
                for item in root.iter()
            )
        )
        self.assertFalse(
            any(item.get("data-pptx-text-sha256") is not None for item in root.iter())
        )

    def test_retained_slide_shell_is_promoted_and_encoded_text_is_removed(self) -> None:
        root = ET.fromstring(
            """
            <svg xmlns="http://www.w3.org/2000/svg">
              <g data-pptx-shape-scope="slide" data-pptx-text-sha256="abc">
                <rect width="10" height="10" data-pptx-part="geometry-detail"/>
                <metadata data-pptx-part="txbody" data-pptx-encoding="base64">c2VjcmV0</metadata>
                <text>secret</text>
              </g>
            </svg>
            """
        )

        COMPILE._strip_text(root)
        COMPILE._promote_slide_shell_to_layout(root)

        group = list(root)[0]
        self.assertEqual("layout", group.get("data-pptx-layer"))
        self.assertEqual("layout", group.get("data-pptx-shape-scope"))
        self.assertIsNone(group.get("data-pptx-text-sha256"))
        self.assertFalse(
            any(
                item.tag.rsplit("}", 1)[-1] in {"text", "metadata"}
                for item in group.iter()
            )
        )
        flattened = COMPILE._flatten_promoted_slide_shell(root, "layout-body")
        self.assertEqual(["rect"], [item.tag.rsplit("}", 1)[-1] for item in flattened])
        self.assertEqual("layout", list(flattened)[0].get("data-pptx-layer"))
        self.assertIsNone(list(flattened)[0].get("data-pptx-part"))

    def test_source_slide_resolves_the_role_frame_not_its_layout_definition(self) -> None:
        rows = [
            {
                "prototype": "frame_body.svg",
                "page_type": "body",
                "source_slide": 8,
                "master": "master-content",
                "layout": "layout-body",
            },
            {
                "prototype": "layout_layout-body.svg",
                "page_type": "layout-definition",
                "master": "master-content",
                "layout": "layout-body",
            },
        ]

        self.assertEqual(
            "frame_body",
            PLAN.materialized_prototype(8, "master-content", "layout-body", rows),
        )

    def test_root_structural_atoms_drop_internal_conversion_markers(self) -> None:
        root = ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<path data-pptx-layer="layout" data-pptx-part="geometry-detail" '
            'data-pptx-preview-sha256="abc" d="M0 0L1 1"/>'
            '</svg>'
        )

        COMPILE._sanitize_structural_atoms(root)

        atom = list(root)[0]
        self.assertIsNone(atom.get("data-pptx-part"))
        self.assertIsNone(atom.get("data-pptx-preview-sha256"))

    def test_cover_safe_area_uses_the_original_title_and_date_region(self) -> None:
        title, _content = COMPILE._safe_areas(
            "cover",
            {
                "textRegions": [
                    {"geometry": {"x": 80, "y": 420, "width": 700, "height": 120}},
                    {"geometry": {"x": 320, "y": 620, "width": 420, "height": 40}},
                ],
                "placeholders": [],
            },
            {
                "placeholders": [
                    {
                        "semanticRole": "title",
                        "geometry": {"x": 60, "y": 30, "width": 900, "height": 80},
                    }
                ]
            },
            {},
            1280,
            720,
        )

        self.assertEqual(
            {"x": 80, "y": 420, "width": 700, "height": 240},
            title,
        )
        self.assertIsNone(_content)

    def make_pack(self, base: Path) -> Path:
        root = base / "frame-pack"
        (root / "frames").mkdir(parents=True)
        (root / "native").mkdir()
        (root / "profile").mkdir()
        for role, master, layout in (
            ("cover", "master-brand", "layout-cover"),
            ("body", "master-content", "layout-body"),
            ("section", "master-brand", "layout-section"),
        ):
            title_area = "80,50,1120,100"
            content_area = ' data-catalyst-content-safe-area="80,180,1120,460"' if role == "body" else ""
            header_bottom = ' data-catalyst-header-bottom="160"' if role == "body" else ""
            (root / f"frames/{role}.svg").write_text(
                (
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                    f'data-catalyst-frame-clean="true" data-catalyst-frame-role="{role}" '
                    f'data-pptx-master="{master}" data-pptx-layout="{layout}" '
                    f'data-catalyst-title-safe-area="{title_area}"'
                    f'{content_area}{header_bottom}/>'
                ),
                encoding="utf-8",
            )
        (root / "native/native_structure.json").write_text(
            json.dumps(
                {
                    "source": {"sha256": "a" * 64},
                    "slideSize": {
                        "width_emu": 12192000,
                        "height_emu": 6858000,
                        "width_px": 1280,
                        "height_px": 720,
                    },
                    "masters": [
                        {
                            "key": "master-brand",
                            "name": "Brand Master",
                            "theme": {
                                "fonts": {
                                    "majorLatin": "Arial",
                                    "minorLatin": "Arial",
                                    "majorScriptHans": "KaiTi",
                                    "minorScriptHans": "KaiTi",
                                }
                            },
                            "layoutKeys": ["layout-cover", "layout-section"],
                        },
                        {
                            "key": "master-content",
                            "name": "Content Master",
                            "theme": {
                                "fonts": {
                                    "majorLatin": "Arial",
                                    "minorLatin": "Arial",
                                    "majorScriptHans": "KaiTi",
                                    "minorScriptHans": "KaiTi",
                                }
                            },
                            "layoutKeys": ["layout-body"],
                        },
                    ],
                    "slides": [
                        {
                            "index": 1,
                            "masterKey": "master-brand",
                            "layoutKey": "layout-cover",
                        },
                        {
                            "index": 8,
                            "masterKey": "master-content",
                            "layoutKey": "layout-body",
                        },
                        {
                            "index": 12,
                            "masterKey": "master-brand",
                            "layoutKey": "layout-section",
                        },
                    ],
                    "layouts": [
                        {"key": "layout-cover", "masterKey": "master-brand"},
                        {"key": "layout-body", "masterKey": "master-content"},
                        {"key": "layout-section", "masterKey": "master-brand"},
                    ],
                }
            )
            + "\n",
            encoding="utf-8",
        )
        (root / "profile/brand_profile.json").write_text(
            json.dumps(
                {
                    "surface_mode": "light",
                    "theme": {
                        "fonts": {
                            "majorLatin": "Arial",
                            "minorLatin": "Arial",
                            "majorScriptHans": "KaiTi",
                            "minorScriptHans": "KaiTi",
                        }
                    },
                }
            )
            + "\n",
            encoding="utf-8",
        )
        files = []
        for path in sorted(item for item in root.rglob("*") if item.is_file()):
            files.append(
                {
                    "path": path.relative_to(root).as_posix(),
                    "sha256": sha256(path),
                    "size_bytes": path.stat().st_size,
                }
            )
        manifest = {
            "schema": MODULE.SCHEMA,
            "compiler_version": COMPILE.COMPILER_VERSION,
            "source_pptx": {"sha256": "a" * 64, "size_bytes": 12345},
            "slide_size": {"width_px": 1280, "height_px": 720},
            "roles": {
                "cover": self.frame(1, "master-brand", "layout-cover", "cover", title=True),
                "body": self.frame(
                    8,
                    "master-content",
                    "layout-body",
                    "body",
                    title=True,
                    content=True,
                ),
                "toc": None,
                "section": self.frame(
                    12,
                    "master-brand",
                    "layout-section",
                    "section",
                    title=True,
                ),
                "ending": None,
            },
            "native_structure": "native/native_structure.json",
            "brand_profile": "profile/brand_profile.json",
            "files": files,
            "timings_ms": {"inventory": 120, "role_selection": 300, "compile": 400},
        }
        (root / MODULE.MANIFEST_NAME).write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        return root

    def resize_pack(
        self,
        root: Path,
        width: int,
        height: int,
        *,
        width_emu: int | None = None,
        height_emu: int | None = None,
    ) -> None:
        for path in (root / "frames").glob("*.svg"):
            text = path.read_text(encoding="utf-8")
            text = text.replace('viewBox="0 0 1280 720"', f'viewBox="0 0 {width} {height}"')
            path.write_text(text, encoding="utf-8")
        manifest_path = root / MODULE.MANIFEST_NAME
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["slide_size"] = {"width_px": width, "height_px": height}
        native_path = root / str(manifest["native_structure"])
        native = json.loads(native_path.read_text(encoding="utf-8"))
        native["slideSize"] = {
            "width_emu": width_emu if width_emu is not None else width * 9525,
            "height_emu": height_emu if height_emu is not None else height * 9525,
            "width_px": width,
            "height_px": height,
        }
        native_path.write_text(
            json.dumps(native, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        for row in manifest["files"]:
            path = root / row["path"]
            row["sha256"] = sha256(path)
            row["size_bytes"] = path.stat().st_size
        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    @staticmethod
    def frame(
        source_slide: int,
        master: str,
        layout: str,
        role: str,
        *,
        title: bool = False,
        content: bool = False,
    ) -> dict[str, object]:
        return {
            "source_slide": source_slide,
            "master_key": master,
            "layout_key": layout,
            "prototype": f"frames/{role}.svg",
            "title_safe_area": (
                {"x": 80, "y": 50, "width": 1120, "height": 100} if title else None
            ),
            "content_safe_area": (
                {"x": 80, "y": 180, "width": 1120, "height": 460} if content else None
            ),
            "header_bottom": 160 if role == "body" else None,
            "protected_asset_sha256": [],
        }

    def test_valid_bounded_pack_passes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            self.assertEqual([], MODULE.validate_pack(root))

    def test_theme_manifest_retains_simplified_chinese_script_fonts(self) -> None:
        root = ET.fromstring(
            f'''<a:theme xmlns:a="{IMPORT_MANIFEST.NS["a"]}">
            <a:themeElements><a:fontScheme>
              <a:majorFont><a:latin typeface="Corbel"/><a:ea typeface=""/><a:cs typeface=""/>
                <a:font script="Hans" typeface="华文楷体"/></a:majorFont>
              <a:minorFont><a:latin typeface="Corbel"/><a:ea typeface=""/><a:cs typeface=""/>
                <a:font script="Hans" typeface="华文楷体"/></a:minorFont>
            </a:fontScheme></a:themeElements></a:theme>'''
        )

        fonts = IMPORT_MANIFEST.parse_theme(root)["fonts"]

        self.assertEqual("Corbel", fonts["majorLatin"])
        self.assertEqual("华文楷体", fonts["majorScriptHans"])
        self.assertEqual("华文楷体", fonts["minorScriptHans"])
        self.assertNotIn("majorEastAsia", fonts)

    def test_frame_font_contract_prefers_selected_body_runs_over_theme_defaults(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "template.pptx"
            drawing_ns = "http://schemas.openxmlformats.org/drawingml/2006/main"
            slide_xml = (
                f'<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                f'xmlns:a="{drawing_ns}"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r>'
                '<a:rPr><a:latin typeface="Times New Roman"/>'
                '<a:ea typeface="华文楷体"/><a:cs typeface="Times New Roman"/></a:rPr>'
                '<a:t>正文 2026</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
            )
            layout_xml = (
                f'<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" '
                f'xmlns:a="{drawing_ns}"><p:cSld><p:spTree>'
                '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/>'
                '<p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:lstStyle>'
                '<a:lvl1pPr><a:defRPr><a:latin typeface="Aptos Display"/>'
                '<a:ea typeface="方正小标宋简体"/></a:defRPr></a:lvl1pPr>'
                '</a:lstStyle></p:txBody></p:sp>'
                '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/>'
                '<p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:lstStyle>'
                '<a:lvl1pPr><a:defRPr><a:latin typeface="Times New Roman"/>'
                '<a:ea typeface="华文楷体"/></a:defRPr></a:lvl1pPr>'
                '</a:lstStyle></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>'
            )
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("ppt/slides/slide4.xml", slide_xml)
                archive.writestr("ppt/slideLayouts/slideLayout17.xml", layout_xml)
            manifest = {
                "theme": {"fonts": {"majorLatin": "Corbel", "minorLatin": "Corbel"}},
                "slides": [
                    {
                        "index": 4,
                        "slidePath": "ppt/slides/slide4.xml",
                        "layoutPath": "ppt/slideLayouts/slideLayout17.xml",
                    }
                ],
            }

            contract = COMPILE._effective_font_contract(
                source,
                manifest,
                {"cover": 1, "body": 4, "toc": None, "section": None, "ending": None},
            )

            assert contract is not None
            self.assertEqual("selected-slide-layout-role-fonts", contract["authority"])
            self.assertEqual("Aptos Display", contract["major"]["latin"])
            self.assertEqual("方正小标宋简体", contract["major"]["east_asian"])
            self.assertEqual("Times New Roman", contract["minor"]["latin"])
            self.assertEqual("华文楷体", contract["minor"]["east_asian"])
            self.assertNotIn("Corbel", json.dumps(contract, ensure_ascii=False))

    def test_typography_gate_prefers_frame_font_contract_over_master_theme(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            path = Path(raw) / "native_structure.json"
            path.write_text(
                json.dumps(
                    {
                        "fontContract": {
                            "major": {"latin": "Times New Roman", "east_asian": "华文楷体", "cs": "Times New Roman"},
                            "minor": {"latin": "Times New Roman", "east_asian": "华文楷体", "cs": "Times New Roman"},
                        },
                        "masters": [
                            {"theme": {"fonts": {"majorLatin": "Corbel", "minorLatin": "Corbel"}}}
                        ],
                    }
                ),
                encoding="utf-8",
            )
            failures: list[dict] = []

            contract = TYPOGRAPHY._theme_fonts_from_native(path, failures)

            self.assertEqual([], failures)
            self.assertEqual("Times New Roman", contract["major"]["latin"])
            self.assertEqual("华文楷体", contract["minor"]["east_asian"])

    def test_planning_prefers_frame_font_contract_over_master_theme(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "template_source").mkdir()
            (project / "analysis").mkdir()
            (project / "template_source/template_manifest.json").write_text(
                json.dumps(
                    {
                        "template_graph_policy": "compiled-frame-pack",
                        "source_pptx_sha256": "a" * 64,
                    }
                ),
                encoding="utf-8",
            )
            (project / "analysis/template_profile_input.json").write_text(
                json.dumps(
                    {
                        "source_pptx_sha256": "a" * 64,
                        "native": {
                            "font_contract": {
                                "major": {"latin": "Times New Roman", "east_asian": "华文楷体", "cs": "Times New Roman"},
                                "minor": {"latin": "Times New Roman", "east_asian": "华文楷体", "cs": "Times New Roman"},
                            },
                            "masters": [
                                {"theme": {"fonts": {"majorLatin": "Corbel", "minorLatin": "Corbel"}}}
                            ],
                        },
                    }
                ),
                encoding="utf-8",
            )

            contract = PROJECT_MANAGER._compiled_frame_pack_theme_font_contract(project)

            assert contract is not None
            self.assertTrue(contract.enforce)
            self.assertEqual("Times New Roman", contract.major.latin)
            self.assertEqual("华文楷体", contract.minor.ea)

    def test_composed_frame_uses_exact_native_emu_canvas(self) -> None:
        svg_tag = f"{{{COMPILE.MIRROR.SVG_NS}}}svg"
        master_root = ET.Element(svg_tag)
        ET.SubElement(
            master_root,
            f"{{{COMPILE.MIRROR.SVG_NS}}}rect",
            {
                "x": "0",
                "y": "0",
                "width": "1122.13333",
                "height": "794",
                "fill": "#ffffff",
            },
        )

        frame = COMPILE.MIRROR._compose_template(
            native={
                "slideSize": {
                    "width_emu": 10688320,
                    "height_emu": 7562850,
                }
            },
            master={"key": "master_05", "name": "Master"},
            layout={
                "key": "layout_55",
                "name": "Layout",
                "showMasterShapes": True,
            },
            master_root=master_root,
            layout_root=ET.Element(svg_tag),
            slide=None,
            slide_root=None,
            slot_plans=[],
        )

        self.assertEqual("0 0 1122.13333 794", frame.get("viewBox"))
        self.assertEqual("1122.13333", frame.get("width"))
        self.assertEqual("794", frame.get("height"))

    def test_selected_frame_pack_canvas_overrides_ppt169_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            workspace = Path(raw)
            root = self.make_pack(workspace / "ppt-pro-inputs/template")
            self.resize_pack(
                root,
                1122,
                794,
                width_emu=10688320,
                height_emu=7562850,
            )
            (workspace / "ppt-pro-inputs/manifest.json").write_text(
                json.dumps(
                    {
                        "inputs": [
                            {
                                "role": "template",
                                "relativePath": (
                                    "ppt-pro-inputs/template/frame-pack/frame-pack.json"
                                ),
                                "framePackIdentity": {
                                    "sourceSha256": "a" * 64,
                                    "compilerVersion": COMPILE.COMPILER_VERSION,
                                },
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            project = workspace / "company_ppt169_20260811"
            project.mkdir()

            canvas = PROJECT_MANAGER.resolve_project_canvas(
                project,
                fallback_format="ppt169",
            )

            self.assertEqual((1122, 794), (canvas.width, canvas.height))
            self.assertEqual("0 0 1122.13333 794", canvas.viewbox)
            self.assertEqual("task-frame-pack", canvas.source)
            self.assertIsNone(canvas.format_key)

            created = Path(
                PROJECT_MANAGER.ProjectManager().init_project(
                    "company-new",
                    "ppt169",
                    base_dir=str(workspace),
                    emit_summary=False,
                )
            )
            readme = (created / "README.md").read_text(encoding="utf-8")
            self.assertIn("Template native (1122.13333×794)", readme)
            self.assertIn("0 0 1122.13333 794", readme)
            self.assertIn("Canvas authority: task-frame-pack", readme)

    def test_project_canvas_defaults_to_ppt169_without_a_template(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw) / "company_ppt169_20260811"
            project.mkdir()

            canvas = PROJECT_MANAGER.resolve_project_canvas(project)

            self.assertEqual((1280, 720), (canvas.width, canvas.height))
            self.assertEqual("registered-format:ppt169", canvas.source)

    def test_install_projects_safe_areas_into_the_existing_template_contracts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            base = Path(raw)
            root = self.make_pack(base)
            project = base / "project"
            project.mkdir()

            INSTALL.install(root, project)

            manifest = json.loads(
                (project / "template_source/template_manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            execution = json.loads(
                (project / "templates/template_execution_manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            cover = next(
                item for item in manifest["prototypes"] if item["page_type"] == "cover"
            )
            execution_cover = next(
                item for item in execution["templates"] if item["page_type"] == "cover"
            )
            self.assertEqual(
                {"x": 80, "y": 50, "width": 1120, "height": 100},
                cover["title_safe_area"],
            )
            self.assertEqual(
                cover["title_safe_area"], execution_cover["title_safe_area"]
            )
            body = next(
                item for item in manifest["prototypes"] if item["page_type"] == "body"
            )
            execution_body = next(
                item for item in execution["templates"] if item["page_type"] == "body"
            )
            self.assertEqual(160, body["header_bottom"])
            self.assertEqual(160, execution_body["header_bottom"])

    def test_safe_geometry_is_projected_into_context_and_authoring_scaffold(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "templates").mkdir()
            prototype = project / "templates/frame_body.svg"
            prototype.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-catalyst-frame-role="body" '
                'data-catalyst-title-safe-area="212,23,826,61" '
                'data-catalyst-content-safe-area="88,192,1104,457" '
                'data-catalyst-header-bottom="95"/>',
                encoding="utf-8",
            )
            geometry = PAGE_CONTEXT._prototype_safe_geometry(prototype)
            (project / "analysis").mkdir()
            (project / "analysis/template_inheritance_plan.json").write_text(
                json.dumps(
                    {
                        "pages": [
                            {
                                "page": "P01",
                                "source_prototype": "frame_body",
                                "materialized_prototype": "frame_body",
                                "master_key": "master-1",
                                "master_name": "Master",
                                "layout_key": "layout-1",
                                "layout_name": "Layout",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            binding = GEOMETRY.load_template_binding(project, "P01")
            scaffold = GEOMETRY.build_geometry_contract(
                "P01",
                "analysis",
                template_binding=binding,
            )

            self.assertEqual(95.0, geometry["header_bottom"])
            self.assertEqual(
                {"x": 212.0, "y": 23.0, "width": 826.0, "height": 61.0},
                geometry["title_safe_area"],
            )
            self.assertEqual(geometry["title_safe_area"], binding["title_safe_area"])
            self.assertEqual("body", binding["frame_role"])
            required = " ".join(scaffold["svg_authoring_contract"]["required"])
            self.assertIn("title_safe_area as a layout guide", required)
            self.assertIn("not authority to rewrite the title", required)
            self.assertIn("editable connector", required)
            self.assertEqual(
                "88,192,1104,457",
                scaffold["content_page"]["root_attributes"][
                    "data-layout-content-box"
                ],
            )
            self.assertIn("must match the full compiled content safe area", required)

    def test_install_normalizes_layout_shape_minimum_from_exportable_frame_atoms(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            base = Path(raw)
            root = self.make_pack(base)
            body = root / "frames/body.svg"
            body.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                'data-catalyst-frame-clean="true" data-catalyst-frame-role="body" '
                'data-catalyst-title-safe-area="80,50,1120,100" '
                'data-catalyst-content-safe-area="80,180,1120,460" '
                'data-catalyst-header-bottom="160" '
                'data-pptx-master="master-content" data-pptx-layout="layout-body">'
                '<rect data-pptx-layer="master" x="0" y="0" width="1280" height="720"/>'
                '<rect data-pptx-layer="layout" x="0" y="0" width="1280" height="20"/>'
                '<path data-pptx-layer="layout" d="M0 20 L100 20"/>'
                '<image data-pptx-layer="layout" href="data:image/png;base64,"/>'
                '</svg>',
                encoding="utf-8",
            )
            native_path = root / "native/native_structure.json"
            native = json.loads(native_path.read_text(encoding="utf-8"))
            next(
                item for item in native["layouts"] if item["key"] == "layout-body"
            )["drawableShapeCount"] = 4
            native_path.write_text(
                json.dumps(native, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            manifest_path = root / MODULE.MANIFEST_NAME
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            for row in manifest["files"]:
                path = root / row["path"]
                row["sha256"] = sha256(path)
                row["size_bytes"] = path.stat().st_size
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            project = base / "project"
            project.mkdir()

            INSTALL.install(root, project)

            installed = json.loads(
                (project / "template_source/import/native_structure.json").read_text(
                    encoding="utf-8"
                )
            )
            body_layout = next(
                item for item in installed["layouts"] if item["key"] == "layout-body"
            )
            self.assertEqual(3, body_layout["drawableShapeCount"])

    def test_install_publishes_brand_recompose_catalog_and_retains_provenance(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            base = Path(raw)
            root = self.make_pack(base)
            project = base / "project"
            project.mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )

            INSTALL.install(root, project)

            manifest = json.loads(
                (project / "template_source/template_manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            execution = json.loads(
                (project / "templates/template_execution_manifest.json").read_text(
                    encoding="utf-8"
                )
            )
            installed_pack = json.loads(
                (project / "template_source/frame-pack.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertTrue(
                all("source_slide" not in item for item in manifest["prototypes"])
            )
            self.assertEqual(
                {1, 8, 12},
                {
                    item["source_slide"]
                    for item in installed_pack["roles"].values()
                    if item is not None
                },
            )
            self.assertEqual(
                {1, 8, 12},
                {
                    item["source_slide"]
                    for item in execution["templates"]
                    if item["page_type"] != "layout-definition"
                },
            )

            schema = PLANNING.planning_completion_schema(project)
            reference = schema["properties"]["slides"]["properties"]["P02"]["$ref"]
            properties = schema["$defs"][reference.rsplit("/", 1)[-1]]["properties"]
            self.assertEqual(
                {"title", "key_message", "fact_ids", "visual_intent", "question", "page_necessity", "explanation", "implication", "evidence_groups", "density_budget", "numeric_anchor_exception"},
                set(properties),
            )
            self.assertNotIn("prototype_choice", properties)

            self.assertEqual([], list(project.rglob("*.pptx")))
            fonts = PROJECT_MANAGER._planning_theme_font_contract(
                project,
                structured_template=True,
            )
            self.assertIsNotNone(fonts)
            self.assertEqual("Arial", fonts.major.latin)
            self.assertEqual("KaiTi", fonts.major.ea)
            self.assertEqual("Arial", fonts.minor.latin)
            self.assertEqual("KaiTi", fonts.minor.ea)

            profile = json.loads(
                (project / "analysis/template_brand_profile.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("KaiTi", profile["typography"]["title"])
            self.assertEqual("KaiTi", profile["typography"]["body"])

            native_path = project / "template_source/import/native_structure.json"
            plan_path = project / "analysis/template_inheritance_plan.json"
            plan_path.write_text(
                json.dumps(
                    {
                        "application": {
                            "theme_policy": "preserve-source",
                            "source_graph_policy": "compiled-frame-pack",
                        },
                        "source": {
                            "pptx": "template_source/frame-pack-source-not-materialized.pptx",
                            "native_structure": "template_source/import/native_structure.json",
                        },
                        "source_fingerprints": {
                            "native_structure": sha256(native_path),
                        },
                    }
                ),
                encoding="utf-8",
            )
            typography_failures: list[dict] = []
            template_fonts, _plan, font_source = TYPOGRAPHY._template_font_contract(
                project,
                typography_failures,
            )
            self.assertEqual([], typography_failures)
            self.assertEqual(native_path.resolve(), font_source)
            self.assertEqual("KaiTi", template_fonts["major"]["east_asian"])
            self.assertEqual("KaiTi", template_fonts["minor"]["east_asian"])

            contract = SCALE.structured_template_contract_requirements(
                project=project,
                template_workspace=project / "templates",
                source_workspace=project / "template_source",
                template_manifest_path=(
                    project / "template_source/template_manifest.json"
                ),
                import_workspace=project / "template_source/import",
                execution_manifest=(
                    project / "templates/template_execution_manifest.json"
                ),
                template_graph_policy="compiled-frame-pack",
            )
            self.assertFalse(contract["source_pptx_required"])
            self.assertFalse(
                any(path.suffix.casefold() == ".pptx" for path in contract["required"])
            )
            self.assertIn(
                project / ".catalyst-template-registry-receipt.json",
                contract["required"],
            )
            self.assertIn(
                project / "template_source/frame-pack.json",
                contract["required"],
            )

            legacy = SCALE.structured_template_contract_requirements(
                project=project,
                template_workspace=project / "templates",
                source_workspace=project / "template_source",
                template_manifest_path=(
                    project / "template_source/template_manifest.json"
                ),
                import_workspace=project / "template_source/import",
                execution_manifest=(
                    project / "templates/template_execution_manifest.json"
                ),
                template_graph_policy="preserve-complete",
            )
            self.assertTrue(legacy["source_pptx_required"])
            self.assertIn(
                project / "template_source/import/source_template.pptx",
                legacy["required"],
            )

    def test_required_roles_and_safe_areas_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            path = root / MODULE.MANIFEST_NAME
            payload = json.loads(path.read_text(encoding="utf-8"))
            payload["roles"]["cover"] = None
            payload["roles"]["body"]["content_safe_area"] = None
            path.write_text(json.dumps(payload), encoding="utf-8")

            issues = MODULE.validate_pack(root)

            self.assertTrue(any("cover: required frame is missing" in item for item in issues))
            self.assertTrue(any("body requires title and content safe areas" in item for item in issues))

    def test_hash_path_and_svg_identity_drift_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            manifest_path = root / MODULE.MANIFEST_NAME
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            payload["files"][0]["sha256"] = "b" * 64
            payload["roles"]["section"]["prototype"] = "../outside.svg"
            manifest_path.write_text(json.dumps(payload), encoding="utf-8")
            (root / "frames/body.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" data-catalyst-frame-clean="false"/>',
                encoding="utf-8",
            )

            issues = MODULE.validate_pack(root)

            self.assertTrue(any("does not match the file" in item for item in issues))
            self.assertTrue(any("normalized forward-slash relative path" in item for item in issues))
            self.assertTrue(any("data-catalyst-frame-clean" in item for item in issues))

    def test_encoded_source_text_and_slide_scope_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            frame_path = root / "frames/body.svg"
            frame_path.write_text(
                (
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                    'data-catalyst-frame-clean="true" data-catalyst-frame-role="body" '
                    'data-pptx-master="master-content" data-pptx-layout="layout-body">'
                    '<g data-pptx-shape-scope="slide">'
                    '<metadata data-pptx-part="txbody">c2VjcmV0</metadata>'
                    '</g></svg>'
                ),
                encoding="utf-8",
            )
            manifest_path = root / MODULE.MANIFEST_NAME
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            row = next(item for item in payload["files"] if item["path"] == "frames/body.svg")
            row["sha256"] = sha256(frame_path)
            row["size_bytes"] = frame_path.stat().st_size
            manifest_path.write_text(json.dumps(payload), encoding="utf-8")

            issues = MODULE.validate_pack(root)

            self.assertTrue(any("Slide-local layers" in item for item in issues))
            self.assertTrue(any("encoded source text" in item for item in issues))

    def test_clean_frame_allows_only_explicit_static_brand_text(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            frame_path = root / "frames/body.svg"
            frame_path.write_text(
                (
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                    'data-catalyst-frame-clean="true" data-catalyst-frame-role="body" '
                    'data-pptx-master="master-content" data-pptx-layout="layout-body" '
                    'data-catalyst-title-safe-area="80,50,1120,100" '
                    'data-catalyst-content-safe-area="80,180,1120,460" '
                    'data-catalyst-header-bottom="160">'
                    '<g data-catalyst-static-brand-label="true" data-pptx-object="group" '
                    'data-pptx-layer="layout" data-pptx-shape-scope="layout">'
                    '<path d="M0 0L10 0L10 10Z"/><text>国泰海通  投资银行</text>'
                    '</g></svg>'
                ),
                encoding="utf-8",
            )
            manifest_path = root / MODULE.MANIFEST_NAME
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            row = next(item for item in payload["files"] if item["path"] == "frames/body.svg")
            row["sha256"] = sha256(frame_path)
            row["size_bytes"] = frame_path.stat().st_size
            manifest_path.write_text(json.dumps(payload), encoding="utf-8")

            issues = MODULE.validate_pack(root)

            self.assertFalse(any("must not contain source text" in item for item in issues))
            frame_path.write_text(
                frame_path.read_text(encoding="utf-8").replace(
                    ' data-catalyst-static-brand-label="true"', ""
                ),
                encoding="utf-8",
            )
            row["sha256"] = sha256(frame_path)
            row["size_bytes"] = frame_path.stat().st_size
            manifest_path.write_text(json.dumps(payload), encoding="utf-8")

            issues = MODULE.validate_pack(root)

            self.assertTrue(any("must not contain source text" in item for item in issues))

    def test_duplicate_source_role_and_undeclared_file_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = self.make_pack(Path(raw))
            manifest_path = root / MODULE.MANIFEST_NAME
            payload = json.loads(manifest_path.read_text(encoding="utf-8"))
            payload["roles"]["section"]["source_slide"] = 8
            manifest_path.write_text(json.dumps(payload), encoding="utf-8")
            (root / "unexpected.bin").write_bytes(b"unexpected")

            issues = MODULE.validate_pack(root)

            self.assertTrue(any("assigned to another role" in item for item in issues))
            self.assertTrue(any("undeclared file unexpected.bin" in item for item in issues))


if __name__ == "__main__":
    unittest.main()
