#!/usr/bin/env python3
"""Boundary: deterministic PPT Pro aspect-aware review regression tests."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile

from PIL import Image


SKILL_ROOT = Path(__file__).resolve().parents[3] / "skills" / "catalyst-ppt-pro"
ENGINE_ROOT = SKILL_ROOT / "scripts" / "presentation_engine"
VALIDATE_ROOT = SKILL_ROOT / "scripts" / "validate"
sys.path.insert(0, str(ENGINE_ROOT))


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


VISUAL_REVIEW = load_module("aspect_visual_review_tested", ENGINE_ROOT / "visual_review.py")
# Use the production package import: media uses relative preview-font imports.
# Loading it as an unrelated top-level alias breaks the real render path.
MEDIA = importlib.import_module("svg_to_pptx.pptx_package.media")
VISIBLE_GATE = load_module(
    "aspect_visible_gate_tested",
    VALIDATE_ROOT / "visual_diversity_review_gate.py",
)
REFINEMENT_CLOSEOUT = load_module(
    "aspect_refinement_closeout_tested",
    VALIDATE_ROOT / "refinement_closeout.py",
)
AUTHORING_PROVENANCE = load_module(
    "aspect_authoring_provenance_tested",
    VALIDATE_ROOT / "authoring_provenance_gate.py",
)
EXECUTION_FIDELITY = load_module(
    "aspect_execution_fidelity_tested",
    VALIDATE_ROOT / "execution_fidelity_gate.py",
)
EXPORT_SURFACE = load_module(
    "aspect_export_surface_tested",
    VALIDATE_ROOT / "export_surface_gate.py",
)
GOLDEN_PARITY = load_module(
    "aspect_golden_parity_tested",
    VALIDATE_ROOT / "golden_parity_gate.py",
)
GENERATION_ROUTE = load_module(
    "aspect_generation_route_tested",
    VALIDATE_ROOT / "generation_route_gate.py",
)
LAYOUT_DIVERSITY = load_module(
    "aspect_layout_diversity_tested",
    VALIDATE_ROOT / "layout_diversity_gate.py",
)


def png_bytes(width: int, height: int) -> bytes:
    stream = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(stream, format="PNG")
    return stream.getvalue()


def write_minimal_pptx(path: Path, width_emu: int, height_emu: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    presentation = (
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
        'presentationml/2006/main">'
        f'<p:sldSz cx="{width_emu}" cy="{height_emu}" type="custom"/>'
        "</p:presentation>"
    )
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as package:
        package.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        )
        package.writestr("ppt/presentation.xml", presentation)


class AspectAwareReviewTests(unittest.TestCase):
    def test_packaged_renderer_preserves_ratio_when_only_width_is_requested(self) -> None:
        if MEDIA.PNG_RENDERER is None:
            self.skipTest("packaged SVG renderer dependencies are unavailable")
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            source = root / "source.svg"
            output = root / "output.png"
            source.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50" '
                'viewBox="0 0 100 50"><rect width="100" height="50" fill="#2563eb"/></svg>',
                encoding="utf-8",
            )

            self.assertTrue(MEDIA.convert_svg_to_png(source, output, width=200))

            with Image.open(output) as image:
                self.assertEqual((200, 100), image.size)

    def test_validation_rosters_keep_p100_after_p99(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            render_dir = project / "analysis/renders"
            export_render_dir = project / "analysis/export-renders"
            svg_dir.mkdir(parents=True)
            render_dir.mkdir(parents=True)
            export_render_dir.mkdir(parents=True)
            for page in ("P200", "P101", "P100", "P99"):
                (svg_dir / f"{page}.svg").write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                    encoding="utf-8",
                )
                (render_dir / f"{page}.png").write_bytes(b"png")
                (export_render_dir / f"{page}.png").write_bytes(b"png")
            (project / "deck_plan.json").write_text(
                '{"slides": []}\n',
                encoding="utf-8",
            )

            expected_pages = ["P99", "P100", "P101", "P200"]
            self.assertEqual(
                expected_pages,
                [path.stem for path in VISIBLE_GATE.render_files(project)],
            )
            self.assertEqual(
                expected_pages,
                [path.stem for path in VISIBLE_GATE.export_render_files(project)],
            )
            self.assertEqual(
                ["P99", "P100", "P200"],
                VISIBLE_GATE.expected_export_sample_pages(project),
            )
            self.assertFalse(
                hasattr(REFINEMENT_CLOSEOUT, "export_sample_pages"),
                "default Closeout must not select an Office visual-review sample",
            )
            layout = LAYOUT_DIVERSITY.validate_svg_project(project)
            self.assertEqual(
                expected_pages,
                [item["page"] for item in layout["pages"]],
            )

    def test_authoring_provenance_accepts_a_contiguous_p100_roster(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            svg_dir.mkdir(parents=True)
            for page_number in range(100, 0, -1):
                (svg_dir / f"P{page_number:02d}.svg").write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
                    encoding="utf-8",
                )

            report = AUTHORING_PROVENANCE.validate_project(project)

            self.assertNotIn(
                "authored SVG pages must be a contiguous P01..Pn sequence",
                report["failures"],
            )

    def test_execution_fidelity_accepts_numeric_events_through_p100(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            analysis = project / "analysis"
            svg_dir.mkdir(parents=True)
            analysis.mkdir(parents=True)
            artifact = analysis / "shared-evidence.json"
            artifact.write_text("{}\n", encoding="utf-8")
            artifact_hash = hashlib.sha256(artifact.read_bytes()).hexdigest()
            events = []
            for page in ("P99", "P100", "P101", "P200"):
                (svg_dir / f"{page}.svg").write_text("<svg/>\n", encoding="utf-8")
                for stage in EXECUTION_FIDELITY.ORDER:
                    events.append(
                        {
                            "page": page,
                            "stage": stage,
                            "artifact": str(artifact.relative_to(project)),
                            "sha256": artifact_hash,
                        }
                    )
            (analysis / "execution_journal.json").write_text(
                json.dumps(
                    {
                        "schema": EXECUTION_FIDELITY.JOURNAL_SCHEMA,
                        "recording_mode": EXECUTION_FIDELITY.LIVE_MODE,
                        "events": events,
                    }
                ),
                encoding="utf-8",
            )

            report = EXECUTION_FIDELITY.validate_project(
                project,
                authoring_evidence={"status": "passed", "failures": []},
            )

            self.assertNotIn(
                "execution journal page set does not match authored pages",
                report["failures"],
            )
            self.assertNotIn(
                "pages were not executed strictly as Pn context→scaffold→author→render→review→complete",
                report["failures"],
            )

    def test_export_surface_maps_p100_after_p99(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            svg_dir.mkdir(parents=True)
            pages = ["P99", "P100", "P101", "P200"]
            for page in reversed(pages):
                (svg_dir / f"{page}.svg").write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
                    encoding="utf-8",
                )
            pptx = project / "final.pptx"
            slide_xml = (
                '<p:sld xmlns:p="http://schemas.openxmlformats.org/'
                'presentationml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sld>'
            )
            with zipfile.ZipFile(pptx, "w") as package:
                for index in range(1, len(pages) + 1):
                    package.writestr(f"ppt/slides/slide{index}.xml", slide_xml)
            trace_path = project / "final.pptx.trace.json"
            trace_path.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.svg-to-pptx-conversion-trace.v2",
                        "slide_count": len(pages),
                        "output": str(pptx),
                        "output_sha256": EXPORT_SURFACE.sha256(pptx),
                        "slides": [
                            {
                                "slide_num": index,
                                "svg_sha256": EXPORT_SURFACE.sha256(
                                    svg_dir / f"{page}.svg"
                                ),
                                "source_visibility_inventory": [],
                                "events": [],
                            }
                            for index, page in enumerate(pages, start=1)
                        ],
                    }
                ),
                encoding="utf-8",
            )

            report = EXPORT_SURFACE.validate(
                project,
                pptx,
                trace_path,
                project / "missing-clean-base.pptx",
            )

            self.assertEqual(pages, [item["page"] for item in report["pages"]])
            self.assertFalse(
                any(
                    "conversion trace is stale for current SVG bytes" in failure
                    for failure in report["failures"]
                ),
                report["failures"],
            )

    def test_export_surface_accepts_only_receipted_source_replacement(self) -> None:
        cases = (
            ([], "failed"),
            (
                [
                    {
                        "path": "/svg/path[1]",
                        "tag": "path",
                        "id": "growth-arrow",
                    }
                ],
                "passed",
            ),
        )
        for replacements, expected in cases:
            with self.subTest(replacements=replacements), tempfile.TemporaryDirectory() as raw:
                project = Path(raw).resolve()
                svg = project / "svg_output/P01.svg"
                svg.parent.mkdir(parents=True)
                svg.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                    '<path id="growth-arrow" d="M 10 80 C 40 10 80 10 110 80" '
                    'fill="none" stroke="#123456"/>'
                    "</svg>\n",
                    encoding="utf-8",
                )
                pptx = project / "final.pptx"
                slide_xml = (
                    '<p:sld xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld><p:spTree>'
                    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="segment-1"/>'
                    '</p:nvSpPr></p:sp>'
                    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="segment-2"/>'
                    '</p:nvSpPr></p:sp>'
                    "</p:spTree></p:cSld></p:sld>"
                )
                with zipfile.ZipFile(pptx, "w") as package:
                    package.writestr("ppt/slides/slide1.xml", slide_xml)
                trace_path = project / "final.pptx.trace.json"
                trace_path.write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.svg-to-pptx-conversion-trace.v2",
                            "slide_count": 1,
                            "output": str(pptx),
                            "output_sha256": EXPORT_SURFACE.sha256(pptx),
                            "slides": [
                                {
                                    "slide_num": 1,
                                    "svg_sha256": EXPORT_SURFACE.sha256(svg),
                                    "source_visibility_inventory": EXPORT_SURFACE.svg_visibility_facts(svg)[
                                        "source_visibility_inventory"
                                    ],
                                    "preprocess": [
                                        {
                                            "action": "normalize-export-geometry-compatibility",
                                            "source_replacements": replacements,
                                        }
                                    ],
                                    "events": [
                                        {
                                            "tag": "line",
                                            "id": "growth-arrow-segment-01",
                                            "decision": "native",
                                            "shape_id": 2,
                                        },
                                        {
                                            "tag": "line",
                                            "id": "growth-arrow-segment-02",
                                            "decision": "native",
                                            "shape_id": 3,
                                        },
                                    ],
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )

                report = EXPORT_SURFACE.validate(
                    project,
                    pptx,
                    trace_path,
                    project / "missing-clean-base.pptx",
                )

                self.assertEqual(expected, report["pages"][0]["status"])
                missing_conversion = [
                    failure
                    for failure in report["failures"]
                    if "missing conversion events" in failure
                ]
                self.assertEqual(expected == "failed", bool(missing_conversion))

    def test_golden_parity_binds_plan_positions_in_numeric_svg_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            exports = project / "exports"
            svg_dir = project / "svg_output"
            analysis.mkdir(parents=True)
            exports.mkdir(parents=True)
            svg_dir.mkdir(parents=True)
            pages = ["P99", "P100", "P101", "P200"]
            for page in reversed(pages):
                (svg_dir / f"{page}.svg").write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg"><text>'
                    + page
                    + "</text></svg>\n",
                    encoding="utf-8",
                )
            dimensions = {
                "minimum_nonspace_chars": 0,
                "minimum_text_elements": 0,
                "minimum_editable_nodes": 0,
                "maximum_full_slide_raster_count": 0,
                "maximum_consecutive_composition_repeat": 0,
                "minimum_visible_acceptance_ratio": 0,
                "minimum_editable_surface_ratio": 0,
                "minimum_composition_diversity_ratio": 0,
                "representative_review_bound": False,
                "quality_zero_warnings": False,
                "geometry_passed": False,
                "template_inheritance_passed": False,
                "generation_route_inputs_fresh": False,
            }
            (analysis / "golden_parity_profile.json").write_text(
                json.dumps(
                    {
                        "schema": GOLDEN_PARITY.PROFILE_SCHEMA,
                        "template_policy": "brand-neutral",
                        "source_reference": {"sha256": "source"},
                        "dimensions": dimensions,
                        "role_exceptions": ["content"],
                    }
                ),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"role": "content"} for _ in pages]}),
                encoding="utf-8",
            )
            (exports / "svg_quality_report.json").write_text("{}\n", encoding="utf-8")
            (analysis / "layout_geometry_report.json").write_text("{}\n", encoding="utf-8")
            (analysis / "visible_acceptance_report.json").write_text("{}\n", encoding="utf-8")

            report = GOLDEN_PARITY.validate_project(project)

            self.assertEqual(
                [GOLDEN_PARITY.sha256(svg_dir / f"{page}.svg") for page in pages],
                [item["svg_sha256"] for item in report["pages"]],
            )

    def test_generation_route_projects_svg_artifacts_in_numeric_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            svg_dir.mkdir(parents=True)
            pages = ["P99", "P100", "P101", "P200"]
            for page in reversed(pages):
                (svg_dir / f"{page}.svg").write_text("<svg/>\n", encoding="utf-8")
            output = project / "proof.json"

            with (
                mock.patch.object(
                    sys,
                    "argv",
                    ["generation-route", str(project), "--output", str(output)],
                ),
                mock.patch("builtins.print"),
            ):
                self.assertEqual(1, GENERATION_ROUTE.main())

            proof = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(
                pages,
                [Path(path).stem for path in proof["artifacts"]["svg_output"]],
            )

    def test_visual_review_contact_sheet_uses_numeric_page_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg_dir = project / "svg_output"
            render_dir = project / "analysis/renders"
            svg_dir.mkdir(parents=True)
            render_dir.mkdir(parents=True)
            pages = ["P99", "P100", "P101", "P200"]
            for page in reversed(pages):
                (svg_dir / f"{page}.svg").write_text("<svg/>\n", encoding="utf-8")
                (render_dir / f"{page}.png").write_bytes(b"png")
            captured: list[str] = []

            def build_contact_sheet(records: list[dict], _output: Path) -> str:
                captured.extend(Path(str(item["path"])).stem for item in records)
                return "contact-sheet.png"

            with (
                mock.patch.object(
                    sys,
                    "argv",
                    ["visual-review", str(project)],
                ),
                mock.patch.object(VISUAL_REVIEW, "resolve_project_canvas", return_value=object()),
                mock.patch.object(
                    VISUAL_REVIEW,
                    "render_pages_local",
                    return_value=[
                        {"page": f"{page}.svg", "ok": True}
                        for page in pages
                    ],
                ),
                mock.patch.object(
                    VISUAL_REVIEW,
                    "build_contact_sheet",
                    side_effect=build_contact_sheet,
                ),
                mock.patch("builtins.print"),
            ):
                self.assertEqual(0, VISUAL_REVIEW.main())

            self.assertEqual(pages, captured)

    def test_visual_diversity_finding_accepts_p100(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            analysis.mkdir(parents=True)
            diversity = analysis / "layout_diversity_report.json"
            diversity.write_text("{}\n", encoding="utf-8")
            review = analysis / "visual_diversity_review.json"
            fingerprint = {"file_count": 0, "files": [], "contact_sheet": None}
            review.write_text(
                json.dumps(
                    {
                        "schema": VISIBLE_GATE.SCHEMA,
                        "status": "passed",
                        "method": "multimodal-rendered-png-review",
                        "reviewer": "test",
                        "completed_at": "2026-08-27T00:00:00Z",
                        "layout_diversity_report_sha256": VISIBLE_GATE.sha256(diversity),
                        "render_fingerprint": fingerprint,
                        "checks": {
                            name: "passed" for name in VISIBLE_GATE.REQUIRED_CHECKS
                        },
                        "findings": [
                            {
                                "finding_id": "F-100",
                                "pages": ["P100"],
                                "description": "reviewed",
                                "resolution": "resolved",
                                "status": "resolved",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            with (
                mock.patch.object(VISIBLE_GATE, "render_surface_failures", return_value=[]),
                mock.patch.object(
                    VISIBLE_GATE,
                    "render_fingerprint",
                    return_value=fingerprint,
                ),
            ):
                report = VISIBLE_GATE.validate_review(project, review)

            self.assertEqual("passed", report["status"], report["failures"])

    def test_refinement_closeout_has_no_automatic_page_repair_router(self) -> None:
        self.assertFalse(
            hasattr(REFINEMENT_CLOSEOUT, "closeout_failure_next_action"),
            "default Closeout must aggregate diagnostics instead of reopening pages",
        )

    def test_review_raster_preserves_custom_landscape_and_portrait_ratios(self) -> None:
        self.assertEqual(
            (1280, 906),
            VISUAL_REVIEW.review_raster_size(10688320, 7562850),
        )
        self.assertEqual(
            (1280, 960),
            VISUAL_REVIEW.review_raster_size(12192000, 9144000),
        )
        self.assertEqual(
            (960, 1280),
            VISUAL_REVIEW.review_raster_size(6858000, 9144000),
        )

    def test_review_deck_canvas_is_rewritten_to_the_project_native_size(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            deck = Path(raw) / "review.pptx"
            write_minimal_pptx(deck, 12192000, 6858000)
            canvas = VISUAL_REVIEW.ProjectCanvas(
                width=1122,
                height=794,
                name="Template native",
                source="frame-pack",
                width_emu=10688320,
                height_emu=7562850,
            )

            VISUAL_REVIEW.configure_review_deck_canvas(deck, canvas)

            self.assertEqual(
                (10688320, 7562850),
                VISUAL_REVIEW.read_pptx_slide_size_emu(deck),
            )

    def test_publish_rejects_a_decodable_png_with_the_wrong_canvas(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            staged = root / ".P01.part.png"
            output = root / "P01.png"
            staged.write_bytes(png_bytes(1280, 720))

            with self.assertRaisesRegex(
                VISUAL_REVIEW.RenderGeometryError,
                "renderer_canvas_mismatch",
            ):
                VISUAL_REVIEW.publish_render(
                    staged,
                    output,
                    expected_size=(1280, 906),
                )

            self.assertFalse(output.exists())

    def test_export_render_uses_the_receipt_bound_pptx_native_ratio(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            deck = project / "exports/final.pptx"
            output_dir = project / "analysis/export-renders"
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text('<svg viewBox="0 0 1122.13333 794"/>', encoding="utf-8")
            write_minimal_pptx(deck, 10688320, 7562850)
            deck_sha = hashlib.sha256(deck.read_bytes()).hexdigest()
            (project / "exports/current_export_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "passed",
                        "output": {"path": "exports/final.pptx", "sha256": deck_sha},
                    }
                ),
                encoding="utf-8",
            )
            received: dict[str, object] = {}

            def screenshot(
                _deck: Path,
                page_number: int,
                output: Path,
                **kwargs: object,
            ) -> dict[str, object]:
                received.update(kwargs)
                payload = png_bytes(int(kwargs["width"]), int(kwargs["height"]))
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(payload)
                return {
                    "status": "passed",
                    "page": page_number,
                    "renderer": "fixture",
                    "diagnostic_count": 0,
                }

            with (
                mock.patch.object(
                    VISUAL_REVIEW,
                    "render_pptx_page_engine",
                    side_effect=screenshot,
                ),
                mock.patch.object(VISUAL_REVIEW, "is_all_background", return_value=False),
            ):
                records = VISUAL_REVIEW.render_export_pages_engine(
                    project,
                    ["P01.svg"],
                    output_dir,
                )

            self.assertTrue(records[0]["ok"], records[0])
            self.assertEqual(1280, received["width"])
            self.assertEqual(906, received["height"])
            manifest = json.loads((output_dir / "manifest.json").read_text())
            self.assertEqual(
                {"width": 1280, "height": 906},
                manifest["render_size"],
            )
            self.assertEqual(
                {"width_emu": 10688320, "height_emu": 7562850},
                manifest["slide_size"],
            )

    def test_renderer_canvas_diagnostics_are_not_part_of_default_closeout(self) -> None:
        self.assertFalse(
            hasattr(REFINEMENT_CLOSEOUT, "closeout_failure_next_action"),
            "Office raster diagnostics remain an explicit visual-review concern",
        )

    def test_export_surface_gate_rejects_a_tampered_png_canvas(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            deck = project / "exports/final.pptx"
            render_dir = project / "analysis/export-renders"
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text('<svg viewBox="0 0 1122.13333 794"/>', encoding="utf-8")
            write_minimal_pptx(deck, 10688320, 7562850)
            deck_sha = hashlib.sha256(deck.read_bytes()).hexdigest()
            (project / "exports/current_export_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "passed",
                        "output": {"path": "exports/final.pptx", "sha256": deck_sha},
                    }
                ),
                encoding="utf-8",
            )
            render_dir.mkdir(parents=True)
            render = render_dir / "P01.png"
            render.write_bytes(png_bytes(1280, 720))
            (render_dir / "contact-sheet.png").write_bytes(png_bytes(480, 270))
            (render_dir / "manifest.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.export-render-review-surface.v1",
                        "pptx": "exports/final.pptx",
                        "pptx_sha256": deck_sha,
                        "sample_policy": "first-lower-middle-last",
                        "slide_size": {
                            "width_emu": 10688320,
                            "height_emu": 7562850,
                        },
                        "render_size": {"width": 1280, "height": 906},
                        "pages": {
                            "P01.svg": {
                                "pptx_sha256": deck_sha,
                                "page_number": 1,
                                "render": "analysis/export-renders/P01.png",
                                "render_sha256": hashlib.sha256(
                                    render.read_bytes()
                                ).hexdigest(),
                                "render_size": {"width": 1280, "height": 906},
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )

            failures = VISIBLE_GATE.export_render_surface_failures(project)

            self.assertTrue(
                any("renderer_canvas_mismatch" in failure for failure in failures),
                failures,
            )

    @unittest.skipUnless(
        VISUAL_REVIEW.engine_render_smoke_test()["status"] == "passed",
        "packaged renderer dependencies are not installed",
    )
    def test_packaged_engine_renders_the_custom_canvas_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "svg_output/P01.svg"
            source.parent.mkdir(parents=True)
            source.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'viewBox="0 0 1122.13333 794">'
                '<rect width="1122.13333" height="794" fill="white"/>'
                '<rect x="20" y="754" width="1082" height="20" fill="red"/>'
                "</svg>",
                encoding="utf-8",
            )
            canvas = VISUAL_REVIEW.ProjectCanvas(
                width=1122,
                height=794,
                name="Template native",
                source="frame-pack",
                width_emu=10688320,
                height_emu=7562850,
            )

            records = VISUAL_REVIEW.render_pages_local(
                project,
                ["P01.svg"],
                project / "analysis/renders",
                canvas,
            )

            self.assertTrue(records[0]["ok"], records[0])
            self.assertEqual(
                (1122, 794),
                VISUAL_REVIEW.png_dimensions(
                    (project / "analysis/renders/P01.png").read_bytes()
                ),
            )


if __name__ == "__main__":
    unittest.main()
