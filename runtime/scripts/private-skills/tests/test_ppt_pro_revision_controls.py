#!/usr/bin/env python3
"""Tests for deterministic revision cache, timing, and manifest controls.

Boundary: deterministic Skill tests. They may build and inspect fixture PPTX
packages, but they do not call Catalyst product services or own runtime state.
"""

from __future__ import annotations

from contextlib import redirect_stdout
import hashlib
import html
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import tomllib
from types import SimpleNamespace
import unittest
from unittest import mock
import zipfile

from PIL import Image
from pptx import Presentation


def load(relative: str, name: str):
    path = (
        Path(__file__).resolve().parents[3]
        / "skills"
        / "catalyst-ppt-pro"
        / "scripts"
        / relative
    )
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CACHE = load("revision/source_analysis_cache.py", "source_analysis_cache_tested")
TIMING = load("author/workflow_timing.py", "workflow_timing_tested")
MANIFEST = load("validate/revision_manifest_gate.py", "revision_manifest_gate_tested")
RECEIPT = load("revision/revision_receipt.py", "revision_receipt_tested")
INTEGRITY = load("revision/revision_integrity.py", "revision_integrity_tested")
APPLY = load("revision/revision_apply.py", "revision_apply_tested")
CONTEXT = load("revision/revision_context.py", "revision_context_tested")
REVISION_WORKFLOW = load("revision/revision_workflow.py", "revision_workflow_tested")
ENGINE = load("render/catalyst_ppt_engine.py", "catalyst_ppt_engine_tested")


HOST_LIFECYCLE_KEYS = {
    "controller_contract",
    "controller_tool_name",
    "continue_argv",
    "target_agent_ids",
}


def assert_domain_action(test: unittest.TestCase, value: object, path: str = "action") -> None:
    """Reject host Agent lifecycle protocol from task-local revision actions."""
    if isinstance(value, dict):
        forbidden = HOST_LIFECYCLE_KEYS.intersection(value)
        test.assertEqual(set(), forbidden, f"{path} contains host lifecycle keys")
        for key, child in value.items():
            assert_domain_action(test, child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            assert_domain_action(test, child, f"{path}[{index}]")
    elif isinstance(value, str):
        test.assertNotEqual("agent-work", value, f"{path} selects a host lifecycle operation")


def write_pptx(
    path: Path,
    slide_count: int,
    *,
    texts: list[str] | None = None,
    notes: list[str] | None = None,
    theme_fonts: dict[str, str] | None = None,
    run_fonts: list[str | None] | None = None,
    physical_slide_numbers: list[int] | None = None,
    slide_width_emu: int = 12_192_000,
    slide_height_emu: int = 6_858_000,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    slide_texts = texts or [f"slide-{number}" for number in range(1, slide_count + 1)]
    note_texts = notes or [f"note-{number}" for number in range(1, slide_count + 1)]
    run_font_values = run_fonts or [None] * slide_count
    physical_numbers = physical_slide_numbers or list(range(1, slide_count + 1))
    if len(run_font_values) != slide_count or len(physical_numbers) != slide_count:
        raise ValueError("fixture font/part rosters must match slide_count")
    with zipfile.ZipFile(path, "w") as archive:
        slide_ids = "".join(
            f'<p:sldId id="{255 + number}" r:id="rId{number}"/>'
            for number in range(1, slide_count + 1)
        )
        archive.writestr(
            "ppt/presentation.xml",
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
            'presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/'
            f'officeDocument/2006/relationships"><p:sldIdLst>{slide_ids}'
            f'</p:sldIdLst><p:sldSz cx="{slide_width_emu}" '
            f'cy="{slide_height_emu}"/></p:presentation>',
        )
        presentation_rels = "".join(
            '<Relationship '
            f'Id="rId{number}" '
            'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
            f'relationships/slide" Target="slides/slide{physical_numbers[number - 1]}.xml"/>'
            for number in range(1, slide_count + 1)
        )
        archive.writestr(
            "ppt/_rels/presentation.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
            f'relationships">{presentation_rels}</Relationships>',
        )
        if theme_fonts is not None:
            latin = html.escape(theme_fonts.get("latin", "Arial"), quote=True)
            east_asian = html.escape(theme_fonts.get("east_asian", "KaiTi"), quote=True)
            complex_script = html.escape(
                theme_fonts.get("complex_script", latin), quote=True
            )
            archive.writestr(
                "ppt/theme/theme1.xml",
                '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
                '<a:themeElements><a:fontScheme name="Fixture"><a:majorFont>'
                f'<a:latin typeface="{latin}"/><a:ea typeface="{east_asian}"/>'
                f'<a:cs typeface="{complex_script}"/><a:font script="Hans" '
                f'typeface="{east_asian}"/></a:majorFont><a:minorFont>'
                f'<a:latin typeface="{latin}"/><a:ea typeface="{east_asian}"/>'
                f'<a:cs typeface="{complex_script}"/><a:font script="Hans" '
                f'typeface="{east_asian}"/></a:minorFont></a:fontScheme>'
                '</a:themeElements></a:theme>',
            )
            archive.writestr(
                "ppt/slideLayouts/slideLayout1.xml",
                '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/'
                'presentationml/2006/main"><p:cSld/></p:sldLayout>',
            )
            archive.writestr(
                "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                'relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/'
                'officeDocument/2006/relationships/slideMaster" '
                'Target="../slideMasters/slideMaster1.xml"/></Relationships>',
            )
            archive.writestr(
                "ppt/slideMasters/slideMaster1.xml",
                '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/'
                'presentationml/2006/main"><p:cSld/></p:sldMaster>',
            )
            archive.writestr(
                "ppt/slideMasters/_rels/slideMaster1.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                'relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/'
                'officeDocument/2006/relationships/theme" '
                'Target="../theme/theme1.xml"/></Relationships>',
            )
        for number in range(1, slide_count + 1):
            physical_number = physical_numbers[number - 1]
            run_font = run_font_values[number - 1]
            run_properties = (
                '<a:rPr><a:latin typeface="{font}"/><a:ea typeface="{font}"/>'
                '<a:cs typeface="{font}"/></a:rPr>'
            ).format(font=html.escape(run_font, quote=True)) if run_font else ""
            archive.writestr(
                f"ppt/slides/slide{physical_number}.xml",
                '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/'
                '2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/'
                f'2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" '
                f'name="Body"/></p:nvSpPr><p:txBody><a:p><a:r>{run_properties}<a:t>'
                f'{html.escape(slide_texts[number - 1])}'
                "</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>"
                "<p:transition/><p:timing/></p:sld>",
            )
            slide_relationships = (
                '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/'
                'officeDocument/2006/relationships/slideLayout" '
                'Target="../slideLayouts/slideLayout1.xml"/>'
                if theme_fonts is not None else ""
            )
            archive.writestr(
                f"ppt/slides/_rels/slide{physical_number}.xml.rels",
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/'
                'relationships"><Relationship Id="rId1" '
                'Type="http://schemas.openxmlformats.org/officeDocument/2006/'
                f'relationships/notesSlide" Target="../notesSlides/notesSlide{number}.xml"/>'
                f"{slide_relationships}</Relationships>",
            )
            archive.writestr(
                f"ppt/notesSlides/notesSlide{number}.xml",
                '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/'
                '2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/'
                f'2006/main"><p:cSld><a:t>{note_texts[number - 1]}</a:t>'
                "</p:cSld></p:notes>",
            )


def rewrite_members(path: Path, members: dict[str, str]) -> None:
    temporary = path.with_suffix(".rewrite.pptx")
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(temporary, "w") as output:
        for item in source.infolist():
            if item.filename not in members:
                output.writestr(item, source.read(item.filename))
        for name, value in members.items():
            output.writestr(name, value)
    temporary.replace(path)


def record_active_with_final_previews(
    project: Path,
    output: Path,
    plan: Path,
    pages: list[int],
) -> dict[str, object]:
    previews: list[dict[str, object]] = []
    for page in pages:
        path = (
            project
            / "analysis/revision-pages/revision-001"
            / f"P{page:02d}/final-preview.png"
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(f"final-preview-{page}".encode("utf-8"))
        previews.append({
            "output_slide": page,
            "path": path.relative_to(project).as_posix(),
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        })
    return APPLY.record_active_export(
        project,
        output,
        plan,
        final_previews=previews,
    )


class RevisionControlsTest(unittest.TestCase):
    def test_revision_apply_main_preserves_the_original_failure(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            output = io.StringIO()
            with mock.patch.object(
                sys,
                "argv",
                [
                    str(APPLY.__file__),
                    "apply",
                    str(project),
                    str(project / "missing-plan.json"),
                    "--json",
                ],
            ), redirect_stdout(output):
                return_code = APPLY.main()

        payload = json.loads(output.getvalue())
        self.assertEqual(1, return_code)
        self.assertEqual("failed", payload["status"])
        self.assertIn("revision apply plan is missing", payload["failures"][0])

    def test_template_fill_completion_compiles_a_hash_bound_native_plan(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            deck = Presentation()
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            box = slide.shapes.add_textbox(100, 100, 400, 80)
            box.text = "旧标题"
            deck.save(source)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )

            surface = APPLY.inspect_native_edit_surfaces(project, source)
            library = json.loads(Path(surface["library"]).read_text(encoding="utf-8"))
            slot_id = library["slides"][0]["slots"][0]["slot_id"]
            result = REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[{
                    "source_slide": 1,
                    "mutation_kind": "native_edit",
                    "page_purpose": "保持封面作用",
                    "requested_change": "把旧标题替换为新标题",
                    "evidence": "用户明确反馈",
                    "acceptance": "版式和讲稿不变且新标题可回读",
                    "native_edits": [{
                        "kind": "text",
                        "source_slide": 1,
                        "slot_id": slot_id,
                        "text": "新标题",
                    }],
                }],
                insertions=[],
                visual_references=[],
            )

            self.assertEqual("completed", result["status"])
            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            native = manifest["native_fill_plan"]
            plan_path = project / native["path"]
            self.assertEqual(APPLY.sha256(plan_path), native["sha256"])
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
            self.assertEqual("confirmed", plan["status"])
            self.assertEqual("新标题", plan["slides"][0]["replacements"][0]["text"])
            self.assertEqual([], plan["slides"][0]["table_edits"])
            self.assertEqual([], plan["slides"][0]["chart_edits"])
            state = {
                "schema": REVISION_WORKFLOW.SCHEMA,
                "revision": 1,
                "phase": "authoring",
                "route": "template-fill",
                "source": manifest["source"],
                "source_sha256": manifest["source_sha256"],
                "target_slides": [1],
            }
            with mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "capability_preflight",
                return_value={"status": "passed", "failures": []},
            ):
                action = REVISION_WORKFLOW.authoring_action(project, state, manifest)
            self.assertEqual("build-revision-apply-plan", action["kind"])
            self.assertEqual([], action["input_paths"])
            built = APPLY.build_apply_plan(project, revision=1)
            apply_plan = json.loads(Path(built["plan"]).read_text(encoding="utf-8"))
            self.assertEqual(native["path"], apply_plan["native_fill_plan"])
            self.assertEqual(native["sha256"], apply_plan["native_fill_plan_sha256"])
            self.assertEqual([], apply_plan["page_transfers"])

    def test_template_fill_completion_rejects_unproven_text_capacity(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            deck = Presentation()
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            box = slide.shapes.add_textbox(100, 100, 220, 40)
            box.text = "短标题"
            deck.save(source)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            surface = APPLY.inspect_native_edit_surfaces(project, source)
            library = json.loads(Path(surface["library"]).read_text(encoding="utf-8"))
            slot_id = library["slides"][0]["slots"][0]["slot_id"]

            with self.assertRaisesRegex(RuntimeError, "quality equivalence is not proven"):
                REVISION_WORKFLOW.complete_manifest(
                    project,
                    source_edits=[{
                        "source_slide": 1,
                        "mutation_kind": "native_edit",
                        "page_purpose": "保持封面作用",
                        "requested_change": "替换标题",
                        "evidence": "用户明确反馈",
                        "acceptance": "不能改变容量与版式",
                        "native_edits": [{
                            "kind": "text",
                            "source_slide": 1,
                            "slot_id": slot_id,
                            "text": "这是一个明显远远超过原文本框容量并会改变页面平衡的非常非常长的新标题",
                        }],
                    }],
                    insertions=[],
                    visual_references=[],
                )

    def test_template_fill_apply_is_one_native_transaction_with_preview_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            deck = Presentation()
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            box = slide.shapes.add_textbox(100, 100, 400, 80)
            box.text = "旧标题"
            deck.save(source)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            surface = APPLY.inspect_native_edit_surfaces(project, source)
            library = json.loads(Path(surface["library"]).read_text(encoding="utf-8"))
            slot_id = library["slides"][0]["slots"][0]["slot_id"]
            REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[{
                    "source_slide": 1,
                    "mutation_kind": "native_edit",
                    "page_purpose": "保持封面作用",
                    "requested_change": "把旧标题替换为新标题",
                    "evidence": "用户明确反馈",
                    "acceptance": "新标题可回读且页面结构不变",
                    "native_edits": [{
                        "kind": "text",
                        "source_slide": 1,
                        "slot_id": slot_id,
                        "text": "新标题",
                    }],
                }],
                insertions=[],
                visual_references=[],
            )
            built = APPLY.build_apply_plan(project, revision=1)

            def fake_render(_pptx, _page, output, **_kwargs):
                Path(output).write_bytes(b"preview")
                return {"status": "passed", "renderer": "fixture"}

            def fake_readback(_project):
                report = {
                    "schema": "template_fill_pptx_validate.v1",
                    "summary": {"ok": 3, "warn": 0, "error": 0},
                    "results": [],
                }
                APPLY.write_json(project / "validation/validate_report.json", report)
                return report

            with mock.patch.object(
                APPLY,
                "render_pptx_page_engine",
                side_effect=fake_render,
            ), mock.patch.object(
                APPLY,
                "validate_native_project",
                side_effect=fake_readback,
            ):
                result = APPLY.apply(project, Path(built["plan"]))

            self.assertEqual("applied", result["status"])
            self.assertEqual(1, result["native_edit_count"])
            output = Path(result["output"])
            rendered = Presentation(output)
            visible = [shape.text for shape in rendered.slides[0].shapes if hasattr(shape, "text")]
            self.assertIn("新标题", visible)
            preview = APPLY.revision_preview_path(project, 1, 1)
            self.assertEqual(b"preview", preview.read_bytes())
            active = json.loads(
                (project / "analysis/revision_active_export.json").read_text(encoding="utf-8")
            )
            validation = project / active["native_validation"]
            self.assertEqual(APPLY.sha256(validation), active["native_validation_sha256"])
            self.assertEqual([], RECEIPT.active_export_evidence(project, output)[3])
            native_plan = project / json.loads(
                Path(built["plan"]).read_text(encoding="utf-8")
            )["native_fill_plan"]
            native_plan.write_text(
                native_plan.read_text(encoding="utf-8") + " ",
                encoding="utf-8",
            )
            self.assertIn(
                "active native fill plan hash is stale",
                RECEIPT.active_export_evidence(project, output)[3],
            )

    def test_revision_workflow_bootstrap_is_atomic_and_returns_one_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 3)
            context_receipt = project / "analysis/revision-context/context.json"

            def fake_capture(_project):
                CONTEXT.write_json(context_receipt, {
                    "schema": CONTEXT.SCHEMA,
                    "fingerprint": "fixture",
                    "source_pages": [2],
                    "renders": [],
                })
                return {"status": "captured", "receipt": str(context_receipt)}

            with mock.patch.object(REVISION_WORKFLOW.CONTEXT, "capture", side_effect=fake_capture):
                result = REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[2],
                    route="affected-page-regeneration",
                )
                repeated = REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[2],
                    route="affected-page-regeneration",
                )

            self.assertEqual("ready", result["status"])
            self.assertEqual("complete-revision-manifest", result["action"]["kind"])
            self.assertNotIn("alternatives", result)
            self.assertEqual("ready", repeated["status"])
            state = json.loads(
                (project / "analysis/revision_workflow_state.json").read_text(encoding="utf-8")
            )
            self.assertEqual("manifest", state["phase"])
            self.assertEqual(1, state["revision"])
            timing = TIMING.load(project, "reviseExisting")
            self.assertEqual("manifest", timing["stages"][-1]["stage"])
            self.assertEqual("inProgress", timing["stages"][-1]["status"])
            self.assertTrue(result["action"]["forbid_broad_skill_reads"])
            self.assertEqual(
                result["action"]["output_paths"],
                [(project.resolve() / "analysis/revision_manifest.json").as_posix()],
            )

    def test_revision_action_contains_only_ppt_domain_protocol(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 3)
            context_receipt = project / "analysis/revision-context/context.json"

            def fake_capture(_project):
                CONTEXT.write_json(context_receipt, {
                    "schema": CONTEXT.SCHEMA,
                    "fingerprint": "fixture",
                    "source_pages": [2],
                    "renders": [],
                })
                return {"status": "captured", "receipt": str(context_receipt)}

            with mock.patch.object(REVISION_WORKFLOW.CONTEXT, "capture", side_effect=fake_capture):
                result = REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[2],
                    route="affected-page-regeneration",
                )

            assert_domain_action(self, result["action"])

    def test_template_fill_manifest_action_declares_exact_flat_native_edit_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            state = {
                "schema": REVISION_WORKFLOW.SCHEMA,
                "revision": 1,
                "phase": "manifest",
                "route": "template-fill",
            }

            action = REVISION_WORKFLOW.manifest_action(
                project,
                state,
                include_source_summary=False,
            )

            contract = action["completion_schema"]["source_edits"]
            self.assertIn("source_slide", contract)
            self.assertIn("slot_id", contract)
            self.assertIn("table_id", contract)
            self.assertIn("chart_id", contract)
            self.assertIn("Do not wrap selectors in selector/value fields", contract)
            self.assertIn("exact flat keys declared above", action["instruction"])

    def test_revision_workflow_bootstrap_supports_insertion_only_without_fake_target(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 3)
            summary = project / "analysis/revision-context/source-summary.json"

            def fake_inspect(_project):
                summary.parent.mkdir(parents=True, exist_ok=True)
                summary.write_text('{"slides": []}\n', encoding="utf-8")
                return {"status": "captured", "summary": str(summary)}

            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "inspect_source",
                create=True,
                side_effect=fake_inspect,
            ) as inspect, mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                side_effect=AssertionError("page context is deferred until manifest completion"),
            ):
                result = REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[],
                    route="clone-and-fill",
                )

            inspect.assert_called_once_with(project.resolve())
            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual([], manifest["target_slides"])
            self.assertEqual([1, 2, 3], manifest["immutable_slides"])
            self.assertEqual([], manifest["changes"])
            action = result["action"]
            self.assertEqual("complete-revision-manifest", action["kind"])
            self.assertIn(str(summary), action["read_paths"])
            self.assertEqual([], action["input_paths"])
            self.assertEqual([], action["argv"])
            self.assertFalse(action["wait"])
            self.assertIn("completion_command", action)
            self.assertIn("completion_schema", action)
            self.assertEqual(
                {"source_edits", "insertions", "visual_references"},
                set(action["completion_schema"]),
            )

    def test_revision_workflow_completion_writes_valid_insertion_only_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            reference = project / "references/new-pages.pptx"
            write_pptx(source, 3)
            write_pptx(reference, 2)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[],
                route="clone-and-fill",
            )

            result = REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[],
                insertions=[
                    {
                        "placement": "append_end",
                        "visual_reference_slide": 3,
                        "page_purpose": "补充第一项已给材料",
                        "requested_change": "保留参考内容并沿用原稿视觉语言",
                        "evidence": "用户上传参考稿 P01",
                        "acceptance": "新增页可编辑且原三页保持不变",
                    },
                    {
                        "placement": "append_end",
                        "visual_reference_slide": 3,
                        "page_purpose": "补充第二项已给材料",
                        "requested_change": "保留参考内容并沿用原稿视觉语言",
                        "evidence": "用户上传参考稿 P02",
                        "acceptance": "新增页可编辑且原三页保持不变",
                    },
                ],
                visual_references=[{
                    "pptx": "references/new-pages.pptx",
                    "pages": [1, 2],
                    "purpose": "内容与构图依据",
                }],
            )

            self.assertEqual("completed", result["status"])
            self.assertEqual("passed", MANIFEST.validate(project)["status"])
            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual([], manifest["target_slides"])
            self.assertEqual([1, 2, 3], manifest["immutable_slides"])
            self.assertEqual([3], manifest["neighbor_slides"])
            self.assertEqual([], manifest["allowed_surfaces"])
            self.assertEqual(
                [4, 5], [item["output_slide"] for item in manifest["insertions"]]
            )
            self.assertEqual({4, 5}, APPLY.editable_output_slides(manifest))

    def test_revision_semantic_intent_derives_append_end_scope_and_excludes_visual_reference(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 8)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="clone-and-fill",
            )

            result = REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[],
                insertions=[
                    {
                        "placement": "append_end",
                        "visual_reference_slide": 1,
                        "page_purpose": f"新增第{number}页",
                        "requested_change": "在原稿末尾追加新页面",
                        "evidence": "用户提供的新页面要求",
                        "acceptance": "原稿八页保持不变且新增页可编辑",
                    }
                    for number in range(1, 4)
                ],
                visual_references=[{
                    "source_slide": 1,
                    "purpose": "只参考视觉语言，不修改原页",
                }],
            )

            self.assertEqual("completed", result["status"])
            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual([], manifest["target_slides"])
            self.assertEqual(list(range(1, 9)), manifest["immutable_slides"])
            self.assertEqual(
                [9, 10, 11],
                [item["output_slide"] for item in manifest["insertions"]],
            )
            self.assertEqual(
                {9, 10, 11},
                APPLY.editable_output_slides(manifest),
            )
            self.assertNotIn(1, APPLY.editable_output_slides(manifest))

    def test_revision_semantic_intent_rejects_noop_target_and_ambiguous_append_end(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 3)
            MANIFEST.scaffold(project, source, route="clone-and-fill")

            with self.assertRaisesRegex(RuntimeError, "mutation_kind"):
                REVISION_WORKFLOW.complete_manifest(
                    project,
                    source_edits=[{
                        "source_slide": 1,
                        "mutation_kind": "no_change",
                        "page_purpose": "仅作视觉参照",
                        "requested_change": "保持不变",
                        "evidence": "用户要求",
                        "acceptance": "页面不变",
                    }],
                    insertions=[],
                    visual_references=[],
                )

            with self.assertRaisesRegex(RuntimeError, "append_end"):
                REVISION_WORKFLOW.complete_manifest(
                    project,
                    source_edits=[],
                    insertions=[{
                        "placement": "append_end",
                        "after_source_slide": 1,
                        "visual_reference_slide": 1,
                        "page_purpose": "新增页面",
                        "requested_change": "追加到末尾",
                        "evidence": "用户要求",
                        "acceptance": "必须位于末尾",
                    }],
                    visual_references=[],
                )

    def test_revision_manifest_compiler_maps_source_targets_after_insertions(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 3)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[2],
                route="affected-page-regeneration",
            )

            REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[
                    {
                        "source_slide": 2,
                        "mutation_kind": "content_edit",
                        "page_purpose": "更新原第二页",
                        "requested_change": "替换目标内容",
                        "evidence": "用户反馈",
                        "acceptance": "目标页更新且其他原页不变",
                    },
                ],
                insertions=[
                    {
                        "placement": "after_source_slide",
                        "after_source_slide": 1,
                        "visual_reference_slide": 1,
                        "page_purpose": "补一页前置信息",
                        "requested_change": "新增决策背景",
                        "evidence": "用户补充材料",
                        "acceptance": "新增页可编辑",
                    },
                ],
                visual_references=[],
            )

            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual([2], manifest["target_slides"])
            self.assertEqual([1, 3], manifest["immutable_slides"])
            self.assertEqual(2, manifest["insertions"][0]["output_slide"])
            self.assertEqual("P03", manifest["changes"][0]["location"])
            self.assertEqual("P02", manifest["changes"][1]["location"])
            self.assertEqual({2, 3}, APPLY.editable_output_slides(manifest))

    def test_revision_workflow_advances_to_persistent_affected_page_authoring(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 3)
            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                return_value={"status": "captured"},
            ):
                REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[2],
                    route="affected-page-regeneration",
                )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新公司能力页",
                "requested_change": "替换一张图和两项数字",
                "evidence": "用户上传资料",
                "acceptance": "页面可编辑且其他页不变",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            context_path = project / "analysis/revision-context/context.json"
            context_path.parent.mkdir(parents=True, exist_ok=True)
            context_path.write_text("{}", encoding="utf-8")

            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                return_value={"status": "reused", "receipt": str(context_path)},
            ), mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "capability_preflight",
                return_value={"status": "passed", "renderer": "fixture", "failures": []},
            ):
                result = REVISION_WORKFLOW.advance(project)

            self.assertEqual("author-affected-pages", result["action"]["kind"])
            self.assertEqual(["P02"], result["action"]["pages"])
            self.assertTrue(
                result["action"]["plan_path"].endswith("revision-plans/revision-001.json")
            )
            self.assertTrue(
                any("revision-pages/revision-001/P02" in path for path in result["action"]["output_paths"])
            )
            self.assertTrue(result["action"]["forbid_broad_skill_reads"])

    def test_revision_workflow_authors_insertions_one_page_at_a_time_without_fake_target(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            reference = project / "references/new-pages.pptx"
            write_pptx(source, 3)
            write_pptx(reference, 2)
            REVISION_WORKFLOW.bootstrap(
                project,
                source,
                target_slides=[],
                route="clone-and-fill",
            )

            def fake_capture(_project):
                receipt = project / "analysis/revision-context/context.json"
                receipt.parent.mkdir(parents=True, exist_ok=True)
                receipt.write_text('{"renders": []}\n', encoding="utf-8")
                return {"status": "captured", "receipt": str(receipt)}

            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                side_effect=fake_capture,
            ), mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "capability_preflight",
                return_value={"status": "passed", "renderer": "fixture", "failures": []},
            ):
                completed = REVISION_WORKFLOW.complete_manifest(
                    project,
                    source_edits=[],
                    insertions=[
                        {
                            "placement": "append_end",
                            "visual_reference_slide": 3,
                            "page_purpose": "补充第一页",
                            "requested_change": "沿用原稿视觉语言",
                            "evidence": "用户参考稿 P01",
                            "acceptance": "新增页可编辑且原页不变",
                        },
                        {
                            "placement": "append_end",
                            "visual_reference_slide": 3,
                            "page_purpose": "补充第二页",
                            "requested_change": "沿用原稿视觉语言",
                            "evidence": "用户参考稿 P02",
                            "acceptance": "新增页可编辑且原页不变",
                        },
                    ],
                    visual_references=[{
                        "pptx": "references/new-pages.pptx",
                        "pages": [1, 2],
                        "purpose": "内容与构图依据",
                    }],
                )

            action = completed["next_action"]
            self.assertEqual("author-affected-pages", action["kind"])
            self.assertEqual(["P04"], action["pages"])
            self.assertEqual(["P05"], action["remaining_pages"])
            self.assertTrue(action["output_paths"][0].endswith("P04/candidate.svg"))
            self.assertEqual(
                [action["output_paths"][0]],
                action["input_paths"],
            )
            self.assertIn("build-candidate", action["completion_command"])
            self.assertNotIn("P01", json.dumps(action))

    def test_revision_workflow_fails_closed_before_authoring_without_writeback(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 1)
            REVISION_WORKFLOW.bootstrap(
                project,
                source,
                target_slides=[1],
                route="affected-page-regeneration",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新封面",
                "requested_change": "修改标题",
                "evidence": "用户反馈",
                "acceptance": "原生可编辑",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                return_value={"status": "captured"},
            ), mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "capability_preflight",
                return_value={
                    "status": "failed",
                    "renderer": None,
                    "failures": ["packaged renderer is unavailable"],
                    "next_action": "stop-before-authoring",
                },
            ):
                result = REVISION_WORKFLOW.advance(project)

            self.assertEqual("revision-writeback-blocked", result["action"]["kind"])
            self.assertEqual(
                ["packaged renderer is unavailable"],
                result["action"]["failures"],
            )
            self.assertEqual([], result["action"]["output_paths"])

    def test_revision_workflow_abort_persists_terminal_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "source/original.pptx"
            write_pptx(source, 1)
            REVISION_WORKFLOW.bootstrap(
                project,
                source,
                target_slides=[1],
                route="affected-page-regeneration",
            )

            result = REVISION_WORKFLOW.abort(project, "user-stopped")

            self.assertEqual("aborted", result["status"])
            self.assertEqual("revision-aborted", result["action"]["kind"])
            self.assertEqual("aborted", REVISION_WORKFLOW.load_state(project)["phase"])
            timing = TIMING.load(project, "reviseExisting")
            self.assertEqual("aborted", timing["status"])
            self.assertEqual("user-stopped", timing["abort_reason"])

    def test_revision_reopen_restores_without_source_inspection(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "source/original.pptx"
            output = project / "exports/revision-001.pptx"
            write_pptx(source, 1)
            write_pptx(output, 1)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="affected-page-regeneration",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "公司介绍",
                "requested_change": "更新标题",
                "evidence": "用户要求",
                "acceptance": "仅目标页变化",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "completed",
                    "route": "affected-page-regeneration",
                    "source": "source/original.pptx",
                    "source_sha256": REVISION_WORKFLOW.sha256(source),
                    "target_slides": [1],
                },
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_active_export.json",
                {
                    "output": "exports/revision-001.pptx",
                    "output_sha256": REVISION_WORKFLOW.sha256(output),
                },
            )

            with mock.patch.object(
                REVISION_WORKFLOW.RECEIPT,
                "validate",
                return_value={"status": "passed", "failures": []},
            ), mock.patch.object(
                REVISION_WORKFLOW.RECEIPT,
                "reopen",
                return_value={"status": "reopened", "revision": 2},
            ), mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                side_effect=AssertionError("reopen must not recapture before returning"),
            ), mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "inspect_source",
                side_effect=AssertionError("reopen must not repeat source inspection"),
            ):
                reopened = REVISION_WORKFLOW.reopen(
                    project,
                    "标题再精简一点，其他内容不变",
                    target_slides=[1],
                )

            self.assertEqual("complete-revision-manifest", reopened["action"]["kind"])
            timing = TIMING.load(project, "reviseExisting")
            self.assertEqual(["manifest"], [item["stage"] for item in timing["stages"]])
            delta = json.loads(
                (project / "analysis/revision_delta.json").read_text(encoding="utf-8")
            )
            self.assertEqual([1], delta["target_slides"])
            self.assertEqual("state-and-target-only", delta["reuse"]["restore_scope"])

    def test_revision_workflow_drives_deterministic_closeout_and_stable_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            deck = Presentation()
            deck.slides.add_slide(deck.slide_layouts[6])
            deck.save(source.parent.mkdir(parents=True) or source)

            def fake_capture(_project):
                path = project / "analysis/revision-context/context.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("{}", encoding="utf-8")
                return {"status": "reused", "receipt": str(path)}

            with mock.patch.object(
                REVISION_WORKFLOW.CONTEXT,
                "capture",
                side_effect=fake_capture,
            ), mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "capability_preflight",
                return_value={"status": "passed", "renderer": "fixture", "failures": []},
            ):
                REVISION_WORKFLOW.bootstrap(
                    project,
                    source,
                    target_slides=[1],
                    route="template-fill",
                )
                manifest_path = project / "analysis/revision_manifest.json"
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                manifest["changes"][0].update({
                    "page_purpose": "更新封面信息",
                    "requested_change": "替换一句文案",
                    "evidence": "用户反馈",
                    "acceptance": "可编辑且其余结构保持不变",
                })
                manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
                author = REVISION_WORKFLOW.advance(project)
                plan = Path(author["action"]["plan_path"])
                plan.parent.mkdir(parents=True)
                plan.write_text(
                    json.dumps({
                        "schema": APPLY.SCHEMA,
                        "revision": 1,
                        "manifest_sha256": APPLY.sha256(manifest_path),
                        "output": "exports/revision-001.pptx",
                        "page_transfers": [],
                    }),
                    encoding="utf-8",
                )
                review = REVISION_WORKFLOW.drive(project)

                self.assertEqual("review-affected-pages", review["action"]["kind"])
                self.assertEqual(
                    "complete-qa",
                    review["action"]["completion_command"][2],
                )
                self.assertIn(
                    "Do not write revision_qa.json directly",
                    review["action"]["instruction"],
                )
                active = json.loads(
                    (project / "analysis/revision_active_export.json").read_text(encoding="utf-8")
                )
                active = record_active_with_final_previews(
                    project,
                    project / str(active["output"]),
                    plan,
                    [1],
                )
                preview = project / "analysis/revision-pages/revision-001/P01/preview.png"
                if not preview.is_file():
                    preview.parent.mkdir(parents=True, exist_ok=True)
                    preview.write_bytes(b"preview")
                completed = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=[],
                    soft_issues=["一处标题可进一步精炼"],
                    advisories=[],
                    review_summary="页面渲染稳定。",
                )

                self.assertEqual("completed", completed["status"], completed)
                self.assertEqual("deliver-revision", completed["action"]["kind"])
                qa = json.loads(
                    (project / "analysis/revision_qa.json").read_text(encoding="utf-8")
                )
                self.assertEqual(active["output_sha256"], qa["output_sha256"])
                self.assertEqual([1], qa["pages"])
                self.assertEqual(REVISION_WORKFLOW.sha256(preview), qa["previews"][0]["sha256"])
                self.assertEqual("passed", RECEIPT.validate(project)["status"])
                self.assertEqual(
                    "completed",
                    TIMING.load(project, "reviseExisting")["status"],
                )
                reopened = REVISION_WORKFLOW.reopen(
                    project,
                    "把标题进一步收紧，其他内容不变",
                    target_slides=[1],
                )

            self.assertEqual(2, reopened["revision"])
            self.assertEqual("complete-revision-manifest", reopened["action"]["kind"])
            delta = json.loads(
                (project / "analysis/revision_delta.json").read_text(encoding="utf-8")
            )
            self.assertEqual("把标题进一步收紧，其他内容不变", delta["feedback"])
            self.assertEqual(active["output_sha256"], delta["previous_output_sha256"])
            manifest = json.loads(
                (project / "analysis/revision_manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                "ppt-pro-inputs/revision-bases/revision-002.pptx",
                manifest["source"],
            )
            self.assertFalse((project / "analysis/revision_receipt.json").exists())
            self.assertTrue(
                (project / "analysis/revision-receipt/history/revision-001/receipt.json").is_file()
            )

    def test_revision_workflow_persists_one_typed_mechanical_repair_action(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "export",
                    "route": "affected-page-regeneration",
                    "source": "source/original.pptx",
                    "source_sha256": "fixture",
                    "target_slides": [1],
                },
            )
            action = REVISION_WORKFLOW.base_action(
                project,
                REVISION_WORKFLOW.load_state(project),
                kind="run-revision-apply",
                read_paths=[],
                output_paths=[project / "exports/revised.pptx"],
                argv=[sys.executable, str(REVISION_WORKFLOW.APPLY_ENTRY), "apply"],
                deterministic=True,
            )
            with mock.patch.object(
                REVISION_WORKFLOW,
                "advance",
                return_value={
                    "status": "ready",
                    "phase": "export",
                    "revision": 1,
                    "action": action,
                },
            ), mock.patch.object(
                REVISION_WORKFLOW.APPLY,
                "apply",
                side_effect=RuntimeError("native batch rejected one object path"),
            ):
                result = REVISION_WORKFLOW.drive(project)

            self.assertEqual("blocked", result["status"])
            repair = result["action"]
            self.assertEqual("repair-revision-mechanical", repair["kind"])
            self.assertEqual("native-writeback-failed", repair["failure_type"])
            self.assertEqual(["native batch rejected one object path"], repair["failures"])
            self.assertNotIn("alternatives", repair)
            self.assertEqual([], repair["argv"])
            self.assertNotIn("retry_argv", repair)
            self.assertNotIn("recovery_argv", repair)
            self.assertIn(
                "recover-mechanical",
                repair["completion_command"],
            )
            failure_receipt = Path(repair["failure_receipt"])
            self.assertTrue(failure_receipt.is_file())
            failure_audit = json.loads(failure_receipt.read_text(encoding="utf-8"))
            self.assertEqual(action["argv"], failure_audit["action_argv"])
            persisted = REVISION_WORKFLOW.load_state(project)
            self.assertEqual(
                REVISION_WORKFLOW.sha256(failure_receipt),
                persisted["mechanical_blocker"]["receipt_sha256"],
            )

            repeated = REVISION_WORKFLOW.advance(project)
            self.assertEqual("blocked", repeated["status"])
            self.assertEqual(repair, repeated["action"])

            # Running the failed controller action directly is audit-only: even a
            # successful rerun cannot sign recovery evidence or clear the blocker.
            with mock.patch.object(REVISION_WORKFLOW.APPLY, "apply") as direct_apply:
                REVISION_WORKFLOW.execute_deterministic_action(
                    project,
                    persisted,
                    "run-revision-apply",
                )
            direct_apply.assert_called_once()
            still_blocked = REVISION_WORKFLOW.advance(project)
            self.assertEqual("blocked", still_blocked["status"])
            self.assertEqual(repair, still_blocked["action"])

            resumed = {"status": "ready", "action": {"kind": "next-model-action"}}
            with mock.patch.object(
                REVISION_WORKFLOW,
                "execute_deterministic_action",
            ) as execute, mock.patch.object(
                REVISION_WORKFLOW,
                "drive",
                return_value=resumed,
            ):
                recovered = REVISION_WORKFLOW.recover_mechanical(project)

            execute.assert_called_once()
            self.assertEqual(resumed, recovered)
            recovered_state = REVISION_WORKFLOW.load_state(project)
            self.assertNotIn("mechanical_blocker", recovered_state)
            recovery_receipt = Path(recovered_state["mechanical_recovery"]["receipt"])
            self.assertTrue(recovery_receipt.is_file())

    def test_revision_mechanical_recovery_failure_is_terminal_after_one_attempt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "export",
                    "route": "affected-page-regeneration",
                    "source": "source/original.pptx",
                    "source_sha256": "fixture",
                    "target_slides": [1],
                },
            )
            state = REVISION_WORKFLOW.load_state(project)
            action = REVISION_WORKFLOW.base_action(
                project,
                state,
                kind="run-revision-apply",
                read_paths=[],
                output_paths=[project / "exports/revised.pptx"],
                argv=[sys.executable, str(REVISION_WORKFLOW.APPLY_ENTRY), "apply"],
                deterministic=True,
            )
            REVISION_WORKFLOW.persist_mechanical_blocker(
                project,
                state,
                action,
                RuntimeError("native writeback failed"),
            )

            with mock.patch.object(
                REVISION_WORKFLOW,
                "execute_deterministic_action",
                side_effect=RuntimeError("native writeback failed again"),
            ) as execute:
                failed = REVISION_WORKFLOW.recover_mechanical(project)

            execute.assert_called_once()
            self.assertEqual("failed", failed["status"])
            self.assertEqual(
                "stop-revision-mechanical-blocker",
                failed["action"]["kind"],
            )
            self.assertEqual(1, failed["action"]["recovery_attempts"])

            with mock.patch.object(
                REVISION_WORKFLOW,
                "execute_deterministic_action",
            ) as repeated_execute:
                repeated = REVISION_WORKFLOW.recover_mechanical(project)

            repeated_execute.assert_not_called()
            self.assertEqual(failed, repeated)

    def test_repeated_revision_finding_is_reclassified_after_one_repair(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "review",
                    "route": "affected-page-regeneration",
                    "source": "source/original.pptx",
                    "source_sha256": "fixture",
                    "target_slides": [1],
                },
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_manifest.json",
                {"fixture": True},
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_active_export.json",
                {"output_sha256": "output-hash"},
            )
            preview = project / "analysis/revision-pages/revision-001/P01/preview.png"
            preview.parent.mkdir(parents=True)
            preview.write_bytes(b"preview")
            resumed = {"status": "ready", "action": {"kind": "repair-revision-page"}}
            with (
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "editable_output_slides",
                    return_value={1},
                ),
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "revision_preview_path",
                    return_value=preview,
                ),
                mock.patch.object(
                    REVISION_WORKFLOW,
                    "drive",
                    return_value=resumed,
                ) as drive,
            ):
                first = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=[],
                    repair_findings=["P01 连接线仍穿过节点文字"],
                    soft_issues=[],
                    advisories=[],
                )
                blocked = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=[],
                    repair_findings=["P01 连接线仍穿过节点文字"],
                    soft_issues=[],
                    advisories=[],
                )

            self.assertEqual(resumed, first)
            self.assertEqual(2, drive.call_count)
            self.assertEqual("completed-with-warnings", blocked["delivery_status"])
            qa = json.loads((project / "analysis/revision_qa.json").read_text(encoding="utf-8"))
            self.assertEqual("passed-with-warnings", qa["status"])
            self.assertEqual([], qa["hard_issues"])
            self.assertEqual(["P01 连接线仍穿过节点文字"], qa["delivery_warnings"])

    def test_repeated_revision_hard_issue_remains_blocking(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "review",
                    "route": "affected-page-regeneration",
                    "source": "source/original.pptx",
                    "source_sha256": "fixture",
                    "target_slides": [1],
                },
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_manifest.json",
                {"fixture": True},
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_active_export.json",
                {"output_sha256": "output-hash"},
            )
            preview = project / "analysis/revision-pages/revision-001/P01/preview.png"
            preview.parent.mkdir(parents=True)
            preview.write_bytes(b"preview")
            resumed = {"status": "ready", "action": {"kind": "review-affected-pages"}}
            with (
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "editable_output_slides",
                    return_value={1},
                ),
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "revision_preview_path",
                    return_value=preview,
                ),
                mock.patch.object(
                    REVISION_WORKFLOW,
                    "drive",
                    return_value=resumed,
                ) as drive,
            ):
                first = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=["P01 核心事实与来源冲突"],
                    repair_findings=[],
                    soft_issues=[],
                    advisories=[],
                )
                second = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=["P01 核心事实与来源冲突"],
                    repair_findings=[],
                    soft_issues=[],
                    advisories=[],
                )

            self.assertEqual(resumed, first)
            drive.assert_called_once()
            self.assertEqual("failed", second["status"])
            self.assertEqual("stop-revision-hard-blocker", second["action"]["kind"])
            self.assertEqual(second, REVISION_WORKFLOW.advance(project))

            qa = json.loads(
                (project / "analysis/revision_qa.json").read_text(encoding="utf-8")
            )
            self.assertEqual("failed", qa["status"])
            self.assertEqual(["P01 核心事实与来源冲突"], qa["hard_issues"])
            self.assertEqual([], qa["repair_findings"])
            self.assertNotIn("delivery_warnings", qa)

    def test_revision_context_roster_is_limited_to_declared_relevant_pages(self) -> None:
        manifest = {
            "target_slides": [5],
            "neighbor_slides": [4, 6],
            "dependent_slides": [2],
            "insertions": [{"output_slide": 6, "clone_source_slide": 5}],
        }

        self.assertEqual([2, 4, 5, 6], CONTEXT.source_page_roster(manifest))

    def test_revision_context_reuses_matching_visual_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 2)
            manifest = {
                "source": "ppt-pro-inputs/source/original.pptx",
                "source_sha256": MANIFEST.sha256(source),
                "target_slides": [1],
                "neighbor_slides": [2],
                "dependent_slides": [],
                "insertions": [],
                "visual_context_sources": [],
            }
            analysis = project / "analysis"
            analysis.mkdir()
            (analysis / "revision_manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )

            def fake_render(_pptx, page, out, **_kwargs):
                out = Path(out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(("render:" + str(page)).encode())
                return {"status": "passed", "renderer": "fixture"}

            with mock.patch.object(
                CONTEXT, "render_pptx_page_engine", side_effect=fake_render
            ) as run, mock.patch.object(
                CONTEXT,
                "read_pptx_slide_size_emu",
                return_value=(12_192_000, 6_858_000),
            ):
                first = CONTEXT.capture(project)
                second = CONTEXT.capture(project)

            self.assertEqual("captured", first["status"])
            self.assertEqual("reused", second["status"])
            self.assertEqual(2, run.call_count)
            receipt = json.loads(
                (analysis / "revision-context/context.json").read_text(encoding="utf-8")
            )
            self.assertEqual([1, 2], receipt["source_pages"])
            self.assertEqual(2, len(receipt["renders"]))

    def test_revision_context_preserves_source_canvas_ratio(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True, exist_ok=True)
            presentation = Presentation()
            presentation.slide_width = 10_688_320
            presentation.slide_height = 7_562_850
            presentation.slides.add_slide(presentation.slide_layouts[6])
            presentation.save(source)
            analysis = project / "analysis"
            analysis.mkdir()
            (analysis / "revision_manifest.json").write_text(
                json.dumps({
                    "source": "ppt-pro-inputs/source/original.pptx",
                    "source_sha256": MANIFEST.sha256(source),
                    "target_slides": [1],
                    "neighbor_slides": [],
                    "dependent_slides": [],
                    "insertions": [],
                    "visual_context_sources": [],
                }),
                encoding="utf-8",
            )
            received: list[dict[str, object]] = []

            def fake_render(_pptx, _page, out, **kwargs):
                received.append(kwargs)
                out = Path(out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(b"render")
                return {"status": "passed", "renderer": "fixture"}

            with mock.patch.object(
                CONTEXT, "render_pptx_page_engine", side_effect=fake_render
            ):
                CONTEXT.capture(project)

            self.assertEqual([{"width": 1280, "height": 906}], received)

    def test_revision_context_persists_structure_and_material_maps(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 1, texts=["原稿视觉骨架"])
            analysis = project / "analysis"
            analysis.mkdir()
            (analysis / "revision_manifest.json").write_text(
                json.dumps({
                    "source": "ppt-pro-inputs/source/original.pptx",
                    "source_sha256": MANIFEST.sha256(source),
                    "source_page_count": 1,
                    "target_slides": [1],
                    "neighbor_slides": [],
                    "dependent_slides": [],
                    "insertions": [],
                    "visual_context_sources": [],
                }),
                encoding="utf-8",
            )

            def fake_render(_pptx, _page, out, **_kwargs):
                out = Path(out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(b"render")
                return {"status": "passed", "renderer": "fixture"}

            with mock.patch.object(
                CONTEXT, "render_pptx_page_engine", side_effect=fake_render
            ), mock.patch.object(
                CONTEXT,
                "read_pptx_slide_size_emu",
                return_value=(12_192_000, 6_858_000),
            ):
                result = CONTEXT.capture(project)

            self.assertEqual("captured", result["status"])
            receipt = json.loads(
                (analysis / "revision-context/context.json").read_text(encoding="utf-8")
            )
            page = receipt["renders"][0]
            structure = project / page["structure_path"]
            materials = project / page["materials_path"]
            self.assertTrue(structure.is_file())
            self.assertTrue(materials.is_file())
            structure_payload = json.loads(structure.read_text(encoding="utf-8"))
            self.assertIn("原稿视觉骨架", structure_payload["text"])
            self.assertEqual(page["structure_sha256"], CONTEXT.sha256(structure))
            self.assertEqual(page["materials_sha256"], CONTEXT.sha256(materials))

    def test_revision_apply_builds_one_native_page_sequence(self) -> None:
        manifest = {
            "source_page_count": 3,
            "insertions": [{"output_slide": 2, "clone_source_slide": 1}],
        }

        result = APPLY.build_native_clone_plan(manifest)

        self.assertEqual(
            [1, 1, 2, 3],
            [slide["source_slide"] for slide in result["slides"]],
        )
        self.assertTrue(all(slide["transition"] == "keep" for slide in result["slides"]))

    def test_native_page_transfer_preserves_other_pages_and_copies_media(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            output = root / "output.pptx"
            candidate = root / "candidate.pptx"
            original = Presentation()
            for text in ("replace me", "keep me"):
                original_slide = original.slides.add_slide(original.slide_layouts[6])
                original_slide.shapes.add_textbox(100, 100, 400, 80).text = text
            original.save(output)

            deck = Presentation()
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            slide.shapes.add_textbox(100, 100, 400, 80).text = "replacement"
            image = io.BytesIO()
            Image.new("RGB", (10, 10), "red").save(image, format="PNG")
            image.seek(0)
            slide.shapes.add_picture(image, 100, 220)
            deck.save(candidate)

            copied = APPLY.transfer_page_objects(
                output,
                output_slide=1,
                candidate=candidate,
                candidate_slide=1,
            )

            result = Presentation(output)
            first_text = [
                shape.text for shape in result.slides[0].shapes if hasattr(shape, "text")
            ]
            second_text = [
                shape.text for shape in result.slides[1].shapes if hasattr(shape, "text")
            ]
            pictures = [
                shape for shape in result.slides[0].shapes if shape.shape_type == 13
            ]
            self.assertEqual(2, copied)
            self.assertIn("replacement", first_text)
            self.assertIn("keep me", second_text)
            self.assertEqual(1, len(pictures))

    def test_revision_apply_rejects_an_undeclared_clone_source(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "clone_source_slide"):
            APPLY.build_native_clone_plan({
                "source_page_count": 3,
                "insertions": [{"output_slide": 2}],
            })

    def test_revision_apply_is_atomic_when_native_transfer_fails(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "source/original.pptx"
            output = project / "exports/revised.pptx"
            candidate = project / "analysis/candidate.pptx"
            plan = project / "analysis/revision-plan.json"
            for path, content in (
                (source, b"source"),
                (output, b"previous-good-output"),
                (candidate, b"candidate"),
                (plan, b"{}"),
            ):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            manifest = {"source_page_count": 1, "insertions": []}

            def fake_clone(_source, _plan, destination, **_kwargs):
                Path(destination).write_bytes(b"partial-new-output")

            with mock.patch.object(
                APPLY,
                "prepare_apply",
                return_value=(
                    plan,
                    {},
                    manifest,
                    source,
                    output,
                    [(1, candidate, 1)],
                ),
            ), mock.patch.object(
                APPLY,
                "apply_plan",
                side_effect=fake_clone,
            ), mock.patch.object(
                APPLY,
                "transfer_page_objects",
                side_effect=RuntimeError("batch failed"),
            ):
                with self.assertRaisesRegex(RuntimeError, "batch failed"):
                    APPLY.apply(project, plan)

            self.assertEqual(b"previous-good-output", output.read_bytes())
            self.assertFalse(
                (project / "analysis/revision_active_export.json").exists()
            )
            self.assertEqual([], list(output.parent.glob("*.part.pptx")))

    def test_revision_apply_preflight_rejects_candidate_before_authoring(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 2)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="affected-page-regeneration",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"] = [{
                "location": "P01",
                "page_purpose": "更新产品页",
                "requested_change": "替换布局与数据",
                "evidence": "用户补充材料",
                "acceptance": "内容可回读且原稿其他页保持不变",
            }]
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            plan = project / "analysis/revision_apply_plan.json"
            plan.write_text(
                json.dumps({
                    "schema": APPLY.SCHEMA,
                    "revision": 1,
                    "manifest_sha256": APPLY.sha256(manifest_path),
                    "output": "exports/revised.pptx",
                    "page_transfers": [{
                        "output_slide": 1,
                        "candidate_pptx": (
                            "analysis/revision-pages/revision-001/P01/candidate.pptx"
                        ),
                        "candidate_sha256": "missing",
                        "candidate_slide": 1,
                    }],
                }),
                encoding="utf-8",
            )

            with mock.patch.object(
                APPLY,
                "engine_render_smoke_test",
                return_value={"status": "passed", "renderer": "fixture"},
            ):
                result = APPLY.preflight(project, plan)

            self.assertEqual("failed", result["status"])
            self.assertEqual("stop-before-authoring", result["next_action"])
            self.assertTrue(
                any("candidate" in failure and "missing" in failure for failure in result["failures"]),
                result["failures"],
            )

    def test_revision_apply_rejects_stale_manifest_and_multislide_candidate_binding(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 2)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="affected-page-regeneration",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"] = [{
                "location": "P01",
                "page_purpose": "更新产品页",
                "requested_change": "替换布局与数据",
                "evidence": "用户补充材料",
                "acceptance": "目标页可编辑且其他页不变",
            }]
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            candidate = (
                project
                / "analysis/revision-pages/revision-001/P01/candidate.pptx"
            )
            write_pptx(candidate, 2)
            plan = project / "analysis/revision_apply_plan.json"
            plan.write_text(
                json.dumps({
                    "schema": APPLY.SCHEMA,
                    "revision": 1,
                    "manifest_sha256": "stale",
                    "output": "exports/revised.pptx",
                    "page_transfers": [],
                }),
                encoding="utf-8",
            )

            stale = APPLY.preflight(project, plan)

            self.assertEqual("failed", stale["status"])
            self.assertIn("manifest binding is stale", stale["failures"][0])

            plan.write_text(
                json.dumps({
                    "schema": APPLY.SCHEMA,
                    "revision": 1,
                    "manifest_sha256": APPLY.sha256(manifest_path),
                    "output": "exports/revised.pptx",
                    "page_transfers": [{
                        "output_slide": 1,
                        "candidate_pptx": candidate.relative_to(project).as_posix(),
                        "candidate_sha256": APPLY.sha256(candidate),
                        "candidate_slide": 2,
                    }],
                }),
                encoding="utf-8",
            )
            with mock.patch.object(
                APPLY,
                "engine_render_smoke_test",
                return_value={"status": "passed", "renderer": "fixture"},
            ):
                multislide = APPLY.preflight(project, plan)

            self.assertEqual("failed", multislide["status"])
            self.assertIn("one-slide candidate", multislide["failures"][0])

    def test_revision_writeback_capability_fails_closed_when_renderer_is_unavailable(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            with mock.patch.object(
                APPLY,
                "engine_render_smoke_test",
                return_value={
                    "status": "blocked",
                    "error": "packaged renderer is unavailable",
                },
            ):
                result = APPLY.capability_preflight(project)

            self.assertEqual("failed", result["status"])
            self.assertEqual("stop-before-authoring", result["next_action"])
            self.assertEqual(
                ["packaged renderer is unavailable"],
                result["failures"],
            )

    def test_revision_candidate_builder_consumes_svg_and_persists_native_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 1)
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update({
                "insertions": [{
                    "after_source_slide": 1,
                    "output_slide": 2,
                    "clone_source_slide": 1,
                    "change_id": "insert-01",
                }],
                "changes": [{
                    "location": "P02",
                    "page_purpose": "新增说明页",
                    "requested_change": "按原稿视觉语言新增一页",
                    "evidence": "用户参考材料",
                    "acceptance": "原生可编辑且原页不变",
                }],
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            svg = project / "analysis/revision-pages/revision-001/P02/candidate.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<rect width="1280" height="720" fill="white"/></svg>',
                encoding="utf-8",
            )

            def fake_build(_svg, output):
                write_pptx(output, 1, texts=["native-candidate"])
                return True

            def fake_render(_svg, out, **_kwargs):
                out = Path(out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(b"preview")
                return {"status": "passed", "renderer": "fixture"}

            with mock.patch.object(
                APPLY, "create_native_candidate", side_effect=fake_build
            ), mock.patch.object(
                APPLY,
                "engine_render_smoke_test",
                return_value={"status": "passed", "renderer": "fixture"},
            ), mock.patch.object(
                APPLY, "render_svg_engine", side_effect=fake_render
            ):
                result = APPLY.build_candidate(
                    project,
                    revision=1,
                    output_slide=2,
                    svg=svg,
                )

            self.assertEqual("built", result["status"])
            candidate = svg.parent / "candidate.pptx"
            preview = svg.parent / "preview.png"
            record = json.loads((svg.parent / "authoring.json").read_text(encoding="utf-8"))
            self.assertTrue(candidate.is_file())
            self.assertTrue(preview.is_file())
            self.assertEqual(APPLY.sha256(svg), record["svg_sha256"])
            self.assertEqual(APPLY.sha256(candidate), record["candidate_sha256"])
            self.assertEqual(APPLY.sha256(preview), record["preview_sha256"])
            self.assertEqual(2, record["output_slide"])

    def test_revision_candidate_rejects_svg_font_outside_source_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(
                source,
                1,
                texts=["原稿"],
                theme_fonts={"latin": "Arial", "east_asian": "KaiTi"},
            )
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update({
                "insertions": [{
                    "after_source_slide": 1,
                    "output_slide": 2,
                    "clone_source_slide": 1,
                    "change_id": "insert-01",
                }],
                "changes": [{
                    "location": "P02",
                    "page_purpose": "新增说明页",
                    "requested_change": "按原稿视觉语言新增一页",
                    "evidence": "用户参考材料",
                    "acceptance": "沿用原稿字体",
                }],
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            svg = project / "analysis/revision-pages/revision-001/P02/candidate.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<text x="20" y="40" font-family="Microsoft YaHei">新增内容</text>'
                '</svg>',
                encoding="utf-8",
            )

            with mock.patch.object(
                APPLY,
                "engine_render_smoke_test",
                return_value={"status": "passed", "renderer": "fixture"},
            ), self.assertRaisesRegex(RuntimeError, "font"):
                APPLY.build_candidate(
                    project,
                    revision=1,
                    output_slide=2,
                    svg=svg,
                )

    def test_revision_candidate_cannot_rebuild_before_review_and_caps_one_repair(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(source, 1)
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update(
                {
                    "insertions": [
                        {
                            "after_source_slide": 1,
                            "output_slide": 2,
                            "clone_source_slide": 1,
                            "change_id": "insert-01",
                        }
                    ],
                    "changes": [
                        {
                            "location": "P02",
                            "page_purpose": "新增说明页",
                            "requested_change": "按原稿视觉语言新增一页",
                            "evidence": "用户参考材料",
                            "acceptance": "原生可编辑且原页不变",
                        }
                    ],
                }
            )
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            svg = project / "analysis/revision-pages/revision-001/P02/candidate.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<text x="20" y="40">first</text></svg>',
                encoding="utf-8",
            )

            def fake_build(_svg, output):
                write_pptx(output, 1, texts=[_svg.read_text(encoding="utf-8")])
                return True

            def fake_render(_svg, out, **_kwargs):
                out = Path(out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(b"preview-" + svg.read_bytes())
                return {"status": "passed", "renderer": "fixture"}

            with (
                mock.patch.object(APPLY, "create_native_candidate", side_effect=fake_build),
                mock.patch.object(
                    APPLY,
                    "engine_render_smoke_test",
                    return_value={"status": "passed", "renderer": "fixture"},
                ),
                mock.patch.object(APPLY, "render_svg_engine", side_effect=fake_render),
            ):
                APPLY.build_candidate(project, revision=1, output_slide=2, svg=svg)
                reviewed_svg = svg.read_bytes()
                svg.write_text(svg.read_text(encoding="utf-8") + "<!-- bypass -->", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "review.*before rebuilding"):
                    APPLY.build_candidate(project, revision=1, output_slide=2, svg=svg)
                svg.write_bytes(reviewed_svg)

                first_review = APPLY.review_candidate(
                    project,
                    revision=1,
                    output_slide=2,
                    hard_issues=[],
                    repair_findings=["右上角文字重叠"],
                    soft_issues=[],
                    advisories=[],
                )
                self.assertEqual("failed", first_review["qa_status"])

                svg.write_text(
                    svg.read_text(encoding="utf-8").replace("first", "repaired"),
                    encoding="utf-8",
                )
                APPLY.build_candidate(project, revision=1, output_slide=2, svg=svg)
                authoring = json.loads((svg.parent / "authoring.json").read_text(encoding="utf-8"))
                self.assertEqual(1, authoring["repair_attempts"])
                self.assertFalse((svg.parent / "qa.json").exists())

                repaired_svg = svg.read_bytes()
                svg.write_text(svg.read_text(encoding="utf-8") + "<!-- second bypass -->", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "review.*before rebuilding"):
                    APPLY.build_candidate(project, revision=1, output_slide=2, svg=svg)
                svg.write_bytes(repaired_svg)

                final_review = APPLY.review_candidate(
                    project,
                    revision=1,
                    output_slide=2,
                    hard_issues=[],
                    repair_findings=["右上角仍有轻微重叠"],
                    soft_issues=[],
                    advisories=[],
                )
                self.assertEqual("passed-with-warnings", final_review["qa_status"])
                page_qa = json.loads((svg.parent / "qa.json").read_text(encoding="utf-8"))
                self.assertEqual([], page_qa["hard_issues"])
                self.assertEqual(
                    ["右上角仍有轻微重叠"], page_qa["delivery_warnings"]
                )

                plan = APPLY.build_apply_plan(project, revision=1)

            self.assertEqual("planned", plan["status"])
            payload = json.loads(Path(plan["plan"]).read_text(encoding="utf-8"))
            self.assertEqual(1, len(payload["delivery_warnings"]))
            self.assertEqual(2, payload["delivery_warnings"][0]["output_slide"])
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "qa",
                    "route": "affected-page-regeneration",
                    "source": "ppt-pro-inputs/source/original.pptx",
                    "source_sha256": APPLY.sha256(source),
                    "target_slides": [1],
                },
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_active_export.json",
                {"output_sha256": "revised-output"},
            )
            with mock.patch.object(
                REVISION_WORKFLOW,
                "drive",
                return_value={"status": "completed"},
            ):
                delivered = REVISION_WORKFLOW.complete_qa(
                    project,
                    hard_issues=[],
                    soft_issues=[],
                    advisories=[],
                )
            self.assertEqual("completed-with-warnings", delivered["delivery_status"])
            final_qa = json.loads(
                (project / "analysis/revision_qa.json").read_text(encoding="utf-8")
            )
            self.assertEqual("passed-with-warnings", final_qa["status"])
            self.assertEqual([], final_qa["hard_issues"])
            self.assertEqual(
                ["P02: 右上角仍有轻微重叠"], final_qa["delivery_warnings"]
            )

    def test_page_review_never_reclassifies_a_true_hard_issue(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            manifest_path = project / "analysis/revision_manifest.json"
            APPLY.write_json(manifest_path, {"route": "affected-page-regeneration"})
            root = APPLY.candidate_root(project, 1, 2)
            svg = root / "candidate.svg"
            candidate = root / "candidate.pptx"
            preview = root / "preview.png"
            root.mkdir(parents=True)
            svg.write_text("<svg/>\n", encoding="utf-8")
            candidate.write_bytes(b"candidate")
            preview.write_bytes(b"preview")
            authoring = root / "authoring.json"
            APPLY.write_json(
                authoring,
                {
                    "schema": APPLY.AUTHORING_SCHEMA,
                    "revision": 1,
                    "output_slide": 2,
                    "manifest_sha256": APPLY.sha256(manifest_path),
                    "svg": svg.relative_to(project).as_posix(),
                    "svg_sha256": APPLY.sha256(svg),
                    "candidate_pptx": candidate.relative_to(project).as_posix(),
                    "candidate_sha256": APPLY.sha256(candidate),
                    "preview": preview.relative_to(project).as_posix(),
                    "preview_sha256": APPLY.sha256(preview),
                    "repair_attempts": 1,
                },
            )

            result = APPLY.review_candidate(
                project,
                revision=1,
                output_slide=2,
                hard_issues=["核心事实与来源冲突"],
                repair_findings=[],
                soft_issues=[],
                advisories=[],
            )

            self.assertEqual("failed", result["qa_status"])
            qa = json.loads((root / "qa.json").read_text(encoding="utf-8"))
            self.assertEqual(["核心事实与来源冲突"], qa["hard_issues"])
            self.assertEqual([], qa["delivery_warnings"])
            state = {
                "revision": 1,
                "phase": "authoring",
                "route": "affected-page-regeneration",
            }
            with (
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "editable_output_slides",
                    return_value={2},
                ),
                mock.patch.object(
                    REVISION_WORKFLOW.APPLY,
                    "capability_preflight",
                    return_value={"status": "passed"},
                ),
                mock.patch.object(
                    REVISION_WORKFLOW.CONTEXT,
                    "context_artifact_paths",
                    return_value=[],
                ),
            ):
                action = REVISION_WORKFLOW.authoring_action(
                    project,
                    state,
                    {"route": "affected-page-regeneration"},
                )
            self.assertEqual("stop-revision-hard-blocker", action["kind"])
            self.assertEqual("page", state["quality_blocker"]["scope"])

    def test_revision_apply_rejects_writeback_to_an_immutable_page(self) -> None:
        manifest = {
            "source_page_count": 3,
            "target_slides": [2],
            "insertions": [{"output_slide": 2, "clone_source_slide": 1}],
        }

        self.assertEqual({2, 3}, APPLY.editable_output_slides(manifest))
        with self.assertRaisesRegex(RuntimeError, "not declared editable"):
            APPLY.validate_transfer_output(manifest, 1)

    def test_revision_apply_archives_the_previous_active_export(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            output = project / "exports/revised.pptx"
            output.parent.mkdir(parents=True)
            output.write_bytes(b"first")
            plan = project / "analysis/revision_apply_plan.json"
            plan.parent.mkdir(parents=True)
            plan.write_text("{}", encoding="utf-8")
            first = APPLY.record_active_export(project, output, plan)
            output.write_bytes(b"second")

            second = APPLY.record_active_export(project, output, plan)

            history = project / "analysis/revision-export/history/revision-001.json"
            self.assertTrue(history.is_file())
            self.assertEqual(first, json.loads(history.read_text(encoding="utf-8")))
            self.assertEqual(first["output"], second["supersedes"])
            self.assertNotEqual(first["output_sha256"], second["output_sha256"])

    def test_revision_apply_clones_native_pages_and_records_the_active_output(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            deck = Presentation()
            deck.slides.add_slide(deck.slide_layouts[6])
            deck.slides.add_slide(deck.slide_layouts[6])
            deck.save(source)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="clone-and-fill",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["insertions"] = [{
                "output_slide": 2,
                "clone_source_slide": 1,
            }]
            manifest["changes"] = [{
                "location": "P01/P02",
                "page_purpose": "保留原页并补充一页",
                "requested_change": "新增声明页面",
                "evidence": "用户要求",
                "acceptance": "原始两页均保留且新增页可编辑",
            }]
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            plan = project / "analysis/revision_apply_plan.json"
            plan.write_text(
                json.dumps({
                    "schema": APPLY.SCHEMA,
                    "revision": 1,
                    "manifest_sha256": APPLY.sha256(manifest_path),
                    "output": "exports/revised.pptx",
                    "page_transfers": [],
                }),
                encoding="utf-8",
            )

            result = APPLY.apply(project, plan)

            output = project / "exports/revised.pptx"
            self.assertEqual("applied", result["status"])
            self.assertEqual(3, MANIFEST.pptx_slide_count(output))
            active = json.loads(
                (project / "analysis/revision_active_export.json").read_text(encoding="utf-8")
            )
            self.assertEqual("exports/revised.pptx", active["output"])
            self.assertEqual(APPLY.sha256(output), active["output_sha256"])

    def test_manifest_scaffold_binds_source_and_declared_target_without_judgment(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            with zipfile.ZipFile(source, "w") as archive:
                archive.writestr("ppt/slides/slide1.xml", "<p:sld/>")
                archive.writestr("ppt/slides/slide2.xml", "<p:sld/>")

            result = MANIFEST.scaffold(
                project,
                source,
                target_slides=[2],
                route="template-fill",
            )
            self.assertEqual("scaffolded", result["status"])
            path = project / "analysis/revision_manifest.json"
            payload = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual("ppt-pro-inputs/source/original.pptx", payload["source"])
            self.assertEqual(2, payload["source_page_count"])
            self.assertEqual([2], payload["target_slides"])
            self.assertEqual([1], payload["immutable_slides"])
            self.assertEqual("P02", payload["changes"][0]["location"])
            self.assertEqual("", payload["changes"][0]["page_purpose"])
            self.assertEqual("failed", MANIFEST.validate(project)["status"])

            payload["changes"][0].update({
                "page_purpose": "更新市场规模",
                "requested_change": "替换目标页数字",
                "evidence": "用户补充材料",
                "acceptance": "数字可回读且版式不变",
            })
            path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
            self.assertEqual("passed", MANIFEST.validate(project)["status"])

            with self.assertRaises(RuntimeError):
                MANIFEST.scaffold(project, source)

    def test_runtime_manifest_packages_every_revision_control(self) -> None:
        skill_root = (
            Path(__file__).resolve().parents[3]
            / "skills"
            / "catalyst-ppt-pro"
        )
        package = tomllib.loads(
            (skill_root / "catalyst-skill.toml").read_text(encoding="utf-8")
        )
        packaged = set(package["runtime"]["files"])
        self.assertTrue({
            "scripts/author/workflow_timing.py",
            "scripts/revision/source_analysis_cache.py",
            "scripts/revision/revision_integrity.py",
            "scripts/revision/revision_receipt.py",
            "scripts/validate/revision_manifest_gate.py",
        }.issubset(packaged))

    def test_workflow_timing_writes_stable_partial_execution_identity(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.record(project, "create", "intake", "start", None)
            identity_path = project / "analysis" / "execution_identity.json"
            first_bytes = identity_path.read_bytes()
            identity = json.loads(first_bytes)

            skill_root = (
                Path(__file__).resolve().parents[3]
                / "skills"
                / "catalyst-ppt-pro"
            )
            manifest = skill_root / "catalyst-skill.toml"
            self.assertEqual("catalyst.ppt-execution-identity.v1", identity["schema"])
            self.assertEqual("partial", identity["status"])
            self.assertEqual("available", identity["skill_release"]["manifest_status"])
            self.assertEqual("available", identity["skill_release"]["skill_md_status"])
            self.assertEqual(
                hashlib.sha256(manifest.read_bytes()).hexdigest(),
                identity["skill_release"]["manifest_sha256"],
            )
            self.assertEqual(
                "无法证明",
                identity["skill_release"]["loaded_release_digest"]["status"],
            )
            self.assertIsNone(
                identity["skill_release"]["loaded_release_digest"]["value"]
            )
            timing_source = skill_root / "scripts/author/workflow_timing.py"
            self.assertEqual(
                hashlib.sha256(timing_source.read_bytes()).hexdigest(),
                identity["skill_release"]["identity_writer_sha256"],
            )
            for field in (
                "runtime_build",
                "requested_model",
                "resolved_model",
                "reasoning_effort",
                "tool_manifest",
                "context_version",
                "compaction",
            ):
                self.assertEqual("无法证明", identity[field]["status"])
                self.assertIsNone(identity[field]["value"])

            TIMING.record(project, "create", "intake", "complete", None)
            self.assertEqual(first_bytes, identity_path.read_bytes())

    def test_execution_identity_does_not_require_source_only_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            project = root / "project"
            materialized = root / "materialized-skill"
            (materialized / "scripts/render").mkdir(parents=True)
            (materialized / "SKILL.md").write_text("# packaged skill\n")
            (materialized / "scripts/render/catalyst_ppt_engine.py").write_text(
                "# packaged engine\n"
            )

            with mock.patch.object(
                TIMING,
                "skill_root",
                return_value=materialized,
            ):
                TIMING.record(project, "create", "intake", "start", None)

            identity = json.loads(
                (project / "analysis/execution_identity.json").read_text()
            )
            self.assertEqual(
                "无法证明", identity["skill_release"]["manifest_status"]
            )
            self.assertIsNone(identity["skill_release"]["manifest_sha256"])
            self.assertEqual("partial", identity["status"])

    def test_execution_identity_does_not_require_host_only_skill_markdown(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            project = root / "project"
            materialized = root / "materialized-runtime"
            (materialized / "scripts/render").mkdir(parents=True)
            (materialized / "scripts/render/catalyst_ppt_engine.py").write_text(
                "# packaged engine\n"
            )

            with mock.patch.object(
                TIMING,
                "skill_root",
                return_value=materialized,
            ):
                TIMING.record(project, "create", "intake", "start", None)

            identity = json.loads(
                (project / "analysis/execution_identity.json").read_text()
            )
            self.assertEqual(
                "无法证明", identity["skill_release"]["skill_md_status"]
            )
            self.assertIsNone(identity["skill_release"]["skill_md_sha256"])
            self.assertEqual("partial", identity["status"])

    def test_workflow_timing_start_closes_the_previous_stage(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.assertEqual(
                "started",
                TIMING.record(project, "create", "intake", "start", None)["status"],
            )
            self.assertEqual(
                "started",
                TIMING.record(project, "create", "context", "start", None)["status"],
            )
            payload = TIMING.load(project, "create")
            self.assertEqual("completed", payload["stages"][0]["status"])
            self.assertEqual(
                "auto-completed-by-next-stage",
                payload["stages"][0]["reason"],
            )
            self.assertEqual("inProgress", payload["stages"][1]["status"])

    def test_workflow_timing_supports_planning_and_closeout(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.assertEqual(
                "started",
                TIMING.record(project, "create", "planning", "start", None)["status"],
            )
            self.assertEqual(
                "completed",
                TIMING.record(project, "create", "planning", "complete", None)["status"],
            )
            self.assertEqual(
                "started",
                TIMING.record(project, "create", "closeout", "start", None)["status"],
            )

    def test_workflow_timing_rejects_post_closeout_authoring_backfill(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.record(project, "create", "authoring", "start", None)
            TIMING.record(project, "create", "authoring", "complete", None)
            TIMING.record(project, "create", "closeout", "start", None)
            with self.assertRaisesRegex(RuntimeError, "cannot start authoring after"):
                TIMING.record(project, "create", "authoring", "start", None)

    def test_workflow_timing_reuses_an_active_stage_without_new_attempt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.ensure_started(project, "create", "authoring")
            result = TIMING.ensure_started(project, "create", "authoring")
            self.assertTrue(result["existing"])
            payload = TIMING.load(project, "create")
            self.assertEqual(1, len(payload["stages"]))

    def test_workflow_timing_keeps_confirmation_as_full_non_authoritative_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            base_wall = 1_700_000_000_000_000_000
            base_mono = 9_000_000_000_000_000
            with (
                mock.patch.object(TIMING.time, "time_ns", return_value=base_wall),
                mock.patch.object(
                    TIMING.time,
                    "monotonic_ns",
                    return_value=base_mono,
                ),
            ):
                TIMING.ensure_started(project, "create", "planning")
            started = TIMING.load(project, "create")["stages"][0]
            wall = int(started["started_at_ns"])
            mono = int(started["started_monotonic_ns"])

            with (
                mock.patch.object(TIMING.time, "time_ns", return_value=wall + 10_000_000),
                mock.patch.object(
                    TIMING.time, "monotonic_ns", return_value=mono + 10_000_000
                ),
            ):
                TIMING.ensure_paused(
                    project, "create", "human-confirmation-wait"
                )
            with (
                mock.patch.object(TIMING.time, "time_ns", return_value=wall + 70_000_000),
                mock.patch.object(
                    TIMING.time, "monotonic_ns", return_value=mono + 70_000_000
                ),
            ):
                TIMING.ensure_resumed(
                    project,
                    "create",
                    "human-confirmation-wait",
                )
                TIMING.ensure_completed(project, "create", "planning")

            payload = TIMING.load(project, "create")
            self.assertEqual(60, payload["confirmation_boundary_elapsed_ms"])
            self.assertNotIn(
                "agent_reported_approval_evidence",
                payload["pauses"][0],
            )
            self.assertNotIn("user_confirmation_wait_ms", payload)
            self.assertEqual(70, payload["stages"][0]["duration_ms"])
            self.assertEqual(
                payload["execution_wall_clock_ms"],
                payload["active_execution_ms"]
                + payload["agent_candidate_wait_repair_ms"],
            )

    def test_workflow_timing_tracks_candidate_wait_and_reconciles_wall_clock(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.ensure_started(project, "create", "authoring")
            started = TIMING.load(project, "create")["stages"][0]
            wall = int(started["started_at_ns"])
            mono = int(started["started_monotonic_ns"])

            with (
                mock.patch.object(TIMING.time, "time_ns", return_value=wall + 5_000_000),
                mock.patch.object(
                    TIMING.time, "monotonic_ns", return_value=mono + 5_000_000
                ),
            ):
                TIMING.ensure_candidate_wait_started(project, "C1", "P02")
            with (
                mock.patch.object(TIMING.time, "time_ns", return_value=wall + 45_000_000),
                mock.patch.object(
                    TIMING.time, "monotonic_ns", return_value=mono + 45_000_000
                ),
            ):
                TIMING.ensure_candidate_wait_completed(project, "C1")

            payload = TIMING.load(project, "create")
            self.assertEqual(40, payload["agent_candidate_wait_repair_ms"])
            self.assertEqual(
                payload["execution_wall_clock_ms"],
                payload["active_execution_ms"]
                + payload["agent_candidate_wait_repair_ms"],
            )

    def test_workflow_timing_fail_closes_workflow(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.record(project, "create", "intake", "start", None)
            result = TIMING.record(
                project,
                "create",
                "intake",
                "fail",
                "schema contract mismatch",
            )
            self.assertEqual("failed", result["status"])
            payload = TIMING.load(project, "create")
            self.assertEqual("failed", payload["status"])
            self.assertEqual("schema contract mismatch", payload["failure_reason"])
            self.assertEqual("failed", payload["stages"][0]["status"])

    def test_workflow_timing_abort_closes_active_stage_and_is_successful(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.record(project, "create", "context", "start", None)
            result = TIMING.record(
                project,
                "create",
                "context",
                "abort",
                "user-interrupted",
            )
            self.assertEqual("aborted", result["status"])
            payload = TIMING.load(project, "create")
            self.assertEqual("aborted", payload["status"])
            self.assertEqual("user-interrupted", payload["abort_reason"])
            self.assertEqual("aborted", payload["stages"][0]["status"])
            self.assertIsInstance(payload["stages"][0]["duration_ms"], int)

    def test_create_closeout_requires_all_normal_stages_to_be_closed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            for stage in ("intake", "context", "planning", "authoring", "closeout"):
                self.assertEqual(
                    "started",
                    TIMING.record(project, "create", stage, "start", None)["status"],
                )
                self.assertEqual(
                    "completed",
                    TIMING.record(project, "create", stage, "complete", None)["status"],
                )
            payload = TIMING.load(project, "create")
            self.assertEqual("completed", payload["status"])
            self.assertEqual(
                ["intake", "context", "planning", "authoring", "closeout"],
                payload["required_completed_stages"],
            )

    def test_create_closeout_cannot_complete_with_missing_context_or_authoring(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            TIMING.record(project, "create", "closeout", "start", None)
            with self.assertRaisesRegex(RuntimeError, "missing completed stages"):
                TIMING.record(project, "create", "closeout", "complete", None)

    def test_revision_integrity_checks_immutable_slide_semantics(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            write_pptx(source, 2, texts=["原一", "原二"], notes=["讲稿一", "讲稿二"])
            write_pptx(
                output,
                3,
                texts=["原一", "新增", "原二"],
                notes=["讲稿一", "新增讲稿", "讲稿二"],
            )
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update({
                "immutable_slides": [1, 2],
                "insertions": [{
                    "after_source_slide": 1,
                    "output_slide": 2,
                    "clone_source_slide": 1,
                    "change_id": "insert-1",
                }],
                "changes": [{
                    "location": "在原稿第1页后插入",
                    "page_purpose": "新增说明页",
                    "requested_change": "插入一页",
                    "evidence": "用户材料",
                    "acceptance": "原页保持不变",
                }],
            })
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False),
                encoding="utf-8",
            )

            report = INTEGRITY.build_report(project, output)
            self.assertEqual("passed", report["status"], report["failures"])
            self.assertEqual(
                {"1": 1, "2": 3},
                report["revision_scope"]["immutable_source_to_output"],
            )
            self.assertTrue(all(
                all(item["checks"].values())
                for item in report["immutable_slide_results"]
            ))

            previous = Path.cwd()
            try:
                os.chdir(project.parent)
                report = INTEGRITY.build_report(
                    Path(project.name),
                    Path(project.name) / "exports/revised.pptx",
                )
            finally:
                os.chdir(previous)
            self.assertEqual("passed", report["status"], report["failures"])

            write_pptx(
                output,
                3,
                texts=["原一", "新增", "被改写"],
                notes=["讲稿一", "新增讲稿", "讲稿二"],
            )
            report = INTEGRITY.build_report(project, output)
            self.assertEqual("failed", report["status"])
            self.assertTrue(any("source slide 2 changed" in item for item in report["failures"]))

    def test_revision_integrity_failure_persists_terminal_blocker_without_rerun(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            analysis.mkdir(parents=True)
            manifest = analysis / "revision_manifest.json"
            active = analysis / "revision_active_export.json"
            output = project / "exports/revised.pptx"
            manifest.write_text("{}\n", encoding="utf-8")
            active.write_text("{}\n", encoding="utf-8")
            write_pptx(output, 1)
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "qa",
                    "route": "clone-and-fill",
                },
            )
            action = {
                "kind": "run-revision-integrity",
                "deterministic": True,
                "argv": ["revision-integrity"],
                "read_paths": [str(manifest), str(active), str(output)],
                "input_paths": [],
            }
            failed_report = {
                "status": "failed",
                "failures": ["immutable source slide 1 changed"],
            }

            with mock.patch.object(
                REVISION_WORKFLOW,
                "advance",
                return_value={"status": "ready", "action": action},
            ), mock.patch.object(
                REVISION_WORKFLOW,
                "execute_deterministic_action",
                return_value=failed_report,
            ) as execute:
                result = REVISION_WORKFLOW.drive(project)

            self.assertEqual("failed", result["status"])
            self.assertEqual("stop-revision-mechanical-blocker", result["action"]["kind"])
            self.assertEqual(1, execute.call_count)
            repeated = REVISION_WORKFLOW.advance(project)
            self.assertEqual("failed", repeated["status"])
            self.assertEqual(result["action"], repeated["action"])

    def test_revision_integrity_normalizes_global_xml_and_relationship_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            write_pptx(source, 1)
            write_pptx(output, 1)
            rewrite_members(source, {
                "ppt/slideMasters/slideMaster1.xml": (
                    '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld/></p:sldMaster>'
                ),
                "ppt/slideMasters/_rels/slideMaster1.xml.rels": (
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/'
                    '2006/relationships"><Relationship Id="rId1" Type="theme" '
                    'Target="../theme/theme1.xml"/><Relationship Id="rId2" '
                    'Type="layout" Target="../slideLayouts/slideLayout1.xml"/>'
                    '</Relationships>'
                ),
                "ppt/slideLayouts/slideLayout1.xml": (
                    '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld/></p:sldLayout>'
                ),
            })
            rewrite_members(output, {
                "ppt/slideMasters/slideMaster1.xml": (
                    '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main">\n  <p:cSld />\n</p:sldMaster>'
                ),
                "ppt/slideMasters/_rels/slideMaster1.xml.rels": (
                    '<Relationships xmlns="http://schemas.openxmlformats.org/package/'
                    '2006/relationships"><Relationship Target="../slideLayouts/'
                    'slideLayout1.xml" Type="layout" Id="rId2"/><Relationship '
                    'Target="../theme/theme1.xml" Type="theme" Id="rId1"/>'
                    '</Relationships>'
                ),
                "ppt/slideLayouts/slideLayout1.xml": (
                    '<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"> <p:cSld/> </p:sldLayout>'
                ),
            })
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新目标页",
                "requested_change": "只改目标页",
                "evidence": "用户要求",
                "acceptance": "全局结构不变",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

            report = INTEGRITY.build_report(project, output)
            self.assertEqual("passed", report["status"], report["failures"])
            self.assertTrue(any(
                "serialization-only" in item for item in report["advisories"]
            ))

            rewrite_members(output, {
                "ppt/slideMasters/slideMaster1.xml": (
                    '<p:sldMaster xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main" preserve="1"><p:cSld/></p:sldMaster>'
                ),
            })
            report = INTEGRITY.build_report(project, output)
            self.assertEqual("failed", report["status"])
            self.assertIn("global slide_master roster changed", report["failures"])

    def test_revision_integrity_allows_only_declared_text_surface(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            write_pptx(source, 1, texts=["01 / 08"])
            write_pptx(output, 1, texts=["01 / 11"])
            MANIFEST.scaffold(project, source, route="template-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update({
                "immutable_slides": [1],
                "allowed_surfaces": [{
                    "source_slide": 1,
                    "surface": "text",
                    "shape_id": "2",
                    "shape_name": "Body",
                    "reason": "插页后只更新页码槽",
                }],
                "changes": [{
                    "location": "P01/shape[id=2]",
                    "page_purpose": "保持原页",
                    "requested_change": "仅更新页码",
                    "evidence": "最终页数变化",
                    "acceptance": "除页码文本外完全一致",
                }],
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            self.assertEqual("passed", MANIFEST.validate(project)["status"])
            report = INTEGRITY.build_report(project, output)
            self.assertEqual("passed", report["status"], report["failures"])

            write_pptx(output, 1, texts=["01 / 11"], notes=["讲稿被改"])
            report = INTEGRITY.build_report(project, output)
            self.assertEqual("failed", report["status"])
            self.assertTrue(any("speaker_notes_match" in item for item in report["failures"]))

    def test_revision_context_records_theme_and_effective_source_fonts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            write_pptx(
                source,
                1,
                texts=["龙旗科技"],
                theme_fonts={"latin": "Arial", "east_asian": "KaiTi"},
            )
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="clone-and-fill",
            )

            result = CONTEXT.inspect_source(project)
            summary = json.loads(Path(result["summary"]).read_text(encoding="utf-8"))

            self.assertEqual("Arial", summary["font_contract"]["minor"]["latin"])
            self.assertEqual("KaiTi", summary["font_contract"]["minor"]["east_asian"])
            self.assertEqual("KaiTi", summary["slides"][0]["effective_fonts"][0]["effective"])

    def test_revision_integrity_rejects_drift_and_accepts_source_theme_font(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            theme = {"latin": "Arial", "east_asian": "KaiTi"}
            write_pptx(source, 1, texts=["原稿"], theme_fonts=theme)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新目标页",
                "requested_change": "更新正文",
                "evidence": "用户要求",
                "acceptance": "沿用原稿字体",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

            write_pptx(
                output,
                1,
                texts=["新增内容"],
                theme_fonts=theme,
                run_fonts=["Microsoft YaHei"],
            )
            failed = INTEGRITY.build_report(project, output)
            self.assertEqual("failed", failed["status"])
            self.assertTrue(any("font" in item.lower() for item in failed["failures"]))

            write_pptx(
                output,
                1,
                texts=["新增内容"],
                theme_fonts=theme,
                run_fonts=["KaiTi"],
            )
            passed = INTEGRITY.build_report(project, output)
            self.assertEqual("passed", passed["status"], passed["failures"])

    def test_revision_integrity_uses_true_slide_part_order_for_font_checks(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            theme = {"latin": "Arial", "east_asian": "KaiTi"}
            write_pptx(source, 2, texts=["原一", "原二"], theme_fonts=theme)
            write_pptx(
                output,
                3,
                texts=["原一", "新增", "原二"],
                theme_fonts=theme,
                run_fonts=[None, "Microsoft YaHei", None],
                physical_slide_numbers=[4, 17, 8],
            )
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest.update({
                "immutable_slides": [1, 2],
                "insertions": [{
                    "after_source_slide": 1,
                    "output_slide": 2,
                    "clone_source_slide": 1,
                    "change_id": "insert-1",
                }],
                "changes": [{
                    "location": "在原稿第1页后插入",
                    "page_purpose": "新增说明页",
                    "requested_change": "插入一页",
                    "evidence": "用户材料",
                    "acceptance": "沿用原稿字体",
                }],
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

            report = INTEGRITY.build_report(project, output)

            self.assertEqual("failed", report["status"])
            drift = next(
                item for item in report["affected_font_results"]
                if item["status"] == "failed"
            )
            self.assertEqual(2, drift["output_slide"])
            self.assertEqual("ppt/slides/slide17.xml", drift["output_part"])

    def test_revision_receipt_rechecks_final_pptx_font_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            theme = {"latin": "Arial", "east_asian": "KaiTi"}
            write_pptx(source, 1, texts=["原稿"], theme_fonts=theme)
            write_pptx(
                output,
                1,
                texts=["修改后"],
                theme_fonts=theme,
                run_fonts=["KaiTi"],
            )
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新目标页",
                "requested_change": "修改正文",
                "evidence": "用户要求",
                "acceptance": "沿用原稿字体",
            })
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            integrity_path = project / "analysis/revision_integrity_report.json"
            integrity_path.parent.mkdir(parents=True, exist_ok=True)
            integrity = INTEGRITY.build_report(project, output)
            self.assertEqual("passed", integrity["status"], integrity["failures"])
            integrity_path.write_text(json.dumps(integrity), encoding="utf-8")
            apply_plan = project / "analysis/revision-plans/revision-001.json"
            apply_plan.parent.mkdir(parents=True)
            apply_plan.write_text("{}", encoding="utf-8")

            write_pptx(
                output,
                1,
                texts=["修改后"],
                theme_fonts=theme,
                run_fonts=["Microsoft YaHei"],
            )
            integrity["output"]["sha256"] = MANIFEST.sha256(output)
            integrity_path.write_text(json.dumps(integrity), encoding="utf-8")
            APPLY.record_active_export(project, output, apply_plan)

            with self.assertRaisesRegex(RuntimeError, "font"):
                RECEIPT.issue(project)

    def test_revision_integrity_ignores_an_external_cwd_path_collision(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            project = root / "task"
            expected = project / "exports/revised.pptx"
            collision = root / "other/exports/revised.pptx"
            expected.parent.mkdir(parents=True)
            collision.parent.mkdir(parents=True)
            expected.write_bytes(b"project-output")
            collision.write_bytes(b"external-collision")

            previous = Path.cwd()
            try:
                os.chdir(collision.parents[1])
                resolved = INTEGRITY.project_artifact(
                    project.resolve(),
                    "exports/revised.pptx",
                    "revision output",
                )
            finally:
                os.chdir(previous)

            self.assertEqual(expected.resolve(), resolved)

    def test_revision_receipt_binds_final_deck_and_reopens_with_history(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            write_pptx(source, 1)
            write_pptx(output, 1)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="template-fill",
            )
            manifest_path = project / "analysis/revision_manifest.json"
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["changes"][0].update({
                "page_purpose": "更新目标页",
                "requested_change": "替换一项数字",
                "evidence": "用户补充材料",
                "acceptance": "数字可回读且版式不变",
            })
            manifest_path.write_text(
                json.dumps(manifest, ensure_ascii=False),
                encoding="utf-8",
            )
            integrity_path = project / "analysis/revision_integrity_report.json"
            apply_plan = project / "analysis/revision-plans/revision-001.json"
            apply_plan.parent.mkdir(parents=True)
            apply_plan.write_text("{}", encoding="utf-8")

            def write_integrity() -> None:
                integrity_path.write_text(
                    json.dumps(INTEGRITY.build_report(project, output)),
                    encoding="utf-8",
                )

            write_integrity()
            active = record_active_with_final_previews(
                project,
                output,
                apply_plan,
                [1],
            )
            issued = RECEIPT.issue(project)
            self.assertEqual(1, issued["revision"])
            self.assertEqual("passed", RECEIPT.validate(project)["status"])
            receipt = json.loads(
                (project / "analysis/revision_receipt.json").read_text(encoding="utf-8")
            )
            self.assertEqual(active["output_sha256"], receipt["active_export_output_sha256"])
            self.assertEqual(active["apply_plan_sha256"], receipt["apply_plan_sha256"])

            write_pptx(output, 2)
            self.assertEqual("failed", RECEIPT.validate(project)["status"])
            reopened = RECEIPT.reopen(project)
            self.assertEqual(2, reopened["revision"])
            self.assertTrue(
                (project / "analysis/revision-receipt/history/revision-001/receipt.json").is_file()
            )

            write_pptx(output, 1)
            write_integrity()
            record_active_with_final_previews(project, output, apply_plan, [1])
            reissued = RECEIPT.issue(project)
            self.assertEqual(2, reissued["revision"])
            self.assertEqual("passed", RECEIPT.validate(project)["status"])

    def test_failed_active_output_cannot_become_reopen_base(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            output = project / "exports/failed.pptx"
            write_pptx(output, 1)
            REVISION_WORKFLOW.write_json(
                REVISION_WORKFLOW.state_path(project),
                {
                    "schema": REVISION_WORKFLOW.SCHEMA,
                    "revision": 1,
                    "phase": "qa",
                    "route": "clone-and-fill",
                    "next_action": {"kind": "stop-revision-mechanical-blocker"},
                },
            )
            REVISION_WORKFLOW.write_json(
                project / "analysis/revision_active_export.json",
                {
                    "schema": "catalyst.ppt-revision-active-export.v1",
                    "output": output.relative_to(project).as_posix(),
                    "output_sha256": APPLY.sha256(output),
                },
            )

            with self.assertRaisesRegex(RuntimeError, "only a completed revision"):
                REVISION_WORKFLOW.reopen(project, "继续修复", target_slides=[1])

            self.assertFalse(
                (project / "ppt-pro-inputs/revision-bases/revision-002.pptx").exists()
            )

    def test_semantic_manifest_integrity_and_receipt_bind_scope_and_page_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = project / "ppt-pro-inputs/source/original.pptx"
            output = project / "exports/revised.pptx"
            write_pptx(source, 2, texts=["原一", "原二"], notes=["讲稿一", "讲稿二"])
            write_pptx(
                output,
                3,
                texts=["原一", "新增", "原二"],
                notes=["讲稿一", "新增讲稿", "讲稿二"],
            )
            MANIFEST.scaffold(project, source, route="clone-and-fill")
            REVISION_WORKFLOW.complete_manifest(
                project,
                source_edits=[],
                insertions=[{
                    "placement": "after_source_slide",
                    "after_source_slide": 1,
                    "visual_reference_slide": 1,
                    "page_purpose": "新增说明页",
                    "requested_change": "在原第一页后新增说明",
                    "evidence": "用户材料",
                    "acceptance": "原页保持不变且新增页可编辑",
                }],
                visual_references=[],
            )
            manifest_path = project / "analysis/revision_manifest.json"
            plan = project / "analysis/revision-plans/revision-001.json"
            REVISION_WORKFLOW.write_json(
                plan,
                {
                    "schema": APPLY.SCHEMA,
                    "revision": 1,
                    "manifest_sha256": APPLY.sha256(manifest_path),
                    "output": output.relative_to(project).as_posix(),
                    "page_transfers": [],
                },
            )
            integrity_path = project / "analysis/revision_integrity_report.json"
            REVISION_WORKFLOW.write_json(
                integrity_path,
                INTEGRITY.build_report(project, output),
            )
            record_active_with_final_previews(project, output, plan, [2])

            issued = RECEIPT.issue(project)
            self.assertEqual("issued", issued["status"])
            self.assertEqual("passed", RECEIPT.validate(project)["status"])
            receipt = json.loads(
                (project / "analysis/revision_receipt.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                {"1": 1, "2": 3},
                receipt["revision_scope"]["immutable_source_to_output"],
            )
            self.assertEqual(2, receipt["revision_scope"]["insertions"][0]["output_slide"])

    def test_command_preflight_routes_revision_projects_away_from_scale_gate(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis").mkdir()
            (project / "analysis/revision_manifest.json").write_text("{}\n", encoding="utf-8")
            completed = mock.Mock(returncode=0, stdout="")
            with mock.patch.object(ENGINE.PROCESS, "run", return_value=completed) as run:
                status, _ = ENGINE.run_preflight(
                    "author-page",
                    [str(project), "P01", "begin"],
                    {},
                )
            self.assertEqual(status, 0)
            self.assertEqual(Path(run.call_args.args[0][1]).name, "revision_manifest_gate.py")

    def test_project_bootstrap_runs_one_qualified_doctor_and_injects_receipt(self) -> None:
        environment: dict[str, str] = {}
        report = {
            "schema": "catalyst.ppt-engine-environment-report.v1",
            "status": "passed",
            "core_ready": True,
            "core_qualified": True,
            "interpreter": {"supported": True, "version": "3.11.9"},
        }
        with mock.patch.object(ENGINE, "dependency_report", return_value=report) as doctor:
            status = ENGINE.prepare_project_bootstrap(
                "project",
                ["bootstrap-create", "demo", "--workflow-route", "direct-create"],
                environment,
            )
        self.assertEqual(0, status)
        doctor.assert_called_once_with()
        receipt = json.loads(environment[ENGINE.BOOTSTRAP_DOCTOR_ENV])
        self.assertEqual("passed", receipt["status"])
        self.assertTrue(receipt["core_qualified"])

    def test_project_bootstrap_reuse_uses_locked_receipt_even_after_contract_tamper(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            base = Path(raw).resolve()
            project = base / "demo_ppt169_20260826"
            analysis = project / "analysis"
            analysis.mkdir(parents=True)
            contract_path = analysis / "create_contract.json"
            contract_path.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-create-contract.v1",
                        "workflow_route": "direct-create",
                        "slides": 2,
                        "speaker_notes": "disabled",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (analysis / "create_contract_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-create-contract-receipt.v1",
                        "status": "pending-contract",
                        "workflow_route": "direct-create",
                        "slides": 2,
                        "speaker_notes": "disabled",
                        "interaction_mode": "chat-fallback",
                        "template_adherence": "not-applicable",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            for relative in (
                "design_spec.md",
                "spec_lock.md",
                "analysis/context_contract.json",
                "analysis/context_package_contract.json",
                "analysis/planning_semantic_input.json",
                "analysis/workflow_timing.json",
            ):
                path = project / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("{}\n", encoding="utf-8")
            forwarded = [
                "bootstrap-create",
                "ignored-new-slug",
                "--workflow-route",
                "direct-create",
                "--slides",
                "2",
                "--format",
                "ppt169",
                "--dir",
                str(base),
            ]

            environment: dict[str, str] = {}
            with mock.patch.object(
                ENGINE,
                "dependency_report",
                side_effect=AssertionError("reusable project must precede Doctor"),
            ) as doctor:
                status = ENGINE.prepare_project_bootstrap(
                    "project",
                    forwarded,
                    environment,
                )
            self.assertEqual(0, status)
            doctor.assert_not_called()
            self.assertNotIn(ENGINE.BOOTSTRAP_DOCTOR_ENV, environment)

            contract = json.loads(contract_path.read_text(encoding="utf-8"))
            contract["slides"] = 3
            contract_path.write_text(json.dumps(contract) + "\n", encoding="utf-8")
            environment = {}
            with mock.patch.object(
                ENGINE,
                "dependency_report",
                side_effect=AssertionError(
                    "contract tamper must not bypass the locked bootstrap receipt"
                ),
            ) as doctor:
                status = ENGINE.prepare_project_bootstrap(
                    "project",
                    forwarded,
                    environment,
                )
            self.assertEqual(0, status)
            doctor.assert_not_called()
            self.assertNotIn(ENGINE.BOOTSTRAP_DOCTOR_ENV, environment)

    def test_doctor_keeps_core_qualified_when_render_smoke_passes(self) -> None:
        versions = {
            "python-pptx": "1.0.2",
            "XlsxWriter": "3.2.9",
            "Pillow": "12.2.0",
        }

        def find_spec(module: str) -> object | None:
            return object() if module in {"pptx", "xlsxwriter", "PIL"} else None

        with (
            mock.patch.object(ENGINE.importlib.util, "find_spec", side_effect=find_spec),
            mock.patch.object(
                ENGINE.importlib.metadata,
                "version",
                side_effect=lambda distribution: versions[distribution],
            ),
            mock.patch.object(
                ENGINE,
                "qualified_core_versions",
                return_value={key.casefold(): value for key, value in versions.items()},
            ),
            mock.patch.object(
                ENGINE,
                "interpreter_report",
                return_value={"supported": True, "version": "3.11.9"},
            ),
            mock.patch.object(
                ENGINE,
                "engine_render_smoke_test",
                return_value={
                    "status": "passed",
                    "renderer": "svglib",
                    "dimensions": {"width": 64, "height": 36},
                    "attempts": [],
                },
            ),
        ):
            report = ENGINE.dependency_report()

        self.assertEqual("passed", report["status"])
        self.assertTrue(report["core_ready"])
        self.assertTrue(report["core_qualified"])
        self.assertEqual("svglib", report["rendering"]["renderer"])
        self.assertEqual(
            {"width": 64, "height": 36},
            report["rendering"]["dimensions"],
        )

    def test_doctor_accepts_compatible_core_versions(self) -> None:
        versions = {
            "python-pptx": "1.1.0",
            "XlsxWriter": "3.3.0",
            "Pillow": "12.3.0",
        }
        qualifications = {
            "python-pptx": ">=1.0.2,<2",
            "xlsxwriter": ">=3.2.9,<4",
            "pillow": ">=12.2.0,<13",
        }

        def find_spec(module: str) -> object | None:
            return object() if module in {"pptx", "xlsxwriter", "PIL"} else None

        with (
            mock.patch.object(ENGINE.importlib.util, "find_spec", side_effect=find_spec),
            mock.patch.object(
                ENGINE.importlib.metadata,
                "version",
                side_effect=lambda distribution: versions[distribution],
            ),
            mock.patch.object(
                ENGINE,
                "qualified_core_versions",
                return_value=qualifications,
            ),
            mock.patch.object(
                ENGINE,
                "interpreter_report",
                return_value={"supported": True, "version": "3.12.10"},
            ),
            mock.patch.object(
                ENGINE,
                "engine_render_smoke_test",
                return_value={
                    "status": "passed",
                    "renderer": "svglib",
                    "dimensions": {"width": 64, "height": 36},
                    "attempts": [],
                },
            ),
        ):
            report = ENGINE.dependency_report()

        self.assertEqual("passed", report["status"])
        self.assertTrue(report["core_ready"])
        self.assertTrue(report["core_qualified"])
        pillow = next(
            item
            for item in report["dependency_groups"]["core"]
            if item["distribution"] == "Pillow"
        )
        self.assertEqual(">=12.2.0,<13", pillow["qualified_version"])
        self.assertTrue(pillow["qualified"])

    def test_doctor_rejects_next_major_core_version(self) -> None:
        self.assertFalse(
            ENGINE.version_satisfies_qualification("13.0.0", ">=12.2.0,<13")
        )

    def test_core_version_qualification_fails_closed(self) -> None:
        cases = [
            ("12.2.0", ">=12.2.0,<13", True),
            ("12.2", ">=12.2.0,<13", True),
            ("12.1.9", ">=12.2.0,<13", False),
            ("12.2.0", "12.2.0", True),
            ("12.2.1", "12.2.0", False),
            ("12.3.0rc1", ">=12.2.0,<13", False),
            ("12.3.0", ">=12.2.0,", False),
            ("12.3.0", "~=12.2.0", False),
        ]
        for version, constraint, expected in cases:
            with self.subTest(version=version, constraint=constraint):
                self.assertEqual(
                    expected,
                    ENGINE.version_satisfies_qualification(version, constraint),
                )

    def test_doctor_blocks_core_when_render_smoke_fails(self) -> None:
        versions = {
            "python-pptx": "1.0.2",
            "XlsxWriter": "3.2.9",
            "Pillow": "12.2.0",
        }

        def find_spec(module: str) -> object | None:
            return object() if module in {"pptx", "xlsxwriter", "PIL"} else None

        with (
            mock.patch.object(ENGINE.importlib.util, "find_spec", side_effect=find_spec),
            mock.patch.object(
                ENGINE.importlib.metadata,
                "version",
                side_effect=lambda distribution: versions[distribution],
            ),
            mock.patch.object(
                ENGINE,
                "qualified_core_versions",
                return_value={key.casefold(): value for key, value in versions.items()},
            ),
            mock.patch.object(
                ENGINE,
                "interpreter_report",
                return_value={"supported": True, "version": "3.11.9"},
            ),
            mock.patch.object(
                ENGINE,
                "engine_render_smoke_test",
                return_value={
                    "status": "blocked",
                    "attempts": [],
                    "error": "packaged renderer produced no PNG",
                },
            ),
        ):
            report = ENGINE.dependency_report()

        self.assertEqual("blocked", report["status"])
        self.assertFalse(report["core_ready"])
        self.assertFalse(report["core_qualified"])
        self.assertEqual("blocked", report["rendering"]["status"])

    def test_doctor_loads_exact_visual_review_file_not_preloaded_module(self) -> None:
        wrong_module = SimpleNamespace(
            engine_render_smoke_test=lambda: {
                "status": "passed",
                "source": "wrong-preloaded-module",
            }
        )
        with (
            mock.patch.dict(ENGINE.sys.modules, {"visual_review": wrong_module}),
        ):
            report = ENGINE.engine_render_smoke_test()

        self.assertNotEqual("wrong-preloaded-module", report.get("source"))
        self.assertIn(report["status"], {"passed", "blocked"})

    def test_command_manifest_exposes_typed_happy_path_without_help(self) -> None:
        manifest = ENGINE.command_manifest()
        self.assertEqual("catalyst.ppt-engine-command-manifest.v2", manifest["schema"])
        self.assertFalse(manifest["contract_policy"]["help_required_on_happy_path"])
        commands = {item["name"]: item for item in manifest["commands"]}
        project_contract = commands["project"]["contract"]["subcommands"]
        bootstrap = project_contract["bootstrap-create"]
        self.assertEqual(
            ["direct-create", "full-create"],
            bootstrap["required_options"]["--workflow-route"],
        )
        self.assertEqual("positive-integer", bootstrap["required_options"]["--slides"])
        self.assertEqual("fill-create-contract", bootstrap["next_action"])
        compile_contract = project_contract["compile-create-contract"]
        self.assertIn(
            "<project>/analysis/create_contract_receipt.json",
            compile_contract["outputs"],
        )
        self.assertEqual(
            "import-known-sources-or-start-context",
            compile_contract["next_action"],
        )
        template_apply = commands["template-fill"]["contract"]["subcommands"]["apply"]
        self.assertEqual(
            "project",
            template_apply["required_options"]["--catalyst-project"],
        )
        self.assertEqual("revision-integrity", template_apply["next_action"])
        manifest_contract = commands["revision-manifest-gate"]["contract"]
        self.assertEqual(
            [
                "template-fill",
                "clone-and-fill",
                "affected-page-regeneration",
            ],
            manifest_contract["scaffold_options"]["--route"],
        )
        integrity_contract = commands["revision-integrity"]["contract"]
        self.assertEqual(
            "<project>/analysis/revision_integrity_report.json",
            integrity_contract["output"],
        )
        self.assertEqual("revision-receipt-issue", integrity_contract["next_action"])
        apply_contract = commands["revision-apply"]["contract"]
        self.assertEqual(
            ["preflight", "apply"],
            apply_contract["enums"]["action"],
        )
        self.assertEqual("revision-integrity", apply_contract["next_action"])
        revision_workflow = commands["revision-workflow"]["contract"]
        self.assertEqual(
            ["bootstrap", "status", "advance", "drive", "finalize", "reopen"],
            revision_workflow["enums"]["action"],
        )
        self.assertEqual(
            "<project>/analysis/revision_workflow_state.json",
            revision_workflow["state"],
        )
        self.assertEqual(
            "<project>/analysis/revision-context/context.json",
            commands["revision-context"]["contract"]["output"],
        )
        receipt_contract = commands["revision-receipt"]["contract"]
        self.assertEqual("execution-gate", receipt_contract["next_actions"]["issue"])
        authoring_contract = commands["author-page"]["contract"]
        self.assertIn("submit", authoring_contract["enums"]["action"])
        self.assertIn("decide", authoring_contract["enums"]["action"])
        self.assertEqual(
            6,
            commands["workflow"]["contract"]["max_candidate_slots_per_project"],
        )
        self.assertEqual(
            "model-visible-render-review",
            authoring_contract["next_actions"]["submit"],
        )

    def test_project_bootstrap_blocks_an_unqualified_doctor(self) -> None:
        environment: dict[str, str] = {}
        report = {
            "schema": "catalyst.ppt-engine-environment-report.v1",
            "status": "passed",
            "core_ready": True,
            "core_qualified": False,
            "interpreter": {"supported": True},
        }
        with mock.patch.object(ENGINE, "dependency_report", return_value=report):
            status = ENGINE.prepare_project_bootstrap(
                "project",
                ["bootstrap-create", "demo", "--workflow-route", "direct-create"],
                environment,
            )
        self.assertEqual(1, status)
        self.assertNotIn(ENGINE.BOOTSTRAP_DOCTOR_ENV, environment)

    def test_cache_restores_hash_bound_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            artifact = project / "analysis/original.slide_library.json"
            source.parent.mkdir(parents=True)
            artifact.parent.mkdir(parents=True)
            source.write_bytes(b"pptx-source")
            artifact.write_text('{"slides":2}\n', encoding="utf-8")
            relative = "analysis/original.slide_library.json"
            self.assertEqual(CACHE.store(project, source, [relative])["status"], "stored")
            artifact.unlink()
            self.assertEqual(CACHE.lookup(project, source)["status"], "hit")
            self.assertEqual(artifact.read_text(encoding="utf-8"), '{"slides":2}\n')

    def test_cache_rejects_a_source_outside_the_task_project(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            project = root / "task"
            project.mkdir()
            source = root / "outside.pptx"
            source.write_bytes(b"pptx-source")
            with self.assertRaises(ValueError):
                CACHE.lookup(project, source, ["analysis/original.json"])

    def test_cache_rejects_an_empty_receipt_roster(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            source.write_bytes(b"pptx-source")
            source_hash = CACHE.sha256(source)
            receipt = CACHE.cache_root(project, source_hash) / "receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(
                json.dumps({
                    "schema": CACHE.SCHEMA,
                    "tool_version": CACHE.TOOL_VERSION,
                    "source_sha256": source_hash,
                    "artifacts": [],
                }),
                encoding="utf-8",
            )

            result = CACHE.lookup(project, source)

            self.assertEqual("miss", result["status"])
            self.assertEqual("invalid-roster", result["reason"])

    def test_timing_records_only_real_completed_duration(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.assertEqual(
                TIMING.record(project, "reviseExisting", "source-inspection", "start", None)["status"],
                "started",
            )
            result = TIMING.record(
                project,
                "reviseExisting",
                "source-inspection",
                "complete",
                None,
            )
            self.assertEqual(result["status"], "completed")
            self.assertGreaterEqual(result["duration_ms"], 0)
            payload = TIMING.load(project, "reviseExisting")
            self.assertEqual(payload["scope"], "project-execution-only")
            self.assertEqual(
                payload["excludes"],
                [
                    "request-to-project-creation",
                    "final-response-after-last-recorded-stage",
                ],
            )
            self.assertEqual(
                ["user-confirmation-wait-without-host-authoritative-events"],
                payload["unresolved_boundaries"],
            )

    def test_manifest_binds_source_and_keeps_target_disjoint_from_immutable(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            source.parent.mkdir(parents=True)
            source.write_bytes(b"pptx-source")
            source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
            analysis = project / "analysis"
            analysis.mkdir()
            payload = {
                "schema": "catalyst.ppt-revision-manifest.v1",
                "source": "ppt-pro-inputs/source/original.pptx",
                "source_sha256": source_hash,
                "source_page_count": 10,
                "target_slides": [5],
                "neighbor_slides": [4, 6],
                "dependent_slides": [2],
                "immutable_slides": [1, 2, 3, 4, 6, 7, 8, 9, 10],
                "allowed_surfaces": [{
                    "source_slide": 1,
                    "surface": "text",
                    "shape_name": "Page Number",
                    "reason": "插页后页码变化",
                }],
                "insertions": [],
                "route": "template-fill",
                "changes": [{
                    "location": "P05",
                    "page_purpose": "更新市场规模",
                    "requested_change": "替换图表数据",
                    "evidence": "用户补充材料",
                    "acceptance": "数字可回读且版式不变",
                }],
                "acceptance_checks": ["未受影响页哈希不变", "PPTX 可打开"],
            }
            (analysis / "revision_manifest.json").write_text(
                json.dumps(payload, ensure_ascii=False),
                encoding="utf-8",
            )
            self.assertEqual(MANIFEST.validate(project)["status"], "passed")
            payload["allowed_surfaces"][0]["surface"] = "whole-slide"
            (analysis / "revision_manifest.json").write_text(
                json.dumps(payload, ensure_ascii=False),
                encoding="utf-8",
            )
            self.assertEqual(MANIFEST.validate(project)["status"], "failed")
            payload["allowed_surfaces"][0]["surface"] = "text"
            payload["immutable_slides"].append(5)
            (analysis / "revision_manifest.json").write_text(
                json.dumps(payload, ensure_ascii=False),
                encoding="utf-8",
            )
            self.assertEqual(MANIFEST.validate(project)["status"], "failed")

    def test_manifest_validates_insertions_and_visual_context_sources(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            source = project / "ppt-pro-inputs/source/original.pptx"
            reference = project / "ppt-pro-inputs/reference/sample.pptx"
            write_pptx(source, 2)
            write_pptx(reference, 3)
            MANIFEST.scaffold(
                project,
                source,
                target_slides=[1],
                route="clone-and-fill",
            )
            path = project / "analysis/revision_manifest.json"
            manifest = json.loads(path.read_text(encoding="utf-8"))
            manifest["changes"] = [{
                "location": "P01/P02",
                "page_purpose": "补充一页",
                "requested_change": "新增声明页面",
                "evidence": "参考页",
                "acceptance": "保留原稿且新增页可编辑",
            }]
            manifest["insertions"] = [{
                "output_slide": 2,
                "clone_source_slide": 1,
                "reason": "在目标页后补充说明",
            }]
            manifest["visual_context_sources"] = [{
                "pptx": "ppt-pro-inputs/reference/sample.pptx",
                "pages": [2],
                "purpose": "沿用指定参考页的版式语言",
            }]
            path.write_text(json.dumps(manifest), encoding="utf-8")

            self.assertEqual("passed", MANIFEST.validate(project)["status"])
            manifest["insertions"][0]["clone_source_slide"] = 9
            path.write_text(json.dumps(manifest), encoding="utf-8")
            self.assertEqual("failed", MANIFEST.validate(project)["status"])
            manifest["insertions"][0]["clone_source_slide"] = 1
            manifest["visual_context_sources"][0]["pages"] = [4]
            path.write_text(json.dumps(manifest), encoding="utf-8")
            self.assertEqual("failed", MANIFEST.validate(project)["status"])


if __name__ == "__main__":
    unittest.main()
