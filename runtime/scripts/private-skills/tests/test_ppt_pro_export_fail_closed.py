#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies fail-closed
export receipt state and must not own product runtime, protocols, storage,
presentation content, or model behavior.
"""

from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

from svg_to_pptx.pptx_package import cli as PPTX_CLI  # noqa: E402
from svg_to_pptx.pptx_package.cli import (  # noqa: E402
    _write_postflight_report,
    _write_export_attempt_receipt,
    _write_working_draft_receipt,
)
from svg_to_pptx.pptx_package.builder import PageSvgNativeConversionError  # noqa: E402


class ExportFailClosedTests(unittest.TestCase):
    def test_new_attempt_revokes_prior_success_atomically(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            exports = project / "exports"
            exports.mkdir()
            receipt = exports / "current_export_receipt.json"
            receipt.write_text(
                json.dumps({"schema": "legacy", "status": "passed"}),
                encoding="utf-8",
            )

            _write_export_attempt_receipt(
                project_path=project,
                output_path=exports / "candidate.pptx",
                status="in-progress",
            )

            payload = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual("catalyst.pptx-export-receipt.v1", payload["schema"])
            self.assertEqual("in-progress", payload["status"])
            self.assertEqual(
                {
                    "path": "exports/candidate.pptx",
                    "exists": False,
                    "sha256": None,
                },
                payload["output"],
            )
            self.assertIsNone(payload["error"])
            self.assertFalse((exports / ".current_export_receipt.json.tmp").exists())

    def test_failed_attempt_records_candidate_hash_and_error(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            candidate = project / "exports" / "candidate.pptx"
            candidate.parent.mkdir()
            candidate.write_bytes(b"non-releasable candidate")

            receipt = _write_export_attempt_receipt(
                project_path=project,
                output_path=candidate,
                status="failed",
                error="postflight rejected candidate",
            )

            payload = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual("failed", payload["status"])
            self.assertEqual("postflight rejected candidate", payload["error"])
            self.assertTrue(payload["output"]["exists"])
            self.assertEqual(
                hashlib.sha256(candidate.read_bytes()).hexdigest(),
                payload["output"]["sha256"],
            )

    def test_page_conversion_exception_is_preserved_in_failed_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory).resolve()
            svg = project / "svg_output/P07.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text("<svg><text>broken</text></svg>\n", encoding="utf-8")
            error = PageSvgNativeConversionError(
                "P07",
                svg,
                "Unsupported visual SVG element <foreignObject>",
            )

            output = project / "exports/final.pptx"
            with (
                mock.patch.object(
                    PPTX_CLI,
                    "_declared_pptx_structure_mode",
                    return_value="flat",
                ),
                mock.patch.object(
                    PPTX_CLI,
                    "load_pptx_structure_lock",
                    return_value=mock.Mock(mode="flat"),
                ),
                mock.patch.object(PPTX_CLI, "load_theme_font_spec", return_value=object()),
                mock.patch.object(PPTX_CLI, "load_master_text_style_spec", return_value=None),
                mock.patch.object(PPTX_CLI, "load_theme_color_spec", return_value=object()),
                mock.patch.object(
                    PPTX_CLI,
                    "_declared_canvas_viewbox",
                    return_value="0 0 1280 720",
                ),
                mock.patch.object(PPTX_CLI, "_release_blocked_graphics", return_value=[]),
                mock.patch.object(PPTX_CLI, "_reconstruction_only_graphics", return_value=[]),
                mock.patch.object(PPTX_CLI, "load_animation_config", return_value={}),
                mock.patch.object(
                    PPTX_CLI,
                    "create_pptx_with_native_svg",
                    side_effect=error,
                ),
            ):
                return_code = PPTX_CLI.main(
                    [
                        str(project),
                        "--output",
                        str(output),
                        "--quiet",
                        "--no-notes",
                    ]
                )

            self.assertEqual(1, return_code)
            payload = json.loads(
                (project / "exports/current_export_receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("catalyst.pptx-export-receipt.v1", payload["schema"])
            self.assertEqual("failed", payload["status"])
            self.assertEqual("page-native-conversion", payload["failure"]["kind"])
            self.assertEqual("P07", payload["failure"]["page"])
            self.assertEqual("svg_output/P07.svg", payload["failure"]["svg_path"])
            self.assertEqual(hashlib.sha256(svg.read_bytes()).hexdigest(), payload["failure"]["svg_sha256"])
            self.assertEqual(error.reason, payload["failure"]["reason"])

    def test_releasable_state_cannot_be_written_by_attempt_helper(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            with self.assertRaisesRegex(ValueError, "unsupported export attempt status"):
                _write_export_attempt_receipt(
                    project_path=project,
                    output_path=project / "exports" / "candidate.pptx",
                    status="passed",
                )

    def test_working_draft_receipt_never_replaces_formal_delivery_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            exports = project / "exports"
            exports.mkdir()
            formal = exports / "current_export_receipt.json"
            formal.write_text(
                json.dumps({"schema": "formal", "status": "passed"}),
                encoding="utf-8",
            )
            draft = exports / "quality-blocked-WORKING-DRAFT.pptx"
            draft.write_bytes(b"editable working draft")

            receipt = _write_working_draft_receipt(
                project_path=project,
                output_path=draft,
                status="quality-blocked",
                source_fingerprint={"files": []},
            )

            self.assertEqual(
                {"schema": "formal", "status": "passed"},
                json.loads(formal.read_text(encoding="utf-8")),
            )
            payload = json.loads(receipt.read_text(encoding="utf-8"))
            self.assertEqual(
                "catalyst.pptx-working-draft-receipt.v1",
                payload["schema"],
            )
            self.assertEqual("quality-blocked", payload["status"])
            self.assertFalse(payload["formal_delivery"])
            self.assertEqual("blocked", payload["quality_gate"])
            self.assertEqual(hashlib.sha256(draft.read_bytes()).hexdigest(), payload["output"]["sha256"])

    def test_working_draft_postflight_binds_sources_without_formal_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            exports = project / "exports"
            exports.mkdir()
            formal = exports / "current_export_receipt.json"
            formal.write_text(
                json.dumps({"schema": "formal", "status": "passed"}),
                encoding="utf-8",
            )
            output = exports / "quality-blocked-WORKING-DRAFT.pptx"
            output.write_bytes(b"editable pptx package")
            clean_base = exports / "quality-blocked-WORKING-DRAFT.clean-base.pptx"
            clean_base.write_bytes(b"clean base")
            svg = project / "svg_output" / "P01.svg"
            svg.parent.mkdir()
            svg.write_text("<svg/>\n", encoding="utf-8")

            with (
                mock.patch(
                    "svg_to_pptx.pptx_package.cli._package_part_counts",
                    return_value={
                        "zip_integrity": "passed",
                        "corrupt_member": None,
                        "slides": 1,
                    },
                ),
                mock.patch(
                    "svg_to_pptx.pptx_package.cli._notes_package_audit",
                    return_value=({"status": "disabled"}, []),
                ),
                mock.patch(
                    "svg_to_pptx.pptx_package.cli._source_resource_audit",
                    return_value={
                        "unresolved_template_tokens": [],
                        "images": {"external": 0},
                        "fonts": {"generic_only_stacks": []},
                    },
                ),
                mock.patch(
                    "svg_to_pptx.pptx_package.cli._quality_report_context",
                    return_value={"status": "not-provided", "categories": {}},
                ),
                mock.patch(
                    "svg_to_pptx.pptx_package.cli.template_parse_cache_stats",
                    return_value={},
                ),
            ):
                report = _write_postflight_report(
                    output_path=output,
                    project_path=project,
                    svg_files=[svg],
                    layout_definition_files=[],
                    pptx_structure="flat",
                    backup_path=None,
                    conversion_trace_path=None,
                    clean_base_path=clean_base,
                    notes={},
                    enable_notes=False,
                    receipt_mode="working-draft",
                )

            self.assertTrue(report.is_file())
            self.assertEqual(
                {"schema": "formal", "status": "passed"},
                json.loads(formal.read_text(encoding="utf-8")),
            )
            receipt = json.loads(
                (exports / "working_draft_receipt.json").read_text(encoding="utf-8")
            )
            self.assertEqual("quality-blocked", receipt["status"])
            self.assertEqual(
                [{"file": "P01.svg", "sha256": hashlib.sha256(svg.read_bytes()).hexdigest()}],
                receipt["source_fingerprint"]["files"],
            )


if __name__ == "__main__":
    unittest.main()
