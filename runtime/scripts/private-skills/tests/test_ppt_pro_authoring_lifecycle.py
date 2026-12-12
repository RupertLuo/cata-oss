#!/usr/bin/env python3
"""Tests for the PPT Pro page-authoring lifecycle.

Boundary: deterministic Skill tests; they exercise task-local evidence only.
"""

from __future__ import annotations

import importlib.util
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import zipfile
import zlib


SKILL_ROOT = Path(__file__).resolve().parents[3] / "skills" / "catalyst-ppt-pro"
SCRIPT = SKILL_ROOT / "scripts" / "author" / "page_authoring_state.py"
SPEC = importlib.util.spec_from_file_location("ppt_authoring_state_tested", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
AUTHORING = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(AUTHORING)

from scripts.author.workflow.stages import authoring as AUTHORING_STAGE
from scripts.author.workflow.stages import closeout as CLOSEOUT_STAGE


def load_gate(name: str):
    path = SKILL_ROOT / "scripts" / "validate" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"{name}_tested", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


PROVENANCE = load_gate("authoring_provenance_gate")
EXECUTION = load_gate("execution_fidelity_gate")
REVISION_MANIFEST = load_gate("revision_manifest_gate")
FINANCIAL_TEXT = load_gate("financial_text_integrity_gate")
LAYOUT_GEOMETRY = load_gate("layout_geometry_gate")
LAYOUT_DIVERSITY = load_gate("layout_diversity_gate")
CONTENT_DENSITY = load_gate("content_density_gate")
SCALE_READINESS = load_gate("scale_readiness_gate")
PREFERENCE = load_gate("preference_contract_gate")
STORYBOARD = load_gate("deck_storyboard_gate")
GENERATION_ROUTE = load_gate("generation_route_gate")
REFINEMENT_CLOSEOUT = load_gate("refinement_closeout")
VISUAL_DIVERSITY = load_gate("visual_diversity_review_gate")
PRESENTATION_ENGINE_SCRIPTS = SKILL_ROOT / "scripts" / "presentation_engine"
sys.path.insert(0, str(PRESENTATION_ENGINE_SCRIPTS))
VISUAL_REVIEW_SPEC = importlib.util.spec_from_file_location(
    "visual_review_tested",
    PRESENTATION_ENGINE_SCRIPTS / "visual_review.py",
)
assert VISUAL_REVIEW_SPEC is not None and VISUAL_REVIEW_SPEC.loader is not None
VISUAL_REVIEW = importlib.util.module_from_spec(VISUAL_REVIEW_SPEC)
VISUAL_REVIEW_SPEC.loader.exec_module(VISUAL_REVIEW)
QUALITY_CHECKER_SPEC = importlib.util.spec_from_file_location(
    "svg_quality_checker_tested",
    PRESENTATION_ENGINE_SCRIPTS / "svg_quality_checker.py",
)
assert QUALITY_CHECKER_SPEC is not None and QUALITY_CHECKER_SPEC.loader is not None
QUALITY_CHECKER = importlib.util.module_from_spec(QUALITY_CHECKER_SPEC)
QUALITY_CHECKER_SPEC.loader.exec_module(QUALITY_CHECKER)
REVISION_RECEIPT_SPEC = importlib.util.spec_from_file_location(
    "revision_receipt_tested",
    SKILL_ROOT / "scripts" / "revision" / "revision_receipt.py",
)
assert REVISION_RECEIPT_SPEC is not None and REVISION_RECEIPT_SPEC.loader is not None
REVISION_RECEIPT = importlib.util.module_from_spec(REVISION_RECEIPT_SPEC)
REVISION_RECEIPT_SPEC.loader.exec_module(REVISION_RECEIPT)


def valid_png_bytes(width: int = 2, height: int = 2) -> bytes:
    from PIL import Image

    stream = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(stream, format="PNG")
    return stream.getvalue()


def write_minimal_pptx(
    path: Path,
    width_emu: int = 12192000,
    height_emu: int = 6858000,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as package:
        package.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
        )
        package.writestr(
            "ppt/presentation.xml",
            '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
            'presentationml/2006/main">'
            f'<p:sldSz cx="{width_emu}" cy="{height_emu}" type="custom"/>'
            "</p:presentation>",
        )


def png_with_unreadable_pixel_stream() -> bytes:
    def chunk(name: bytes, payload: bytes) -> bytes:
        checksum = zlib.crc32(name)
        checksum = zlib.crc32(payload, checksum)
        return struct.pack(">I", len(payload)) + name + payload + struct.pack(">I", checksum)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", b"not-a-zlib-stream")
        + chunk(b"IEND", b"")
    )


class AuthoringLifecycleTest(unittest.TestCase):
    @staticmethod
    def write_valid_candidate(path: Path, *, role: str = "content") -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" '
            'viewBox="0 0 1280 720" data-layout-content-box="70,80,1140,600" '
            f'data-pptx-page-role="{role}" '
            'data-layout-contract-version="2" data-layout-container-check="required">'
            '<g id="module" data-layout-container="body" '
            'data-layout-safe-box="70,80,1140,590" data-layout-align-x="body">'
            '<rect id="body" x="70" y="80" width="1140" '
            'height="590" data-layout-occupancy-zone="true" data-layout-align-x="body"/>'
            '<line id="anchor" x1="70" y1="100" x2="70" y2="670" '
            'data-layout-align-x="body"/></g></svg>\n',
            encoding="utf-8",
        )

    @staticmethod
    def write_starter_scaffold(
        project: Path,
        page: str,
        *,
        role: str,
        candidate: bool = False,
        title_shell: bool = True,
    ) -> None:
        layout = project / "analysis/layout-geometry"
        layout.mkdir(parents=True, exist_ok=True)
        starter = layout / f"{page}.starter.svg"
        starter.write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
            f'data-catalyst-mechanical-shell="true" data-pptx-page-role="{role}">'
            f'<rect id="pptx-background-{page}" x="0" y="0" '
            'width="1280" height="720"/>'
            f'<text id="pptx-title-{page}" x="64" y="76">Title</text>'
            f'<rect id="pptx-title-rule-{page}" x="64" y="112" '
            'width="1152" height="2"/></svg>\n',
            encoding="utf-8",
        )
        suffix = "candidate-scaffold" if candidate else "scaffold"
        AUTHORING.write_json(
            layout / f"{page}.{suffix}.json",
            {
                "starter_svg": {
                    "path": starter.relative_to(project).as_posix(),
                    "sha256": AUTHORING.sha256(starter),
                },
                "contract": (
                    {"content_header": {"mode": "flat-main-title-only"}}
                    if title_shell
                    else {}
                ),
            },
        )

    def test_precomplete_findings_are_diagnostics_and_do_not_select_a_repair_loop(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P02.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text("<svg/>\n", encoding="utf-8")
            reports = {
                family: project / "analysis/page-authoring" / f"P02.{family}.json"
                for family in ("financial-text", "quality", "geometry", "density")
            }
            for path in reports.values():
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('{"status":"failed"}\n', encoding="utf-8")

            with (
                mock.patch.object(AUTHORING, "promote_candidate_reports_for_freeze", return_value=None),
                mock.patch.object(AUTHORING, "require_precomplete_financial_text", return_value=reports["financial-text"]),
                mock.patch.object(AUTHORING, "require_precomplete_quality", return_value=reports["quality"]),
                mock.patch.object(AUTHORING, "require_precomplete_geometry", return_value=reports["geometry"]),
                mock.patch.object(AUTHORING, "require_precomplete_density", return_value=reports["density"]),
            ):
                actual = AUTHORING.require_precomplete_reports(project, "P02", svg)

            self.assertEqual(reports, actual)
            self.assertFalse(hasattr(AUTHORING_STAGE, "_precomplete_repair_budget"))

    @staticmethod
    def create_spec(*, route: str, slides: int, notes: str = "disabled") -> dict[str, object]:
        return {
            "schema_version": 1,
            "workflow_route": route,
            "speaker_notes": notes,
            "scenario": "公司概况",
            "core_request": "形成客户可读的公司介绍",
            "material_policy": {
                "transformation_scope": "expand",
                "external_research": "allowed",
            },
            "length": {"mode": "fixed", "slides": slides},
            "consumption_mode": "readable",
            "information_density": "standard",
            "template_adherence": "not-applicable",
            "visual_style": "professional-finance",
            "image_policy": "none",
            "open_decisions": [],
        }

    def write_body_candidate_fixture(
        self,
        project: Path,
        *,
        role: str = "content",
        authored_body: str = "",
    ) -> Path:
        project.mkdir(parents=True, exist_ok=True)
        (project / "presentation_spec.json").write_text(
            json.dumps(self.create_spec(route="full-create", slides=3)),
            encoding="utf-8",
        )
        (project / "deck_plan.json").write_text(
            json.dumps(
                {
                    "slides": [
                        {"slide_number": 1, "role": "cover", "title": "封面"},
                        {"slide_number": 2, "role": role, "title": "正文"},
                        {"slide_number": 3, "role": "closing", "title": "结束"},
                    ]
                }
            ),
            encoding="utf-8",
        )
        layout = project / "analysis/layout-geometry"
        layout.mkdir(parents=True)
        starter = layout / "P02.starter.svg"
        projected_role = AUTHORING.pptx_page_role(role)
        starter_text = (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
            f'data-pptx-page-role="{projected_role}" '
            'data-catalyst-mechanical-shell="true">'
            '<rect id="pptx-background-P02" x="0" y="0" width="1280" height="720"/>'
            '<text id="pptx-title-P02" x="64" y="76">正文</text>'
            '<rect id="pptx-title-rule-P02" x="64" y="112" width="1152" height="2"/>'
            '</svg>\n'
        )
        starter.write_text(starter_text, encoding="utf-8")
        scaffold_payload = {
            "starter_svg": {
                "path": starter.relative_to(project).as_posix(),
                "sha256": AUTHORING.sha256(starter),
            },
            "contract": {
                "page_role": role,
                "content_header": {
                    "mode": "flat-main-title-only",
                    "title_id_prefix": "pptx-title-",
                    "rule_id_prefix": "pptx-title-rule-",
                }
            },
        }
        for suffix in ("candidate-scaffold", "scaffold"):
            AUTHORING.write_json(layout / f"P02.{suffix}.json", scaffold_payload)
        candidate = project / "analysis/page-candidates/P02/candidate-a/P02.svg"
        candidate.parent.mkdir(parents=True)
        candidate.write_text(
            starter_text.replace("</svg>", authored_body + "</svg>"),
            encoding="utf-8",
        )
        return candidate

    def check_body_candidate(self, project: Path, candidate: Path) -> dict[str, object]:
        with (
            mock.patch.object(
                AUTHORING,
                "run_svg_quality_check",
                return_value=({"categories": {"introduced": {"issues": []}}}, []),
            ),
            mock.patch.object(
                AUTHORING.GEOMETRY_GATE,
                "validate_target",
                return_value={"status": "passed", "failures": [], "warnings": []},
            ),
            mock.patch.object(
                AUTHORING.FINANCIAL_TEXT_GATE,
                "validate",
                return_value={"status": "passed", "failures": [], "warnings": []},
            ),
        ):
            _record, report = AUTHORING.check_candidate_source(
                project,
                "P02",
                candidate,
            )
        return report

    def test_content_candidate_requires_visible_body_beyond_the_mechanical_starter(self) -> None:
        cases = (
            ("starter-only", "content", "", "failed"),
            (
                "defs-only",
                "content",
                '<defs><path id="resource" d="M0 0 L100 100"/></defs>',
                "failed",
            ),
            (
                "empty-text",
                "content",
                '<text id="empty-copy" x="80" y="180"/>',
                "failed",
            ),
            (
                "zero-size-shape",
                "content",
                '<rect id="empty-box" x="80" y="180" width="0" height="100"/>',
                "failed",
            ),
            (
                "text-body",
                "content",
                '<text id="body-copy" x="80" y="180">可见正文</text>',
                "passed",
            ),
            (
                "graphic-body",
                "content",
                '<circle id="body-chart" cx="300" cy="300" r="80"/>',
                "passed",
            ),
            ("structural-page", "closing", "", "passed"),
        )
        for label, role, authored_body, expected in cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as raw:
                project = Path(raw).resolve()
                candidate = self.write_body_candidate_fixture(
                    project,
                    role=role,
                    authored_body=authored_body,
                )
                report = self.check_body_candidate(project, candidate)
                self.assertEqual(expected, report["status"])
                failure_ids = {
                    item.get("id")
                    for item in report["failures"]
                    if isinstance(item, dict)
                }
                if expected == "failed":
                    self.assertEqual(
                        {"content-page-has-no-authored-body"},
                        failure_ids,
                    )
                else:
                    self.assertEqual(set(), failure_ids)

    def test_candidate_still_rejects_a_real_canonical_role_disagreement(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate = self.write_body_candidate_fixture(
                project,
                role="closing",
            )
            scaffold = (
                project
                / "analysis/layout-geometry/P02.candidate-scaffold.json"
            )
            payload = json.loads(scaffold.read_text(encoding="utf-8"))
            payload["contract"]["page_role"] = "content"
            AUTHORING.write_json(scaffold, payload)

            with self.assertRaisesRegex(
                RuntimeError,
                "page role authorities disagree",
            ):
                self.check_body_candidate(project, candidate)

    def test_fresh_create_requires_starter_authority_but_legacy_remains_compatible(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate = self.write_body_candidate_fixture(project)
            candidate.write_text(
                candidate.read_text(encoding="utf-8").replace(
                    ' data-catalyst-mechanical-shell="true"',
                    "",
                ),
                encoding="utf-8",
            )
            (project / "analysis/layout-geometry/P02.candidate-scaffold.json").unlink()

            with self.assertRaisesRegex(
                RuntimeError,
                "compiler starter authority is missing",
            ):
                self.check_body_candidate(project, candidate)

            (project / "presentation_spec.json").write_text(
                '{"workflow_route":"full-create"}\n',
                encoding="utf-8",
            )
            self.assertEqual(
                "passed",
                self.check_body_candidate(project, candidate)["status"],
            )

    def test_cached_pass_cannot_hide_a_starter_only_content_candidate(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate = self.write_body_candidate_fixture(project)
            first = self.check_body_candidate(project, candidate)
            self.assertEqual("failed", first["status"])
            check_path = candidate.with_name("P02.candidate-check.json")
            AUTHORING.write_json(
                check_path,
                {**first, "status": "passed", "failures": []},
            )

            repeated = self.check_body_candidate(project, candidate)

            self.assertEqual("failed", repeated["status"])
            self.assertEqual(
                "content-page-has-no-authored-body",
                repeated["failures"][0]["id"],
            )

    def test_freeze_rejects_a_main_authored_content_page_left_at_its_starter(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=1)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "content", "title": "正文"}
                        ]
                    }
                ),
                encoding="utf-8",
            )
            context = project / "analysis/page-context/P01.usage.json"
            context.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            layout = project / "analysis/layout-geometry"
            layout.mkdir(parents=True)
            starter = layout / "P01.starter.svg"
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" '
                'data-catalyst-mechanical-shell="true" data-pptx-page-role="content">'
                '<rect id="pptx-background-P01" x="0" y="0" width="1280" height="720"/>'
                '<text id="pptx-title-P01" x="64" y="76">正文</text>'
                '<rect id="pptx-title-rule-P01" x="64" y="112" width="1152" height="2"/>'
                '</svg>\n',
                encoding="utf-8",
            )
            AUTHORING.write_json(
                layout / "P01.scaffold.json",
                {
                    "starter_svg": {
                        "path": starter.relative_to(project).as_posix(),
                        "sha256": AUTHORING.sha256(starter),
                    },
                    "contract": {
                        "content_header": {"mode": "flat-main-title-only"}
                    },
                },
            )
            with mock.patch.object(
                AUTHORING.WORKFLOW_TIMING,
                "ensure_started",
                return_value={"existing": True},
            ):
                self.assertEqual("opened", AUTHORING.begin(project, "P01")["status"])

            with self.assertRaisesRegex(
                RuntimeError,
                "contains no visible authored body",
            ):
                AUTHORING.freeze(project, "P01")

            lease = json.loads(
                (project / "analysis/page-authoring/P01.lease.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("active", lease["status"])
            self.assertFalse(
                (project / "analysis/page-authoring/P01.freeze.r001.json").exists()
            )

    def test_p01_quality_findings_are_binding_evidence_not_a_provenance_blocker(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text("<svg/>\n", encoding="utf-8")
            report_path = project / "analysis/page-authoring/P01.precomplete-quality.json"
            AUTHORING.write_json(
                report_path,
                {
                    "schema": AUTHORING.EVIDENCE.QUALITY_REPORT_SCHEMA,
                    "stage": "final",
                    "status": "failed",
                    "summary": {"errors": 4, "warnings": 2},
                    "source_fingerprint": {
                        "algorithm": "sha256",
                        "file_count": 1,
                        "files": [
                            {"file": svg.name, "sha256": AUTHORING.sha256(svg)}
                        ],
                    },
                },
            )

            self.assertEqual(
                report_path,
                AUTHORING.require_first_page_gate(project, 2),
            )
            _report, binding_failures = (
                AUTHORING.EVIDENCE.validate_quality_report_binding_path(
                    report_path,
                    expected_stage="final",
                    expected_files=[svg],
                )
            )
            _report, strict_failures = AUTHORING.EVIDENCE.validate_quality_report_path(
                report_path,
                expected_stage="final",
                expected_files=[svg],
                require_zero_warnings=False,
            )
            self.assertEqual([], binding_failures)
            self.assertIn(
                "quality report status is not releasable: 'failed'",
                strict_failures,
            )
            self.assertIn("quality report does not prove zero errors", strict_failures)

            valid_report = json.loads(report_path.read_text(encoding="utf-8"))
            pending_report = {**valid_report, "status": "pending"}
            self.assertIn(
                "quality report status is invalid",
                AUTHORING.EVIDENCE.quality_report_binding_failures(
                    pending_report,
                    expected_stage="final",
                    expected_files=[svg],
                ),
            )
            missing_counts = {**valid_report, "summary": {}}
            count_failures = AUTHORING.EVIDENCE.quality_report_binding_failures(
                missing_counts,
                expected_stage="final",
                expected_files=[svg],
            )
            self.assertIn(
                "quality report summary errors must be a non-negative integer",
                count_failures,
            )
            self.assertIn(
                "quality report summary warnings must be a non-negative integer",
                count_failures,
            )
            non_numeric_counts = {
                **valid_report,
                "summary": {"errors": "4", "warnings": 0},
            }
            self.assertIn(
                "quality report summary errors must be a non-negative integer",
                AUTHORING.EVIDENCE.quality_report_binding_failures(
                    non_numeric_counts,
                    expected_stage="final",
                    expected_files=[svg],
                ),
            )

            svg.write_text("<svg><!-- changed --></svg>\n", encoding="utf-8")
            _report, stale = AUTHORING.EVIDENCE.validate_quality_report_binding_path(
                report_path,
                expected_stage="final",
                expected_files=[svg],
            )
            self.assertIn("quality report is stale for P01.svg", stale)

    def test_financial_findings_do_not_invalidate_current_report_binding(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw).resolve() / "P01.svg"
            svg.write_text("<svg/>\n", encoding="utf-8")
            report = {
                "schema": "catalyst.finance-text-integrity.v1",
                "status": "failed",
                "source": str(svg),
                "source_fingerprint": {
                    "file_count": 1,
                    "files": [{"file": svg.name, "sha256": AUTHORING.sha256(svg)}],
                },
                "failures": [
                    {
                        "id": "financial-token-frame-too-small",
                        "severity": "Hard",
                    }
                ],
            }

            self.assertEqual(
                [],
                PROVENANCE.financial_text_report_binding_failures(report, svg),
            )
            svg.write_text("<svg><!-- changed --></svg>\n", encoding="utf-8")
            self.assertIn(
                "source fingerprint is stale for P01.svg",
                PROVENANCE.financial_text_report_binding_failures(report, svg),
            )

    def test_authoring_page_keys_support_p100_without_loosening_canonical_form(self) -> None:
        for page, expected in (
            ("P01", 1),
            ("P99", 99),
            ("P100", 100),
            ("P101", 101),
            ("P200", 200),
        ):
            with self.subTest(page=page):
                self.assertEqual(expected, AUTHORING.page_number(page))

        for page in ("P00", "P1", "P010", "Q100"):
            with self.subTest(page=page):
                with self.assertRaises(ValueError):
                    AUTHORING.page_number(page)

    def test_layout_geometry_applies_svg_rotate_transforms(self) -> None:
        origin_rotation, warnings = LAYOUT_GEOMETRY.parse_transform("rotate(90)")
        self.assertEqual([], warnings)
        x, y = origin_rotation.apply(2, 0)
        self.assertAlmostEqual(0, x)
        self.assertAlmostEqual(2, y)

        centered_rotation, warnings = LAYOUT_GEOMETRY.parse_transform(
            "rotate(90 10 20)"
        )
        self.assertEqual([], warnings)
        x, y = centered_rotation.apply(20, 20)
        self.assertAlmostEqual(10, x)
        self.assertAlmostEqual(30, y)

    def test_authored_pages_use_numeric_order_beyond_p99(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            output = project / "svg_output"
            output.mkdir()
            for page in ("P200", "P101", "P99", "P100"):
                (output / f"{page}.svg").write_text("<svg/>\n", encoding="utf-8")

            self.assertEqual(
                ["P99.svg", "P100.svg", "P101.svg", "P200.svg"],
                AUTHORING.authored_pages(project),
            )

    def test_legacy_batch_review_api_is_absent_from_the_authoring_runtime(self) -> None:
        for name in (
            "MAX_ROLLING_REVIEW_PAGES",
            "rolling_review_action",
            "_require_current_review_surface",
        ):
            with self.subTest(name=name):
                self.assertFalse(hasattr(AUTHORING_STAGE, name))

        for name in (
            "rolling_review_transaction",
            "apply_rolling_review_decisions",
            "discard_unreviewed_suffix",
        ):
            with self.subTest(name=name):
                self.assertFalse(hasattr(AUTHORING, name))

        self.assertFalse(
            hasattr(AUTHORING.EXECUTION_JOURNAL, "discard_unreviewed_suffix")
        )

    def test_preference_gate_allows_direct_four_pages_without_user_confirmation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            spec = self.create_spec(route="direct-create", slides=4)
            self.assertEqual([], PREFERENCE.validate_spec(spec, project))

    def test_cover_only_layout_diversity_waits_for_first_content_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir(parents=True)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "cover",
                                "title": "封面",
                            },
                            {
                                "slide_number": 2,
                                "role": "content",
                                "title": "正文",
                            },
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            self.write_valid_candidate(project / "svg_output/P01.svg", role="cover")

            report = LAYOUT_DIVERSITY.validate_svg_project(
                project,
                current_page="P01",
            )

            self.assertEqual("not-applicable", report["status"])
            self.assertEqual("await-first-content-page", report["next_state"])
            self.assertEqual([], report["failures"])

    def test_appendix_divider_is_not_counted_as_a_content_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir(parents=True)
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "cover",
                                "title": "封面",
                            },
                            {
                                "slide_number": 2,
                                "role": "appendix-divider",
                                "title": "附录",
                            },
                            {
                                "slide_number": 3,
                                "role": "content",
                                "title": "附录正文",
                            },
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            self.write_valid_candidate(project / "svg_output/P01.svg", role="cover")
            self.write_valid_candidate(project / "svg_output/P02.svg", role="section")

            report = LAYOUT_DIVERSITY.validate_svg_project(
                project,
                current_page="P02",
            )

            self.assertEqual("not-applicable", report["status"])
            self.assertEqual(0, report["content_page_count"])
            self.assertEqual("await-first-content-page", report["next_state"])

    def test_preference_gate_rejects_direct_five_pages_and_requires_full_route(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            spec = self.create_spec(route="direct-create", slides=5)
            failures = PREFERENCE.validate_spec(spec, project)
            self.assertTrue(any("full-create" in item for item in failures), failures)

    def test_full_create_uses_complete_preferences_without_user_confirmation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            spec = self.create_spec(route="full-create", slides=5)
            self.assertEqual([], PREFERENCE.validate_spec(spec, project))

    def test_storyboard_approval_requires_a_new_user_reply_after_presentation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            analysis = project / "analysis"
            analysis.mkdir()
            (project / "deck_plan.json").write_text(
                json.dumps({
                    "slides": [{
                        "slide_number": 1,
                        "title": "世界模型进入产业验证阶段",
                        "key_message": "产业验证开始从演示转向闭环可用性",
                    }],
                }, ensure_ascii=False),
                encoding="utf-8",
            )
            (analysis / "strategist_decision.json").write_text(
                json.dumps({"decision": "single-direction"}),
                encoding="utf-8",
            )
            (project / "deck_storyboard.md").write_text(
                """# 逐页内容方案

## P01 · 世界模型进入产业验证阶段

- **核心观点**：产业验证开始从演示转向闭环可用性。
""",
                encoding="utf-8",
            )
            storyboard = project / "deck_storyboard.md"
            plan = project / "deck_plan.json"
            decision = analysis / "strategist_decision.json"
            semantic = analysis / "planning_semantic_input.json"
            semantic.write_text(
                json.dumps(
                    {
                        "deck_title": "世界模型产业验证",
                        "slides": [
                            {
                                "title": "世界模型进入产业验证阶段",
                                "key_message": "产业验证开始从演示转向闭环可用性",
                            }
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            challenge = {
                "schema": "catalyst.deck-storyboard-approval-challenge.v1",
                "challenge_id": "a" * 32,
                "issued_at": "2026-08-07T18:01:00+08:00",
                "storyboard_sha256": STORYBOARD.sha256(storyboard),
                "approval_fingerprint": STORYBOARD.approval_fingerprint(project),
            }
            (analysis / "storyboard_approval_challenge.json").write_text(
                json.dumps(challenge, ensure_ascii=False),
                encoding="utf-8",
            )
            approval = {
                "schema": "catalyst.deck-storyboard-approval.v3",
                "status": "approved",
                "approved_by": "user",
                "approved_at": "2026-08-07T18:03:00+08:00",
                "approval_source": "conversation",
                "user_response": "全部确认，继续制作",
                "user_response_scope": "current-storyboard",
                "approval_challenge_id": challenge["challenge_id"],
                "approval_challenge_issued_at": challenge["issued_at"],
                "approved_pages": ["P01"],
                "storyboard_sha256": STORYBOARD.sha256(storyboard),
                "deck_plan_sha256": STORYBOARD.sha256(plan),
                "strategist_decision_sha256": STORYBOARD.sha256(decision),
                "approval_fingerprint": STORYBOARD.approval_fingerprint(project),
                "conversation_presentation": {
                    "format": "markdown",
                    "storyboard_sha256": STORYBOARD.sha256(storyboard),
                    "workflow_action_issued_at": challenge["issued_at"],
                    "authority": "workflow-issued-approval-challenge",
                },
            }
            (analysis / "storyboard_approval.json").write_text(
                json.dumps(approval, ensure_ascii=False),
                encoding="utf-8",
            )
            passed = STORYBOARD.validate_project(project)
            self.assertEqual("passed", passed["status"], passed["failures"])

            plan_payload = json.loads(plan.read_text(encoding="utf-8"))
            plan_payload["slides"][0]["evidence_keys"] = ["SRC-NEW"]
            plan.write_text(
                json.dumps(plan_payload, ensure_ascii=False),
                encoding="utf-8",
            )
            decision.write_text(
                json.dumps({"decision": "single-direction", "source_keys": ["SRC-NEW"]}),
                encoding="utf-8",
            )
            internal_rebinding = STORYBOARD.validate_project(project)
            self.assertEqual(
                "passed",
                internal_rebinding["status"],
                internal_rebinding["failures"],
            )

            semantic_payload = json.loads(semantic.read_text(encoding="utf-8"))
            semantic_payload["deck_title"] = "世界模型产业验证（更新）"
            semantic.write_text(
                json.dumps(semantic_payload, ensure_ascii=False),
                encoding="utf-8",
            )
            semantic_change = STORYBOARD.validate_project(project)
            self.assertEqual(
                "passed",
                semantic_change["status"],
                semantic_change["failures"],
            )
            semantic_payload["deck_title"] = "世界模型产业验证"
            semantic.write_text(
                json.dumps(semantic_payload, ensure_ascii=False),
                encoding="utf-8",
            )

            plan_payload["slides"][0]["key_message"] = "可见核心观点已经变化"
            plan.write_text(
                json.dumps(plan_payload, ensure_ascii=False),
                encoding="utf-8",
            )
            visible_change = STORYBOARD.validate_project(project)
            self.assertTrue(
                any("核心观点" in item for item in visible_change["failures"]),
                visible_change["failures"],
            )
            plan_payload["slides"][0]["key_message"] = (
                "产业验证开始从演示转向闭环可用性"
            )
            plan.write_text(
                json.dumps(plan_payload, ensure_ascii=False),
                encoding="utf-8",
            )

            approval["approval_challenge_id"] = "b" * 32
            (analysis / "storyboard_approval.json").write_text(
                json.dumps(approval, ensure_ascii=False),
                encoding="utf-8",
            )
            failed = STORYBOARD.validate_project(project)
            self.assertTrue(
                any("challenge is stale" in item for item in failed["failures"]),
                failed["failures"],
            )

    def test_scale_reuses_storyboard_report_by_hash_and_reruns_after_tamper(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            analysis = project / "analysis"
            analysis.mkdir()
            plan = project / "deck_plan.json"
            storyboard = project / "deck_storyboard.md"
            decision = analysis / "strategist_decision.json"
            plan.write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "title": "市场验证",
                                "key_message": "验证已进入闭环阶段",
                            }
                        ]
                    },
                    ensure_ascii=False,
                )
                + "\n",
                encoding="utf-8",
            )
            storyboard.write_text(
                "# 逐页内容方案\n\n"
                "## P01 · 市场验证\n\n"
                "- **核心观点**：验证已进入闭环阶段\n",
                encoding="utf-8",
            )
            decision.write_text('{"status":"selected"}\n', encoding="utf-8")
            report_path = analysis / "storyboard_draft_report.json"
            report = STORYBOARD.validate_project(project, require_approval=False)
            self.assertEqual("passed", report["status"], report["failures"])
            report_path.write_text(
                json.dumps(report, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )

            with mock.patch.object(
                SCALE_READINESS.STORYBOARD_GATE,
                "validate_project",
                wraps=SCALE_READINESS.STORYBOARD_GATE.validate_project,
            ) as validate:
                reused = SCALE_READINESS.storyboard_report_for_scale(
                    project,
                    report_path,
                    require_approval=False,
                )
                self.assertEqual(report, reused)
                validate.assert_not_called()

                storyboard.write_text(
                    storyboard.read_text(encoding="utf-8") + "\n",
                    encoding="utf-8",
                )
                refreshed = SCALE_READINESS.storyboard_report_for_scale(
                    project,
                    report_path,
                    require_approval=False,
                )
                self.assertEqual("passed", refreshed["status"], refreshed["failures"])
                validate.assert_called_once_with(
                    project,
                    require_approval=False,
                )

    def test_scale_and_generation_route_identify_direct_create(self) -> None:
        spec = self.create_spec(route="direct-create", slides=4)
        self.assertTrue(SCALE_READINESS.is_direct_create(spec))
        self.assertEqual("direct-create", GENERATION_ROUTE.workflow_route(spec))
        self.assertFalse(GENERATION_ROUTE.speaker_notes_requested(spec))

    def test_representative_review_is_only_validated_when_explicitly_present(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.assertFalse(GENERATION_ROUTE.representative_review_required(project))
            review = project / "analysis/representative_review.json"
            review.parent.mkdir(parents=True)
            review.write_text("{}\n", encoding="utf-8")
            self.assertTrue(GENERATION_ROUTE.representative_review_required(project))

    def test_closeout_omits_notes_and_exports_no_notes_when_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=2)),
                encoding="utf-8",
            )
            steps = REFINEMENT_CLOSEOUT.build_steps(project, None)
            labels = [label for label, _ in steps]
            self.assertEqual(
                [
                    "final-svg-diagnostics",
                    "editable-pptx-export-and-postflight",
                ],
                labels,
            )
            export = dict(steps)["editable-pptx-export-and-postflight"]
            self.assertIn("--no-notes", export)

    def test_closeout_keeps_notes_pipeline_when_requested(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    self.create_spec(
                        route="direct-create",
                        slides=2,
                        notes="requested",
                    )
                ),
                encoding="utf-8",
            )
            steps = REFINEMENT_CLOSEOUT.build_steps(project, None)
            labels = [label for label, _ in steps]
            self.assertEqual(1, labels.count("speaker-notes-split"))
            export = dict(steps)["editable-pptx-export-and-postflight"]
            self.assertNotIn("--no-notes", export)

    def test_closeout_page_failure_receipt_is_hash_bound(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir(parents=True)
            (project / "exports").mkdir()
            (project / "analysis").mkdir()
            svg = project / "svg_output/P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>\n',
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                '{"slides":[{"slide_number":1}]}\n',
                encoding="utf-8",
            )
            failure = {
                "kind": "page-native-conversion",
                "page": "P01",
                "svg_path": "svg_output/P01.svg",
                "svg_sha256": REFINEMENT_CLOSEOUT.sha256(svg),
                "reason": "unsupported visual SVG element",
            }
            (project / "exports/current_export_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "failed",
                        "failure": failure,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            with mock.patch.object(
                REFINEMENT_CLOSEOUT,
                "authoring_trust_failures",
                return_value=[],
            ):
                self.assertEqual(
                    failure,
                    REFINEMENT_CLOSEOUT._current_export_page_failure(project),
                )
                svg.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg"><text>B</text></svg>\n',
                    encoding="utf-8",
                )
                self.assertIsNone(
                    REFINEMENT_CLOSEOUT._current_export_page_failure(project)
                )

    def test_closeout_page_failure_rejects_forged_schema_and_noncanonical_page(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir(parents=True)
            (project / "exports").mkdir()
            canonical_svg = project / "svg_output/P01.svg"
            canonical_svg.write_text("<svg><text>A</text></svg>\n", encoding="utf-8")
            noncanonical_svg = project / "svg_output/P001.svg"
            noncanonical_svg.write_text("<svg><text>A</text></svg>\n", encoding="utf-8")
            (project / "deck_plan.json").write_text(
                '{"slides":[{"slide_number":1}]}\n',
                encoding="utf-8",
            )
            failure = {
                "kind": "page-native-conversion",
                "page": "P01",
                "svg_path": "svg_output/P01.svg",
                "svg_sha256": REFINEMENT_CLOSEOUT.sha256(canonical_svg),
                "reason": "unsupported visual SVG element",
            }
            receipt = project / "exports/current_export_receipt.json"
            with mock.patch.object(
                REFINEMENT_CLOSEOUT,
                "authoring_trust_failures",
                return_value=[],
            ):
                receipt.write_text(
                    json.dumps(
                        {"schema": "forged.v0", "status": "failed", "failure": failure}
                    )
                    + "\n",
                    encoding="utf-8",
                )
                self.assertIsNone(
                    REFINEMENT_CLOSEOUT._current_export_page_failure(project)
                )
                failure = {
                    **failure,
                    "page": "P001",
                    "svg_path": "svg_output/P001.svg",
                    "svg_sha256": REFINEMENT_CLOSEOUT.sha256(noncanonical_svg),
                }
                receipt.write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.pptx-export-receipt.v1",
                            "status": "failed",
                            "failure": failure,
                        }
                    )
                    + "\n",
                    encoding="utf-8",
                )
                self.assertIsNone(
                    REFINEMENT_CLOSEOUT._current_export_page_failure(project)
                )

    def test_closeout_page_failure_report_reuses_the_existing_one_page_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir(parents=True)
            (project / "exports").mkdir()
            (project / "analysis").mkdir()
            svg = project / "svg_output/P02.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg"><text>A</text></svg>\n',
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                '{"slides":[{"slide_number":1},{"slide_number":2}]}\n',
                encoding="utf-8",
            )
            failure = {
                "kind": "page-native-conversion",
                "page": "P02",
                "svg_path": "svg_output/P02.svg",
                "svg_sha256": REFINEMENT_CLOSEOUT.sha256(svg),
                "reason": "unsupported visual SVG element",
            }
            (project / "exports/current_export_receipt.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "failed",
                        "failure": failure,
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            report = {
                "schema": REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                "project": str(project),
                "status": "failed",
                "failure_scope": "deterministic-command",
                "failed_step": "editable-pptx-export-and-postflight",
                "trust": {"status": "passed", "failures": []},
                "source_fingerprint": REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                    REFINEMENT_CLOSEOUT.source_inputs(project)
                ),
                "repairable_page_failure": failure,
            }
            with mock.patch.object(
                REFINEMENT_CLOSEOUT,
                "authoring_trust_failures",
                return_value=[],
            ):
                self.assertEqual(
                    failure,
                    REFINEMENT_CLOSEOUT.repairable_page_failure(project, report),
                )
                report["failed_step"] = "final-svg-diagnostics"
                self.assertIsNone(
                    REFINEMENT_CLOSEOUT.repairable_page_failure(project, report)
                )

    def test_notes_timeout_is_technical_and_does_not_bind_a_previous_export(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    self.create_spec(
                        route="revise-existing",
                        slides=2,
                        notes="requested",
                    )
                ),
                encoding="utf-8",
            )
            previous = project / "exports/previous.pptx"
            previous.parent.mkdir(parents=True)
            previous.write_bytes(b"previous export")
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": previous.relative_to(project).as_posix(),
                        "sha256": REFINEMENT_CLOSEOUT.sha256(previous),
                    },
                },
            )
            with (
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "authoring_trust_failures",
                    return_value=[],
                ),
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "build_steps",
                    return_value=[("speaker-notes-split", ["notes-split"])],
                ),
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "run_step",
                    return_value=(124, 0.01, ["speaker notes splitter timed out"]),
                ),
                mock.patch.object(
                    sys,
                    "argv",
                    ["refinement-closeout", str(project)],
                ),
            ):
                self.assertEqual(124, REFINEMENT_CLOSEOUT.main())

            report = json.loads(
                (project / "analysis/refinement_closeout_report.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("failed", report["status"])
            self.assertEqual("deterministic-command", report["failure_scope"])
            self.assertEqual("speaker-notes-split", report["failed_step"])
            self.assertEqual([], report["release_errors"])
            self.assertNotIn("output", report)
            self.assertNotIn("output_sha256", report)

    def test_closeout_aggregate_report_is_bound_to_current_source_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            for relative, payload in (
                (
                    "presentation_spec.json",
                    json.dumps(self.create_spec(route="direct-create", slides=1)),
                ),
                ("deck_plan.json", json.dumps({"slides": [{"role": "cover"}]})),
                ("design_spec.md", "# Design\n"),
                ("spec_lock.md", "# Lock\n"),
            ):
                path = project / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(payload + "\n", encoding="utf-8")
            svg = project / "svg_output/P01.svg"
            self.write_valid_candidate(svg)
            lease = project / "analysis/page-authoring/P01.lease.json"
            REFINEMENT_CLOSEOUT.atomic_write_json(
                lease,
                {
                    "schema": "catalyst.page-authoring-lease.v1",
                    "page": "P01",
                    "status": "completed",
                },
            )
            receipt = project / "analysis/page-authoring/P01.receipt.json"
            REFINEMENT_CLOSEOUT.atomic_write_json(
                receipt,
                {
                    "schema": "catalyst.page-authoring-receipt.v1",
                    "page": "P01",
                    "lease_sha256": REFINEMENT_CLOSEOUT.sha256(lease),
                    "svg_path": "svg_output/P01.svg",
                    "svg_sha256": REFINEMENT_CLOSEOUT.sha256(svg),
                    "previous_receipt_sha256": None,
                },
            )
            report = {
                "schema": REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                "status": "quality-blocked",
                "project": str(project.resolve()),
                "trust": {"status": "passed", "failures": []},
                "source_fingerprint": REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                    REFINEMENT_CLOSEOUT.source_inputs(project)
                ),
                "release_errors": [
                    REFINEMENT_CLOSEOUT._release_error(
                        "requested-page-missing-or-key-page-blank",
                        "P01 is blank in the exported package",
                    )
                ],
            }
            self.assertFalse(REFINEMENT_CLOSEOUT.report_is_fresh(project, report))
            self.assertFalse(
                REFINEMENT_CLOSEOUT.report_is_fresh(
                    project,
                    {**report, "project": str(project / "other")},
                )
            )
            self.assertFalse(
                REFINEMENT_CLOSEOUT.report_is_fresh(
                    project,
                    {key: value for key, value in report.items() if key != "trust"},
                )
            )
            self.assertFalse(
                REFINEMENT_CLOSEOUT.report_is_fresh(
                    project,
                    {
                        **report,
                        "status": "failed",
                        "failure_scope": "unknown-scope",
                        "failure_reason": "untrusted hand-written terminal",
                        "release_errors": [],
                    },
                )
            )
            receipt.write_text(receipt.read_text(encoding="utf-8") + "\n", encoding="utf-8")
            self.assertFalse(REFINEMENT_CLOSEOUT.report_is_fresh(project, report))

    def test_closeout_rejects_symlinked_svg_and_author_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"role": "cover"}]}),
                encoding="utf-8",
            )
            external = project / "external"
            external.mkdir()
            svg_target = external / "P01.svg"
            self.write_valid_candidate(svg_target)
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir()
            svg.symlink_to(svg_target)
            receipt_target = external / "P01.receipt.json"
            receipt_target.write_text("{}\n", encoding="utf-8")
            receipt = project / "analysis/page-authoring/P01.receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.symlink_to(receipt_target)

            failures = REFINEMENT_CLOSEOUT.authoring_trust_failures(project)

            self.assertIn("P01 authoring trust files must not be symlinks", failures)

    def test_closeout_rejects_symlinked_authoring_directories(self) -> None:
        for relative, expected in (
            ("svg_output", "svg_output directory must not be a symlink"),
            (
                "analysis/page-authoring",
                "page-authoring directory must not be a symlink",
            ),
        ):
            with self.subTest(relative=relative), tempfile.TemporaryDirectory() as raw:
                project = Path(raw) / "project"
                project.mkdir()
                (project / "deck_plan.json").write_text(
                    json.dumps({"slides": [{"role": "cover"}]}),
                    encoding="utf-8",
                )
                external = Path(raw) / "external"
                external.mkdir()
                target = project / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(external, target_is_directory=True)

                failures = REFINEMENT_CLOSEOUT.authoring_trust_failures(project)

                self.assertIn(expected, failures)

    def test_closeout_classifies_malformed_slide_xml_as_an_unopenable_pptx(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"role": "cover"}]}),
                encoding="utf-8",
            )
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True)
            with zipfile.ZipFile(export, "w") as package:
                package.writestr("[Content_Types].xml", "<Types/>")
                package.writestr(
                    "ppt/presentation.xml",
                    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"/>',
                )
                package.writestr("ppt/slides/slide1.xml", "<p:sld")
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": "exports/final.pptx",
                        "sha256": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                },
            )

            errors = REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(1, len(errors))
            self.assertEqual("pptx-missing-corrupt-or-unopenable", errors[0]["kind"])

    def test_closeout_rejects_malformed_non_key_slide_xml(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"role": "cover"},
                            {"role": "content"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True)
            with zipfile.ZipFile(export, "w") as package:
                package.writestr("[Content_Types].xml", "<Types/>")
                package.writestr(
                    "ppt/presentation.xml",
                    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"/>',
                )
                package.writestr(
                    "ppt/slides/slide1.xml",
                    '<p:sld xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld><p:spTree><p:sp/>'
                    "</p:spTree></p:cSld></p:sld>",
                )
                package.writestr("ppt/slides/slide2.xml", "<p:sld")
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": "exports/final.pptx",
                        "sha256": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                },
            )

            errors = REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(1, len(errors))
            self.assertEqual("pptx-missing-corrupt-or-unopenable", errors[0]["kind"])

    def test_closeout_classifies_an_empty_key_page_as_blank(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"role": "cover"}]}),
                encoding="utf-8",
            )
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True)
            with zipfile.ZipFile(export, "w") as package:
                package.writestr("[Content_Types].xml", "<Types/>")
                package.writestr(
                    "ppt/presentation.xml",
                    '<p:presentation xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"/>',
                )
                package.writestr(
                    "ppt/slides/slide1.xml",
                    '<p:sld xmlns:p="http://schemas.openxmlformats.org/'
                    'presentationml/2006/main"><p:cSld><p:spTree><p:sp/>'
                    "</p:spTree>"
                    "</p:cSld></p:sld>",
                )
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": "exports/final.pptx",
                        "sha256": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                },
            )

            errors = REFINEMENT_CLOSEOUT.export_release_errors(project)

            self.assertEqual(1, len(errors))
            self.assertEqual(
                "requested-page-missing-or-key-page-blank",
                errors[0]["kind"],
            )

    def test_fresh_create_cannot_downgrade_v2_authoring_by_deleting_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis").mkdir(parents=True)
            (project / "analysis/create_contract.json").write_text(
                '{"schema":"catalyst.ppt-create-contract.v1"}\n',
                encoding="utf-8",
            )
            state = project / "analysis/workflow_state.json"
            state.write_text("{}\n", encoding="utf-8")
            state.unlink()
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=1)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"role": "cover"}]}),
                encoding="utf-8",
            )
            svg = project / "svg_output/P01.svg"
            self.write_valid_candidate(svg)
            lease = project / "analysis/page-authoring/P01.lease.json"
            REFINEMENT_CLOSEOUT.atomic_write_json(
                lease,
                {
                    "schema": "catalyst.page-authoring-lease.v1",
                    "page": "P01",
                    "status": "completed",
                },
            )
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "analysis/page-authoring/P01.receipt.json",
                {
                    "schema": "catalyst.page-authoring-receipt.v1",
                    "page": "P01",
                    "lease_sha256": REFINEMENT_CLOSEOUT.sha256(lease),
                    "svg_path": "svg_output/P01.svg",
                    "svg_sha256": REFINEMENT_CLOSEOUT.sha256(svg),
                    "previous_receipt_sha256": None,
                },
            )

            failures = REFINEMENT_CLOSEOUT.authoring_trust_failures(project)

            self.assertIn("P01 authoring lease schema or page is invalid", failures)
            self.assertIn("P01 authoring receipt schema or page is invalid", failures)

    def test_template_missing_or_stale_report_is_technical_not_release_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            spec = self.create_spec(route="revise-existing", slides=1)
            spec["template_adherence"] = "strict"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec),
                encoding="utf-8",
            )
            plan = project / "analysis/template_inheritance_plan.json"
            plan.parent.mkdir(parents=True)
            plan.write_text("{}\n", encoding="utf-8")
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True)
            export.write_bytes(b"current export")
            receipt = project / "exports/current_export_receipt.json"
            REFINEMENT_CLOSEOUT.atomic_write_json(
                receipt,
                {
                    "status": "passed",
                    "output": {
                        "path": "exports/final.pptx",
                        "sha256": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                },
            )
            stale_report = project / "analysis/template_inheritance_report.json"
            REFINEMENT_CLOSEOUT.atomic_write_json(
                stale_report,
                {
                    "schema": "catalyst.template-inheritance-report.v1",
                    "status": "failed",
                    "phase": "post-export",
                    "project": str(project.resolve()),
                    "template_policy": "strict",
                    "source_fingerprints": {"plan": "stale", "pptx": "stale"},
                    "failures": ["template contract failed"],
                },
            )
            with (
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "authoring_trust_failures",
                    return_value=[],
                ),
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "build_steps",
                    return_value=[("native-template-inheritance", ["template-gate"])],
                ),
                mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "run_step",
                    return_value=(1, 0.01, ["template gate failed"]),
                ),
                mock.patch.object(sys, "argv", ["refinement-closeout", str(project)]),
            ):
                self.assertEqual(1, REFINEMENT_CLOSEOUT.main())

            aggregate = json.loads(
                (project / "analysis/refinement_closeout_report.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("failed", aggregate["status"])
            self.assertEqual("input-trust", aggregate["failure_scope"])
            self.assertEqual([], aggregate["release_errors"])

    def test_fresh_explicit_template_failure_is_the_fifth_release_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            spec = self.create_spec(route="revise-existing", slides=1)
            spec["template_adherence"] = "strict"
            (project / "presentation_spec.json").write_text(
                json.dumps(spec),
                encoding="utf-8",
            )
            plan = project / "analysis/template_inheritance_plan.json"
            plan.parent.mkdir(parents=True)
            plan.write_text("{}\n", encoding="utf-8")
            export = project / "exports/final.pptx"
            export.parent.mkdir(parents=True)
            export.write_bytes(b"current export")
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "exports/current_export_receipt.json",
                {
                    "status": "passed",
                    "output": {
                        "path": "exports/final.pptx",
                        "sha256": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                },
            )
            REFINEMENT_CLOSEOUT.atomic_write_json(
                project / "analysis/template_inheritance_report.json",
                {
                    "schema": "catalyst.template-inheritance-report.v1",
                    "status": "failed",
                    "phase": "post-export",
                    "project": str(project),
                    "template_policy": "brand-recompose",
                    "source_fingerprints": {
                        "plan": REFINEMENT_CLOSEOUT.sha256(plan),
                        "pptx": REFINEMENT_CLOSEOUT.sha256(export),
                    },
                    "failures": ["source Master relationship was not preserved"],
                },
            )

            with self.assertRaisesRegex(RuntimeError, "missing, invalid, or stale"):
                REFINEMENT_CLOSEOUT._template_release_error(project)

            report_path = project / "analysis/template_inheritance_report.json"
            report = json.loads(report_path.read_text(encoding="utf-8"))
            report["template_policy"] = "strict"
            REFINEMENT_CLOSEOUT.atomic_write_json(report_path, report)

            error = REFINEMENT_CLOSEOUT._template_release_error(project)

            self.assertIsNotNone(error)
            self.assertEqual(
                "explicit-non-negotiable-requirement-violated",
                error["kind"],
            )

    def test_closeout_has_no_default_model_review_surface(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=2)),
                encoding="utf-8",
            )
            steps = REFINEMENT_CLOSEOUT.build_steps(project, None)
            labels = [label for label, _ in steps]
            self.assertIn("editable-pptx-export-and-postflight", labels)
            self.assertFalse(any("review" in label for label in labels))
            plan = " ".join(token for _label, command in steps for token in command)
            self.assertNotIn("visual_diversity_review.json", plan)

    def test_visual_diversity_prepare_rejects_an_empty_render_surface(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            report = project / "analysis/layout_diversity_report.json"
            report.parent.mkdir(parents=True)
            report.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.actual-layout-diversity-report.v1",
                        "multimodal_review_candidates": [],
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaisesRegex(ValueError, "no authored SVG pages"):
                VISUAL_DIVERSITY.prepare_review(
                    project,
                    project / "analysis/visual_diversity_review.json",
                )

    def test_full_render_surface_prunes_removed_pages_and_manifest_entries(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            output = Path(raw)
            (output / "P01.png").write_bytes(b"one")
            (output / "P02.png").write_bytes(b"two")
            (output / "manifest.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.render-review-surface.v1",
                        "slide_size": {
                            "width_emu": 12192000,
                            "height_emu": 6858000,
                        },
                        "render_size": {"width": 1280, "height": 720},
                        "pages": {
                            "P01.svg": {"source_sha256": "one"},
                            "P02.svg": {"source_sha256": "two"},
                        },
                    }
                ),
                encoding="utf-8",
            )
            VISUAL_REVIEW.prune_stale_render_pages(output, ["P01.svg"])
            self.assertTrue((output / "P01.png").is_file())
            self.assertFalse((output / "P02.png").exists())
            manifest = json.loads((output / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(["P01.svg"], sorted(manifest["pages"]))

    def test_local_render_publishes_png_and_manifest_atomically(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg = project / "svg_output/P01.svg"
            output = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            output.parent.mkdir(parents=True)
            svg.write_text("<svg>new</svg>\n", encoding="utf-8")
            output.write_bytes(b"previous-render")

            def incomplete(_source: Path, staged: Path, **_kwargs: object) -> bool:
                staged.write_bytes(b"not-a-png")
                return True

            with mock.patch.object(
                VISUAL_REVIEW,
                "load_engine_renderer",
                return_value=(incomplete, lambda: {}),
            ):
                records = VISUAL_REVIEW.render_pages_local(
                    project,
                    ["P01.svg"],
                    output.parent,
                )

            self.assertFalse(records[0]["ok"])
            self.assertEqual(b"previous-render", output.read_bytes())
            manifest = json.loads(
                (output.parent / "manifest.json").read_text(encoding="utf-8")
            )
            self.assertNotIn("P01.svg", manifest["pages"])

    def test_local_render_manifest_uses_portable_relative_paths(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            output = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            svg.write_text("<svg>portable</svg>\n", encoding="utf-8")

            def render(_source: Path, staged: Path, **_kwargs: object) -> bool:
                staged.write_bytes(valid_png_bytes())
                return True

            with (
                mock.patch.object(
                    VISUAL_REVIEW,
                    "load_engine_renderer",
                    return_value=(render, lambda: {}),
                ),
                mock.patch.object(VISUAL_REVIEW, "is_all_background", return_value=False),
            ):
                records = VISUAL_REVIEW.render_pages_local(
                    project,
                    ["P01.svg"],
                    output.parent,
                )

            self.assertTrue(records[0]["ok"], records[0])
            manifest = json.loads(
                (output.parent / "manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual("svg_output/P01.svg", manifest["pages"]["P01.svg"]["source"])
            self.assertEqual(
                "analysis/renders/P01.png",
                manifest["pages"]["P01.svg"]["render"],
            )

    def test_packaged_engine_smoke_requires_exact_canvas(self) -> None:
        def render(_source: Path, output: Path, **kwargs: object) -> bool:
            output.write_bytes(
                valid_png_bytes(int(kwargs["width"]), int(kwargs["height"]))
            )
            return True

        with mock.patch.object(
            VISUAL_REVIEW,
            "load_engine_renderer",
            return_value=(render, lambda: ("fixture", "ready", None)),
        ):
            report = VISUAL_REVIEW.engine_render_smoke_test()

        self.assertEqual("passed", report["status"])
        self.assertEqual({"width": 64, "height": 36}, report["dimensions"])

    def test_local_render_preserves_backend_error_and_previous_png(self) -> None:
        from svg_to_pptx.pptx_package import media

        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg = project / "svg_output/P01.svg"
            output = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            output.parent.mkdir(parents=True)
            svg.write_text('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"/>')
            output.write_bytes(b"previous-render")
            with (
                mock.patch.object(media, "PNG_RENDERER", "cairosvg"),
                mock.patch.object(media, "cairosvg", mock.Mock(svg2png=mock.Mock(side_effect=SystemError("gradient clipping failed"))), create=True),
            ):
                records = VISUAL_REVIEW.render_pages_local(project, ["P01.svg"], output.parent)
            self.assertFalse(records[0]["ok"])
            self.assertIn("backend=cairosvg", records[0]["error"])
            self.assertIn("SystemError: gradient clipping failed", records[0]["error"])
            self.assertNotIn("backend is unavailable", records[0]["error"])
            self.assertEqual(b"previous-render", output.read_bytes())

    def test_export_render_uses_packaged_engine_and_reuses_hash_bound_png(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            deck = project / "exports/deck.pptx"
            write_minimal_pptx(deck)
            output_dir = project / "analysis/export-renders"

            def render(_deck: Path, page: int, output: Path, **kwargs: object):
                output.write_bytes(
                    valid_png_bytes(int(kwargs["width"]), int(kwargs["height"]))
                )
                return {
                    "status": "passed",
                    "page": page,
                    "renderer": "fixture",
                    "diagnostic_count": 0,
                }

            with (
                mock.patch.object(
                    VISUAL_REVIEW,
                    "receipt_bound_export",
                    return_value=(deck, VISUAL_REVIEW.sha256(deck)),
                ),
                mock.patch.object(
                    VISUAL_REVIEW,
                    "render_pptx_page_engine",
                    side_effect=render,
                ) as renderer,
                mock.patch.object(VISUAL_REVIEW, "is_all_background", return_value=False),
            ):
                first = VISUAL_REVIEW.render_export_pages_engine(
                    project, ["P01.svg"], output_dir
                )
                second = VISUAL_REVIEW.render_export_pages_engine(
                    project, ["P01.svg"], output_dir
                )

            self.assertTrue(first[0]["ok"], first[0])
            self.assertTrue(second[0]["reused"], second[0])
            self.assertEqual(1, renderer.call_count)
            manifest = json.loads(
                (output_dir / "manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual("fixture", manifest["pages"]["P01.svg"]["renderer"])

    def test_publish_render_rejects_a_corrupt_png_with_valid_signature(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            staged = root / ".P01.part.png"
            output = root / "P01.png"
            staged.write_bytes(b"\x89PNG\r\n\x1a\nnot-a-decodable-image")

            with self.assertRaisesRegex(RuntimeError, "decodable PNG"):
                VISUAL_REVIEW.publish_render(staged, output)

            self.assertFalse(output.exists())

    def test_publish_render_rejects_png_with_unreadable_pixel_stream(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            staged = root / ".P01.part.png"
            output = root / "P01.png"
            staged.write_bytes(png_with_unreadable_pixel_stream())

            with self.assertRaisesRegex(RuntimeError, "decodable PNG"):
                VISUAL_REVIEW.publish_render(staged, output)

            self.assertFalse(output.exists())

    def test_local_render_uses_the_template_native_canvas(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            output = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1122 794"/>',
                encoding="utf-8",
            )
            received: dict[str, object] = {}

            def render(_source: Path, staged: Path, **kwargs: object) -> bool:
                received.update(kwargs)
                staged.write_bytes(valid_png_bytes())
                return True

            canvas = VISUAL_REVIEW.ProjectCanvas(
                width=1122,
                height=794,
                name="Template native",
                source="test-frame-pack",
            )
            with (
                mock.patch.object(
                    VISUAL_REVIEW,
                    "load_engine_renderer",
                    return_value=(render, lambda: {}),
                ),
                mock.patch.object(VISUAL_REVIEW, "is_all_background", return_value=False),
            ):
                records = VISUAL_REVIEW.render_pages_local(
                    project,
                    ["P01.svg"],
                    output.parent,
                    canvas,
                )

            self.assertTrue(records[0]["ok"], records[0])
            self.assertEqual({"width": 1122, "height": 794}, received)
    def test_current_render_accepts_legacy_windows_manifest_separators(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            render = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            render.parent.mkdir(parents=True)
            svg.write_text("<svg>legacy</svg>\n", encoding="utf-8")
            render.write_bytes(b"legacy-render")
            AUTHORING.write_json(
                render.parent / "manifest.json",
                {
                    "schema": "catalyst.render-review-surface.v1",
                    "pages": {
                        "P01.svg": {
                            "source": "svg_output\\P01.svg",
                            "source_sha256": AUTHORING.sha256(svg),
                            "render": "analysis\\renders\\P01.png",
                            "render_sha256": AUTHORING.sha256(render),
                        }
                    },
                },
            )

            self.assertEqual(
                render,
                AUTHORING.current_render_artifact(project, "P01"),
            )

    def test_referenced_authored_pattern_requires_explicit_native_preset(self) -> None:
        root = QUALITY_CHECKER.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<defs><pattern id="grid" width="8" height="8">'
            '<path d="M0 0L8 8"/></pattern></defs>'
            '<rect width="100" height="100" fill="url(#grid)"/>'
            '</svg>'
        )
        result = {"errors": [], "warnings": []}

        QUALITY_CHECKER.SVGQualityChecker()._check_pattern_fills(root, result)

        self.assertEqual([], result["warnings"])
        self.assertEqual(1, len(result["errors"]))
        self.assertIn("has no data-pptx-pattern", result["errors"][0])

        root.find(".//{http://www.w3.org/2000/svg}pattern").set(
            "data-pptx-pattern", "lgGrid"
        )
        result = {"errors": [], "warnings": []}
        QUALITY_CHECKER.SVGQualityChecker()._check_pattern_fills(root, result)
        self.assertEqual([], result["errors"])

    def test_render_current_page_recovers_once_from_incomplete_success(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text("<svg>stable</svg>\n", encoding="utf-8")
            calls = 0

            def renderer(*_args: object, **_kwargs: object) -> mock.Mock:
                nonlocal calls
                calls += 1
                if calls == 2:
                    render = project / "analysis/renders/P01.png"
                    render.parent.mkdir(parents=True, exist_ok=True)
                    render.write_bytes(b"canonical-render")
                    AUTHORING.write_json(
                        render.parent / "manifest.json",
                        {
                            "schema": "catalyst.render-review-surface.v1",
                            "pages": {
                                "P01.svg": {
                                    "source": "svg_output/P01.svg",
                                    "source_sha256": AUTHORING.sha256(svg),
                                    "render": "analysis/renders/P01.png",
                                    "render_sha256": AUTHORING.sha256(render),
                                }
                            },
                        },
                    )
                return mock.Mock(returncode=0, stdout="{}", stderr="")

            with mock.patch.object(AUTHORING.PROCESS, "run", side_effect=renderer):
                rendered = AUTHORING.render_current_page(project, "P01", backend="engine")

            self.assertEqual(2, calls)
            self.assertEqual(project / "analysis/renders/P01.png", rendered)
            self.assertEqual("<svg>stable</svg>\n", svg.read_text(encoding="utf-8"))

    def test_visual_diversity_prepare_rejects_stale_render_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg = project / "svg_output/P01.svg"
            render = project / "analysis/renders/P01.png"
            svg.parent.mkdir(parents=True)
            render.parent.mkdir(parents=True)
            svg.write_text("<svg>first</svg>\n", encoding="utf-8")
            render.write_bytes(b"png")
            (render.parent / "contact-sheet.png").write_bytes(b"contact")
            (render.parent / "manifest.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.render-review-surface.v1",
                        "pages": {
                            "P01.svg": {
                                "source_sha256": VISUAL_DIVERSITY.sha256(svg),
                                "render_sha256": VISUAL_DIVERSITY.sha256(render),
                            }
                        },
                    }
                ),
                encoding="utf-8",
            )
            report = project / "analysis/layout_diversity_report.json"
            report.write_text(
                json.dumps(
                    {
                        "schema": "catalyst.actual-layout-diversity-report.v1",
                        "multimodal_review_candidates": [],
                    }
                ),
                encoding="utf-8",
            )
            VISUAL_DIVERSITY.prepare_review(
                project,
                project / "analysis/visual_diversity_review.json",
            )
            svg.write_text("<svg>changed</svg>\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "stale for P01.svg"):
                VISUAL_DIVERSITY.prepare_review(
                    project,
                    project / "analysis/visual_diversity_review.json",
                )






    def test_approximate_container_findings_are_review_warnings_not_hard_failures(self) -> None:
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg" '
            'data-layout-contract-version="2" data-layout-container-check="required">'
            '<g data-layout-container="flow" data-layout-safe-box="100,100,100,100">'
            '<text id="label" x="94" y="120" font-size="16">近似提示</text>'
            '<path id="connector" d="M 90 110 L 210 110" '
            'data-layout-obstacle="true"/>'
            '</g></svg>'
        )

        failures, warnings, container_count = LAYOUT_GEOMETRY.container_integrity(root)

        self.assertEqual(1, container_count)
        failure_ids = {item["id"] for item in failures}
        warning_ids = {item["id"] for item in warnings}
        self.assertNotIn("container-text-overflow", failure_ids)
        self.assertNotIn("container-text-obstacle-collision", failure_ids)
        self.assertIn("container-text-overflow", warning_ids)
        self.assertIn("container-text-obstacle-collision", warning_ids)

        page = {"failures": [], "warnings": warnings, "exemption": None}
        LAYOUT_GEOMETRY.classify_report_findings(page)
        self.assertEqual("passed", page["status"])
        self.assertEqual([], page["failures"])
        self.assertEqual(
            {"Advisory"},
            {item["severity"] for item in page["warnings"]},
        )

    def test_structured_title_safe_area_alone_does_not_rewrite_planning_title(self) -> None:
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg" '
            'data-catalyst-frame-role="body" '
            'data-catalyst-title-safe-area="100,20,900,80">'
            '<text id="pptx-title-01" data-pptx-role="title" '
            'x="100" y="180" font-size="32">错误下沉标题</text>'
            '</svg>'
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root)

        self.assertEqual([], failures)

        inside = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg" '
            'data-catalyst-frame-role="body" '
            'data-catalyst-title-safe-area="100,20,900,80">'
            '<text id="pptx-title-01" data-pptx-role="title" '
            'x="120" y="70" font-size="32">正确标题</text>'
            '</svg>'
        )
        self.assertEqual([], LAYOUT_GEOMETRY.title_safe_area_failures(inside))

    def test_native_template_title_placeholder_is_a_semantic_title(self) -> None:
        template = (
            SKILL_ROOT
            / "assets"
            / "presentation-engine"
            / "templates"
            / "decks"
            / "中汽研"
            / "templates"
            / "04_content.svg"
        )
        root = LAYOUT_GEOMETRY.ET.parse(template).getroot()
        for element in root.iter():
            if element.text == "{{CHAPTER_NUM}}":
                element.text = "02"
            elif element.text == "{{PAGE_TITLE}}":
                element.text = "原生结构化标题"
        contract = {
            "mode": "native-title-placeholder",
            "require_semantic_title": True,
            "semantic_locator": "native-title-or-pptx-title-id",
            "title_area": [130.0, 32.0, 920.0, 48.0],
            "max_lines": 1,
            "forbid_other_title_zone_text": True,
        }

        self.assertEqual(
            [],
            LAYOUT_GEOMETRY.title_safe_area_failures(root, contract),
        )

    def test_flat_content_title_contract_enforces_one_real_title_bar(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "title_area": [64.0, 40.0, 1152.0, 104.0],
            "title_anchor": [64.0, 76.0],
            "font_family": 'Arial, "Kaiti SC", STKaiti, KaiTi',
            "font_size": 36.0,
            "font_weight": "700",
            "color": "#17212B",
            "max_lines": 1,
            "forbid_other_title_zone_text": True,
            "rule_shape": "rect",
            "rule_id_prefix": "pptx-title-rule-",
            "rule_geometry": [64.0, 112.0, 1152.0, 2.0],
            "rule_color": "#2E6F95",
        }
        good = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36" '
            'font-weight="700" fill="#17212B" '
            'font-family="Arial, &quot;Kaiti SC&quot;, STKaiti, KaiTi">'
            '统一标题栏</text>'
            '<rect id="pptx-title-rule-P02" x="64" y="112" width="1152" height="2" '
            'fill="#2E6F95"/>'
            '<text id="body" x="64" y="190" font-size="16">正文</text>'
            '</svg>'
        )
        self.assertEqual(
            [],
            LAYOUT_GEOMETRY.title_safe_area_failures(good, contract),
        )

        with_subtitle = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36" '
            'font-weight="700" fill="#17212B" '
            'font-family="Arial, &quot;Kaiti SC&quot;, STKaiti, KaiTi">'
            '统一标题栏</text><text id="subtitle" x="64" y="120" font-size="16">副标题</text>'
            '</svg>'
        )
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(with_subtitle, contract)
        self.assertIn("non-title-text-in-title-zone", {item["id"] for item in failures})

        wrapped = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36" '
            'font-weight="700" fill="#17212B" '
            'font-family="Arial, &quot;Kaiti SC&quot;, STKaiti, KaiTi">'
            '<tspan x="64" y="76">第一行标题</tspan>'
            '<tspan x="64" dy="43.2">第二行标题</tspan>'
            "</text></svg>"
        )
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(wrapped, contract)
        self.assertIn("title-too-many-lines", {item["id"] for item in failures})

        missing_rule = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36" '
            'font-weight="700" fill="#17212B" '
            'font-family="Arial, &quot;Kaiti SC&quot;, STKaiti, KaiTi">'
            '缺少装饰线</text></svg>'
        )
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(missing_rule, contract)
        self.assertIn("missing-title-rule", {item["id"] for item in failures})

        mismatched_rule = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36" '
            'font-weight="700" fill="#17212B" '
            'font-family="Arial, &quot;Kaiti SC&quot;, STKaiti, KaiTi">'
            '错误装饰线</text>'
            '<rect id="pptx-title-rule-P02" x="80" y="136" width="400" height="4" '
            'fill="#FF0000"/></svg>'
        )
        failure_ids = {
            item["id"]
            for item in LAYOUT_GEOMETRY.title_safe_area_failures(mismatched_rule, contract)
        }
        self.assertIn("title-rule-geometry-mismatch", failure_ids)
        self.assertIn("title-rule-color-mismatch", failure_ids)

    def test_flat_title_rule_bounds_exclusive_zone_without_weakening_subtitle_guard(self) -> None:
        contract = {
            "mode": "flat-main-title-only",
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "title_area": [64.0, 40.0, 1152.0, 104.0],
            "forbid_other_title_zone_text": True,
            "rule_shape": "rect",
            "rule_id_prefix": "pptx-title-rule-",
            "rule_geometry": [64.0, 112.0, 1152.0, 2.0],
        }
        body_below_rule = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36">主标题</text>'
            '<rect id="pptx-title-rule-P02" x="64" y="112" width="1152" height="2"/>'
            '<text id="claim" x="64" y="151" font-size="13">正文结论</text>'
            '</svg>'
        )

        self.assertNotIn(
            "non-title-text-in-title-zone",
            {
                item["id"]
                for item in LAYOUT_GEOMETRY.title_safe_area_failures(
                    body_below_rule,
                    contract,
                )
            },
        )

        true_subtitle = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76" font-size="36">主标题</text>'
            '<rect id="pptx-title-rule-P02" x="64" y="112" width="1152" height="2"/>'
            '<text id="subtitle" x="64" y="120" font-size="16">真实副标题</text>'
            '</svg>'
        )
        subtitle_failures = [
            item
            for item in LAYOUT_GEOMETRY.title_safe_area_failures(
                true_subtitle,
                contract,
            )
            if item["id"] == "non-title-text-in-title-zone"
        ]

        self.assertEqual(1, len(subtitle_failures))
        failure = subtitle_failures[0]
        self.assertEqual("subtitle", failure["element"])
        self.assertEqual("真实副标题", failure["text"])
        self.assertEqual([64.0, 104.0, 80.0, 19.2], failure["text_box"])
        self.assertEqual([64.0, 40.0, 1152.0, 74.0], failure["exclusive_zone"])
        self.assertEqual("move-text-below-title-rule", failure["repair"]["operation"])

        native_without_rule = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text data-pptx-placeholder="title" x="64" y="76" font-size="36">主标题</text>'
            '<text id="claim" x="64" y="151" font-size="13">正文结论</text>'
            '</svg>'
        )
        native_contract = {
            "mode": "native-title-placeholder",
            "require_semantic_title": True,
            "semantic_locator": "native-title-or-pptx-title-id",
            "title_area": [64.0, 40.0, 1152.0, 104.0],
            "forbid_other_title_zone_text": True,
        }
        native_failure = next(
            item
            for item in LAYOUT_GEOMETRY.title_safe_area_failures(
                native_without_rule,
                native_contract,
            )
            if item["id"] == "non-title-text-in-title-zone"
        )
        self.assertEqual([64.0, 40.0, 1152.0, 104.0], native_failure["exclusive_zone"])
        self.assertEqual(
            "move-text-outside-title-zone",
            native_failure["repair"]["operation"],
        )

    def test_hidden_flat_title_rule_cannot_shrink_the_exclusive_zone(self) -> None:
        contract = {
            "mode": "flat-main-title-only",
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "title_area": [64.0, 40.0, 1152.0, 104.0],
            "forbid_other_title_zone_text": True,
            "rule_shape": "rect",
            "rule_id_prefix": "pptx-title-rule-",
            "rule_geometry": [64.0, 112.0, 1152.0, 2.0],
        }
        hidden_rules = {
            "opacity": '<rect id="pptx-title-rule-P02" opacity="0" '
            'x="64" y="112" width="1152" height="2"/>',
            "display": '<rect id="pptx-title-rule-P02" display="none" '
            'x="64" y="112" width="1152" height="2"/>',
            "parent-visibility": '<g style="visibility: hidden">'
            '<rect id="pptx-title-rule-P02" x="64" y="112" '
            'width="1152" height="2"/></g>',
        }

        for label, rule in hidden_rules.items():
            with self.subTest(label=label):
                root = LAYOUT_GEOMETRY.ET.fromstring(
                    '<svg xmlns="http://www.w3.org/2000/svg">'
                    '<text id="pptx-title-P02" x="64" y="76" '
                    'font-size="36">主标题</text>'
                    f"{rule}"
                    '<text id="body" x="64" y="151" font-size="13">正文结论</text>'
                    '</svg>'
                )
                failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)
                failure_ids = {item["id"] for item in failures}
                self.assertIn("title-rule-not-visible", failure_ids)
                body_failure = next(
                    item
                    for item in failures
                    if item["id"] == "non-title-text-in-title-zone"
                )
                self.assertEqual("body", body_failure["element"])
                self.assertEqual(
                    [64.0, 40.0, 1152.0, 104.0],
                    body_failure["exclusive_zone"],
                )

    def test_known_subtitle_metadata_cannot_escape_below_flat_title_rule(self) -> None:
        contract = {
            "mode": "flat-main-title-only",
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "title_area": [64.0, 40.0, 1152.0, 104.0],
            "forbid_other_title_zone_text": True,
            "forbidden_elements": ["subtitle", "eyebrow", "title-zone-page-number"],
            "rule_shape": "rect",
            "rule_id_prefix": "pptx-title-rule-",
            "rule_geometry": [64.0, 112.0, 1152.0, 2.0],
        }
        subtitle_carriers = {
            "placeholder": (
                '<g data-pptx-placeholder="subtitle">'
                '<text id="subtitle-placeholder" x="64" y="130" font-size="16">'
                '副标题占位符</text></g>'
            ),
            "role": (
                '<text id="subtitle-role" data-pptx-role="subtitle" '
                'x="64" y="130" font-size="16">副标题角色</text>'
            ),
        }

        for label, carrier in subtitle_carriers.items():
            with self.subTest(label=label):
                root = LAYOUT_GEOMETRY.ET.fromstring(
                    '<svg xmlns="http://www.w3.org/2000/svg">'
                    '<text id="pptx-title-P02" x="64" y="76" '
                    'font-size="36">主标题</text>'
                    '<rect id="pptx-title-rule-P02" x="64" y="112" '
                    'width="1152" height="2"/>'
                    f"{carrier}"
                    '</svg>'
                )
                failure = next(
                    item
                    for item in LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)
                    if item["id"] == "non-title-text-in-title-zone"
                )
                self.assertEqual(
                    [64.0, 40.0, 1152.0, 104.0],
                    failure["exclusive_zone"],
                )
                self.assertEqual(
                    "move-text-outside-title-zone",
                    failure["repair"]["operation"],
                )

    def test_p01_semantic_title_requires_the_exporter_title_id(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "max_lines": 2,
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="cover-heading" data-pptx-role="title" x="100" y="100" '
            'font-size="42">封面标题</text></svg>'
        )
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)
        self.assertEqual(["invalid-semantic-title-id"], [item["id"] for item in failures])

    def test_semantic_title_must_have_visible_text(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P02" x="64" y="76"></text></svg>'
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

        self.assertIn("empty-semantic-title", {item["id"] for item in failures})

    def test_title_text_and_anchor_use_the_planning_contract_and_canvas_transform(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "expected_text": "规划锁定标题",
            "title_anchor": [64.0, 76.0],
            "max_lines": 1,
        }
        transformed = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g transform="translate(10 20)">'
            '<text id="pptx-title-P02" x="54" y="56" font-size="36">'
            '规划锁定标题</text></g></svg>'
        )
        self.assertEqual(
            [],
            LAYOUT_GEOMETRY.title_safe_area_failures(transformed, contract),
        )

        changed = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g transform="translate(10 20)">'
            '<text id="pptx-title-P02" x="54" y="56" font-size="36">'
            '被页面修复改写的标题</text></g></svg>'
        )
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(changed, contract)
        self.assertIn("title-text-mismatch", {item["id"] for item in failures})
        self.assertNotIn("title-anchor-mismatch", {item["id"] for item in failures})

    def test_title_text_preserves_a_space_at_a_tspan_boundary(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "expected_text": "AI 基础设施",
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P01" x="64" y="76" font-size="36">'
            '<tspan>AI </tspan><tspan>基础设施</tspan>'
            '</text></svg>'
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

        self.assertNotIn("title-text-mismatch", {item["id"] for item in failures})

    def test_title_text_still_rejects_a_real_tspan_content_mismatch(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "expected_text": "AI 基础设施",
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="pptx-title-P01" x="64" y="76" font-size="36">'
            '<tspan>AI </tspan><tspan>算力设施</tspan>'
            '</text></svg>'
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

        mismatch = next(item for item in failures if item["id"] == "title-text-mismatch")
        self.assertEqual("AI 算力设施", mismatch["actual"])
        self.assertEqual("AI 基础设施", mismatch["expected"])

    def test_semantic_title_font_size_inherits_from_parent_group(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "font_size": 36.0,
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g font-size="36"><text id="pptx-title-P02" x="64" y="76">'
            "继承字号标题</text></g></svg>"
        )

        self.assertEqual(
            [],
            LAYOUT_GEOMETRY.title_safe_area_failures(root, contract),
        )

    def test_semantic_title_font_size_inherits_from_parent_inline_style(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "font_size": 36.0,
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g style="font-size: 36px; text-anchor: middle">'
            '<text id="pptx-title-P02" x="640" y="76">'
            "继承内联样式标题</text></g></svg>"
        )

        self.assertEqual(
            [],
            LAYOUT_GEOMETRY.title_safe_area_failures(root, contract),
        )

    def test_semantic_title_hidden_by_parent_display_is_empty(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g display="none"><text id="pptx-title-P02" x="64" y="76">'
            "不可见标题</text></g></svg>"
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

        self.assertIn("empty-semantic-title", {item["id"] for item in failures})

    def test_semantic_title_hidden_by_parent_inline_visibility_is_empty(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
        }
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<g style="visibility: hidden; opacity: 0">'
            '<text id="pptx-title-P02" x="64" y="76">'
            "透明标题</text></g></svg>"
        )

        failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

        self.assertIn("empty-semantic-title", {item["id"] for item in failures})

    def test_semantic_title_hidden_by_important_inline_style_is_empty(self) -> None:
        contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
        }
        for style in ("display: none !important", "visibility: hidden!important"):
            with self.subTest(style=style):
                root = LAYOUT_GEOMETRY.ET.fromstring(
                    '<svg xmlns="http://www.w3.org/2000/svg">'
                    f'<g style="{style}">'
                    '<text id="pptx-title-P02" x="64" y="76">'
                    "不可见标题</text></g></svg>"
                )

                failures = LAYOUT_GEOMETRY.title_safe_area_failures(root, contract)

                self.assertIn(
                    "empty-semantic-title",
                    {item["id"] for item in failures},
                )

    def test_hidden_tspan_is_not_visible_text_or_a_title_shell_mutation(self) -> None:
        starter = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg" data-pptx-page-role="content">'
            '<text id="pptx-title-P02">批准标题</text>'
            '<rect id="pptx-title-rule-P02"/></svg>'
        )
        candidate = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg" data-pptx-page-role="content">'
            '<text id="pptx-title-P02">批准标题'
            '<tspan fill-opacity="0">隐藏补字</tspan></text>'
            '<rect id="pptx-title-rule-P02"/></svg>'
        )
        contract = {
            "content_header": {
                "mode": "flat-main-title-only",
                "title_id_prefix": "pptx-title-",
                "rule_id_prefix": "pptx-title-rule-",
            }
        }

        self.assertEqual("批准标题", LAYOUT_GEOMETRY.visible_text(candidate[0]))
        self.assertEqual("批准标题", FINANCIAL_TEXT._text(candidate[0]))
        visible_contract = {
            "require_semantic_title": True,
            "semantic_locator": "pptx-title-id-prefix",
            "title_id_prefix": "pptx-title-",
            "expected_text": "批准标题",
        }
        failures = LAYOUT_GEOMETRY.title_safe_area_failures(
            candidate,
            visible_contract,
        )
        self.assertNotIn(
            "title-text-mismatch",
            {item["id"] for item in failures},
        )
        expected = AUTHORING._compiler_shell_projection(starter, "P02", contract)
        actual = AUTHORING._compiler_shell_projection(candidate, "P02", contract)
        self.assertTrue(
            AUTHORING._compiler_title_shell_matches(
                expected["title_shell"],
                actual["title_shell"],
            )
        )

    def test_actual_text_overlap_remains_a_hard_geometry_failure(self) -> None:
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="left" x="100" y="120" font-size="20">重叠文字</text>'
            '<text id="right" x="110" y="120" font-size="20">另一文字</text>'
            '</svg>'
        )

        failures, _warnings = LAYOUT_GEOMETRY.text_overlaps(root)

        self.assertIn("same-line-text-overlap", {item["id"] for item in failures})
        failure = next(
            item for item in failures if item["id"] == "same-line-text-overlap"
        )
        self.assertEqual("left", failure["left"]["locator"]["element_id"])
        self.assertEqual("right", failure["right"]["locator"]["element_id"])
        self.assertEqual("move-one-element", failure["repair"]["operation"])
        self.assertEqual("x", failure["repair"]["axis"])
        self.assertGreater(failure["repair"]["minimum_delta"], 0)

    def test_numeric_ones_do_not_hide_value_unit_overlap(self) -> None:
        # Arial's numeric 1 has a full digit advance, unlike a narrow i or l.
        # This placement reproduces the overlap in a real 28px KPI plus unit.
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="value" x="719" y="632" font-family="Arial" '
            'font-size="28" font-weight="700">116.55</text>'
            '<text id="unit" x="800" y="632" font-size="15">亿元</text>'
            '</svg>'
        )
        failures, _warnings = LAYOUT_GEOMETRY.text_overlaps(root)
        self.assertIn("same-line-text-overlap", {item["id"] for item in failures})

        root[1].set("x", "820")
        failures, _warnings = LAYOUT_GEOMETRY.text_overlaps(root)
        self.assertFalse(failures)

    def test_overlapping_runs_in_one_text_are_reflowed_as_one_object(self) -> None:
        root = LAYOUT_GEOMETRY.ET.fromstring(
            '<svg xmlns="http://www.w3.org/2000/svg">'
            '<text id="local-copy" x="100" y="120" font-size="20">'
            '<tspan x="100" y="120">第一段文字</tspan>'
            '<tspan x="110" y="120">第二段文字</tspan>'
            "</text></svg>"
        )

        failures, _warnings = LAYOUT_GEOMETRY.text_overlaps(root)

        failure = next(
            item for item in failures if item["id"] == "same-line-text-overlap"
        )
        self.assertEqual("reflow-text-object", failure["repair"]["operation"])
        self.assertEqual("shared-text-object", failure["repair"]["scope"])
        self.assertEqual(
            {"element_id": "local-copy", "fallback": "#local-copy"},
            failure["repair"]["preferred_target"],
        )

    def test_prepare_visible_acceptance_builds_pending_page_bound_skeleton(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            render_dir = project / "analysis/renders"
            svg_dir.mkdir(parents=True)
            render_dir.mkdir(parents=True)
            manifest_pages = {}
            for page in ("P01", "P02"):
                svg = svg_dir / f"{page}.svg"
                render = render_dir / f"{page}.png"
                svg.write_text(f"<svg>{page}</svg>\n", encoding="utf-8")
                render.write_bytes(page.encode("ascii"))
                manifest_pages[f"{page}.svg"] = {
                    "source_sha256": VISUAL_DIVERSITY.sha256(svg),
                    "render_sha256": VISUAL_DIVERSITY.sha256(render),
                }
            (render_dir / "contact-sheet.png").write_bytes(b"contact")
            (render_dir / "manifest.json").write_text(
                json.dumps({
                    "schema": "catalyst.render-review-surface.v1",
                    "pages": manifest_pages,
                }),
                encoding="utf-8",
            )
            output = project / "analysis/visible_acceptance_report.json"
            payload = VISUAL_DIVERSITY.prepare_visible_acceptance(project, output)
            self.assertEqual("pending", payload["status"])
            self.assertEqual(["P01", "P02"], [page["page"] for page in payload["pages"]])
            self.assertTrue(all(page["craft_status"] == "pending" for page in payload["pages"]))
            self.assertEqual(
                VISUAL_DIVERSITY.sha256(render_dir / "P02.png"),
                payload["pages"][1]["render_sha256"],
            )

    def test_export_visible_acceptance_samples_actual_pptx_first_middle_last(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            export_dir = project / "exports"
            render_dir = project / "analysis/export-renders"
            svg_dir.mkdir(parents=True)
            export_dir.mkdir()
            render_dir.mkdir(parents=True)
            for index in range(1, 11):
                (svg_dir / f"P{index:02d}.svg").write_text(
                    f"<svg>{index}</svg>\n",
                    encoding="utf-8",
                )
            deck = export_dir / "deck.pptx"
            deck.write_bytes(b"pptx")
            (export_dir / "current_export_receipt.json").write_text(
                json.dumps({
                    "schema": "catalyst.pptx-export-receipt.v1",
                    "status": "passed",
                    "output": {
                        "path": "exports/deck.pptx",
                        "sha256": VISUAL_DIVERSITY.sha256(deck),
                    },
                }),
                encoding="utf-8",
            )
            manifest_pages = {}
            for page in ("P01", "P05", "P10"):
                render = render_dir / f"{page}.png"
                render.write_bytes(valid_png_bytes(1280, 720))
                manifest_pages[f"{page}.svg"] = {
                    "pptx_sha256": VISUAL_DIVERSITY.sha256(deck),
                    "page_number": int(page[1:]),
                    "render": f"analysis/export-renders/{page}.png",
                    "render_sha256": VISUAL_DIVERSITY.sha256(render),
                    "render_size": {"width": 1280, "height": 720},
                }
            (render_dir / "contact-sheet.png").write_bytes(b"contact")
            (render_dir / "manifest.json").write_text(
                json.dumps({
                    "schema": "catalyst.export-render-review-surface.v1",
                    "pptx": "exports/deck.pptx",
                    "pptx_sha256": VISUAL_DIVERSITY.sha256(deck),
                    "sample_policy": "first-lower-middle-last",
                    "slide_size": {
                        "width_emu": 12192000,
                        "height_emu": 6858000,
                    },
                    "render_size": {"width": 1280, "height": 720},
                    "pages": manifest_pages,
                }),
                encoding="utf-8",
            )
            review_path = project / "analysis/export_visible_acceptance_report.json"
            pending = VISUAL_DIVERSITY.prepare_export_visible_acceptance(
                project,
                review_path,
            )
            self.assertEqual(
                ["P01", "P05", "P10"],
                [item["page"] for item in pending["pages"]],
            )
            pending.update({
                "status": "passed",
                "reviewer": "main-agent",
                "completed_at": "2026-08-07T18:30:00+08:00",
                "unresolved_hard_issues": [],
                "soft_warnings": [],
            })
            for page in pending["pages"]:
                page["visual_fidelity_status"] = "passed"
                page["geometry_status"] = "passed"
                page["text_status"] = "passed"
            review_path.write_text(
                json.dumps(pending, ensure_ascii=False),
                encoding="utf-8",
            )
            validated = VISUAL_DIVERSITY.validate_export_visible_acceptance(
                project,
                review_path,
            )
            self.assertEqual("passed", validated["status"], validated["failures"])


    def test_svg_quality_check_catches_style_marker_error_before_export(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            report = Path(raw) / "P02.candidate-quality.json"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<line x1="10" y1="10" x2="100" y2="100" '
                'style="stroke:#000;marker-end:url(#missing)"/></svg>',
                encoding="utf-8",
            )
            _, failures = AUTHORING.run_svg_quality_check(svg, report)
            self.assertTrue(
                any("marker-end" in item["message"] for item in failures),
                failures,
            )

    def test_svg_quality_technical_failure_cannot_reuse_old_hard_report(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            svg = root / "P02.svg"
            report = root / "P02.candidate-quality.json"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<line x1="10" y1="10" x2="100" y2="100" '
                'style="stroke:#000;marker-end:url(#missing)"/></svg>',
                encoding="utf-8",
            )
            _, old_failures = AUTHORING.run_svg_quality_check(svg, report)
            self.assertTrue(old_failures)
            self.assertTrue(report.is_file())

            failed = SimpleNamespace(
                returncode=1,
                stdout="",
                stderr="required validator unavailable",
            )
            with (
                mock.patch.object(AUTHORING.PROCESS, "run", return_value=failed),
                self.assertRaisesRegex(
                    RuntimeError,
                    "did not produce a valid JSON object",
                ),
            ):
                AUTHORING.run_svg_quality_check(svg, report)

            self.assertFalse(report.exists())
            self.assertEqual([], list(root.glob("*repair*")))

    def test_candidate_source_must_stay_in_page_agent_directory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
            self.write_valid_candidate(candidate)
            record = AUTHORING.candidate_source_evidence(project, "P02", candidate)
            self.assertEqual(
                "analysis/page-candidates/P02/agent-a/P02.svg",
                record["path"],
            )
            illegal = project / "svg_output/P02.svg"
            illegal.parent.mkdir()
            illegal.write_text("<svg>illegal</svg>\n", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                AUTHORING.candidate_source_evidence(project, "P02", illegal)


    def test_geometry_reports_missing_author_content_box_as_advisory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            self.write_valid_candidate(svg)
            without_box = svg.read_text(encoding="utf-8").replace(
                ' data-layout-content-box="70,80,1140,600"',
                "",
            )
            svg.write_text(without_box, encoding="utf-8")

            report = LAYOUT_GEOMETRY.validate_target(svg)

            self.assertEqual("passed", report["status"])
            self.assertIn(
                "missing-content-box",
                {
                    item.get("id")
                    for item in report["warnings"]
                    if isinstance(item, dict)
                },
            )


    def test_freeze_inputs_bind_authoritative_not_provisional_shell(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            root = project / "analysis/layout-geometry"
            root.mkdir(parents=True)
            contract = {
                "content_header": {
                    "mode": "flat-main-title-only",
                    "require_semantic_title": True,
                }
            }
            for suffix, marker in (
                ("candidate", "provisional"),
                ("authoritative", "authoritative"),
            ):
                starter = root / f"P02.{suffix}-starter.svg"
                starter.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" '
                    f'viewBox="0 0 1280 720" data-shell-marker="{marker}"/>\n',
                    encoding="utf-8",
                )
                scaffold_suffix = (
                    "candidate-scaffold" if suffix == "candidate" else "scaffold"
                )
                AUTHORING.write_json(
                    root / f"P02.{scaffold_suffix}.json",
                    {
                        "contract": contract,
                        "starter_svg": {
                            "path": starter.relative_to(project).as_posix(),
                            "sha256": AUTHORING.sha256(starter),
                        },
                    },
                )
            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
            candidate.parent.mkdir(parents=True)
            candidate.write_text('<svg viewBox="0 0 1280 720"/>\n', encoding="utf-8")
            record = {
                "path": candidate.relative_to(project).as_posix(),
                "sha256": AUTHORING.sha256(candidate),
                "candidate_id": "agent-a",
            }

            provisional = AUTHORING.candidate_check_inputs(
                project,
                record,
                page="P02",
                candidate_title_contract=True,
            )
            authoritative = AUTHORING.candidate_check_inputs(
                project,
                record,
                page="P02",
                candidate_title_contract=False,
            )

            changed = {
                key for key in provisional if provisional[key] != authoritative[key]
            }
            self.assertEqual({"compiler_shell_authority"}, changed)
            self.assertIn(
                "candidate-scaffold",
                provisional["compiler_shell_authority"]["scaffold"],
            )
            self.assertTrue(
                authoritative["compiler_shell_authority"]["scaffold"].endswith(
                    "P02.scaffold.json"
                )
            )
            self.assertNotEqual(
                provisional["compiler_shell_authority"]["starter_sha256"],
                authoritative["compiler_shell_authority"]["starter_sha256"],
            )
            self.assertEqual(
                provisional["compiler_shell_authority"]["semantic_sha256"],
                authoritative["compiler_shell_authority"]["semantic_sha256"],
            )

    def test_nested_candidate_uses_project_root_and_binds_project_validation_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate = project / "analysis/page-candidates/P04/agent-a/P04.svg"
            self.write_valid_candidate(candidate)
            candidate.write_text(
                candidate.read_text(encoding="utf-8").replace(
                    'data-pptx-page-role="content"',
                    'data-pptx-page-role="content" '
                    'data-pptx-master="master-1" data-pptx-layout="layout-1"',
                ),
                encoding="utf-8",
            )
            (project / "presentation_spec.json").write_text(
                '{"workflow_route":"full-create"}\n', encoding="utf-8"
            )
            (project / "design_spec.md").write_text(
                "# Design spec\n", encoding="utf-8"
            )
            lock = project / "spec_lock.md"
            lock.write_text(
                "## pptx_structure\n"
                "- mode: structured\n"
                "- template_reuse_scope: layout\n"
                "- template_adherence: adaptive\n",
                encoding="utf-8",
            )

            resolved = QUALITY_CHECKER.SVGQualityChecker._resolve_project_path(candidate)
            self.assertEqual(project, resolved)
            self.assertEqual(
                4,
                QUALITY_CHECKER.SVGQualityChecker._target_slide_number(
                    candidate,
                    [candidate],
                ),
            )
            structure_lock = SimpleNamespace(
                layouts=(
                    SimpleNamespace(
                        slide_num=1,
                        layout_key="layout-cover",
                        master_key="master-cover",
                        layout_name=None,
                    ),
                    SimpleNamespace(
                        slide_num=4,
                        layout_key="layout-1",
                        master_key="master-1",
                        layout_name=None,
                    ),
                ),
                layout_definitions=(),
                masters=(),
            )
            self.assertEqual(
                [],
                QUALITY_CHECKER.SVGQualityChecker._root_structure_lock_errors(
                    [candidate],
                    structure_lock,
                    candidate,
                ),
            )
            passed = {"status": "passed", "failures": []}
            with (
                mock.patch.object(
                    AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ) as quality,
                mock.patch.object(
                    AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value=passed,
                ),
                mock.patch.object(
                    AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value=passed,
                ),
            ):
                _record, first = AUTHORING.check_candidate_source(
                    project, "P04", candidate
                )
                first_lock_hash = first["inputs"]["spec_lock_sha256"]
                lock.write_text(
                    lock.read_text(encoding="utf-8") + "- changed: true\n",
                    encoding="utf-8",
                )
                _record, refreshed = AUTHORING.check_candidate_source(
                    project, "P04", candidate
                )
                formal_page = project / "svg_output/P01.svg"
                formal_page.parent.mkdir(parents=True)
                formal_page.write_text("<svg/>", encoding="utf-8")
                _record, unchanged = AUTHORING.check_candidate_source(
                    project, "P04", candidate
                )

            self.assertEqual("passed", first["status"])
            self.assertEqual("passed", refreshed["status"])
            self.assertEqual(refreshed, unchanged)
            candidate_text = candidate.read_text(encoding="utf-8")
            self.assertIn('data-pptx-master="master-1"', candidate_text)
            self.assertIn('data-pptx-layout="layout-1"', candidate_text)
            self.assertEqual(2, quality.call_count)
            self.assertNotEqual(
                first_lock_hash,
                refreshed["inputs"]["spec_lock_sha256"],
            )

    def test_candidate_roster_requires_quality_geometry_and_financial_checks(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
            self.write_valid_candidate(candidate)
            quality_report = candidate.with_name("P02.candidate-quality.json")
            quality_report.write_text(
                json.dumps({"stage": "final", "summary": {"errors": 0}}),
                encoding="utf-8",
            )
            with (
                mock.patch.object(
                    AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ) as quality,
                mock.patch.object(
                    AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value={"status": "passed", "failures": []},
                ) as geometry,
                mock.patch.object(
                    AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value={"status": "passed", "checked": [], "failures": []},
                ) as financial,
            ):
                roster = AUTHORING.candidate_source_roster(project, "P02")
            self.assertEqual(1, len(roster))
            quality.assert_called_once()
            geometry.assert_called_once_with(
                candidate.resolve(),
                title_contract=None,
            )
            financial.assert_called_once()
            report = json.loads(
                candidate.with_name("P02.candidate-check.json").read_text(encoding="utf-8")
            )
            self.assertEqual("passed", report["status"])
            self.assertEqual("passed", report["quality"]["status"])
            self.assertEqual("passed", report["geometry"]["status"])
            self.assertEqual("passed", report["financial_text"]["status"])

    def test_candidate_geometry_uses_its_planning_title_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
            self.write_valid_candidate(candidate)
            title_contract = {
                "mode": "flat-main-title-only",
                "require_semantic_title": True,
                "title_area": [64.0, 40.0, 1152.0, 104.0],
            }
            scaffold = project / "analysis/layout-geometry/P02.candidate-scaffold.json"
            scaffold.parent.mkdir(parents=True)
            scaffold.write_text(
                json.dumps({"contract": {"content_header": title_contract}}),
                encoding="utf-8",
            )
            with (
                mock.patch.object(
                    AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ),
                mock.patch.object(
                    AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value={"status": "passed", "failures": []},
                ) as geometry,
                mock.patch.object(
                    AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value={"status": "passed", "checked": [], "failures": []},
                ),
            ):
                AUTHORING.candidate_source_roster(project, "P02")

            geometry.assert_called_once_with(
                candidate.resolve(),
                title_contract=title_contract,
            )


    def test_structural_page_skips_ordinary_content_title_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            scaffold_root = project / "analysis/layout-geometry"
            scaffold_root.mkdir(parents=True)
            structural_contract = {
                "mode": "not-applicable",
                "require_semantic_title": False,
                "reason": "structural page role: closing",
            }
            for candidate, suffix in (
                (True, "candidate-scaffold"),
                (False, "scaffold"),
            ):
                with self.subTest(candidate=candidate):
                    (scaffold_root / f"P12.{suffix}.json").write_text(
                        json.dumps(
                            {"contract": {"content_header": structural_contract}}
                        ),
                        encoding="utf-8",
                    )
                    self.assertIsNone(
                        AUTHORING.page_title_contract(
                            project,
                            "P12",
                            candidate=candidate,
                        )
                    )


    def test_revalidated_candidate_refreshes_same_active_lease_in_place(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            lease_path = project / "analysis/page-authoring/P02.lease.json"
            lease_path.parent.mkdir(parents=True)
            original = {
                "candidate_id": "agent-a",
                "path": "analysis/page-candidates/P02/agent-a/P02.svg",
                "sha256": "old-sha256",
            }
            repaired = {**original, "sha256": "new-sha256"}
            lease = {
                "schema": AUTHORING.LEASE_SCHEMA,
                "page": "P02",
                "status": "active",
                "candidate_sources_at_begin": [original],
            }
            lease_path.write_text(json.dumps(lease), encoding="utf-8")

            with mock.patch.object(
                AUTHORING,
                "candidate_source_roster",
                return_value=[repaired],
            ):
                refreshed = AUTHORING.bind_revalidated_candidate_to_lease(
                    project,
                    "P02",
                    lease_path,
                    lease,
                    repaired,
                )

            self.assertEqual([repaired], refreshed["candidate_sources_at_begin"])
            self.assertEqual(
                {
                    "candidate_id": "agent-a",
                    "path": "analysis/page-candidates/P02/agent-a/P02.svg",
                    "previous_sha256": "old-sha256",
                    "sha256": "new-sha256",
                },
                {
                    key: refreshed["candidate_source_revalidations"][0][key]
                    for key in (
                        "candidate_id",
                        "path",
                        "previous_sha256",
                        "sha256",
                    )
                },
            )
            self.assertEqual(
                refreshed,
                json.loads(lease_path.read_text(encoding="utf-8")),
            )

    def test_revalidated_candidate_cannot_change_lease_identity_or_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            lease_path = project / "analysis/page-authoring/P02.lease.json"
            lease_path.parent.mkdir(parents=True)
            original = {
                "candidate_id": "agent-a",
                "path": "analysis/page-candidates/P02/agent-a/P02.svg",
                "sha256": "old-sha256",
            }
            lease = {
                "schema": AUTHORING.LEASE_SCHEMA,
                "page": "P02",
                "status": "active",
                "candidate_sources_at_begin": [original],
            }
            lease_path.write_text(json.dumps(lease), encoding="utf-8")

            invalid_candidates = (
                {**original, "candidate_id": "agent-b", "sha256": "new-sha256"},
                {
                    **original,
                    "path": "analysis/page-candidates/P02/agent-a/P02-recovery.svg",
                    "sha256": "new-sha256",
                },
            )
            for candidate in invalid_candidates:
                with self.subTest(candidate=candidate), self.assertRaisesRegex(
                    RuntimeError,
                    "candidate was not present when the authoring lease began",
                ):
                    AUTHORING.bind_revalidated_candidate_to_lease(
                        project,
                        "P02",
                        lease_path,
                        lease,
                        candidate,
                    )

            self.assertEqual(lease, json.loads(lease_path.read_text(encoding="utf-8")))

    def test_create_begin_requires_domain_candidate_only_when_route_requires_it(self) -> None:
        def prepare_project(raw: str, route: str) -> Path:
            project = Path(raw).resolve()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    self.create_spec(
                        route=route,
                        slides=2 if route == "direct-create" else 5,
                    )
                ),
                encoding="utf-8",
            )
            context = project / "analysis/page-context/P02.usage.json"
            scaffold = project / "analysis/layout-geometry/P02.scaffold.json"
            context.parent.mkdir(parents=True)
            scaffold.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            scaffold.write_text("{}\n", encoding="utf-8")
            authoring_dir = project / "analysis/page-authoring"
            authoring_dir.mkdir(parents=True, exist_ok=True)
            (authoring_dir / "P01.receipt.json").write_text("{}\n", encoding="utf-8")
            return project

        def begin_p02(project: Path) -> dict[str, object]:
            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"

            def candidate_roster(_project: Path, page: str) -> list[dict[str, str]]:
                self.assertEqual("P02", page)
                return (
                    [AUTHORING.candidate_source_evidence(_project, page, candidate)]
                    if candidate.is_file()
                    else []
                )

            with (
                mock.patch.object(AUTHORING, "authored_pages", return_value=["P01.svg"]),
                mock.patch.object(
                    AUTHORING,
                    "candidate_source_roster",
                    side_effect=candidate_roster,
                ),
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
                mock.patch.object(AUTHORING.EXECUTION_JOURNAL, "append_events"),
            ):
                return AUTHORING.begin(project, "P02")

        for route in ("direct-create", "full-create"):
            with self.subTest(route=route), tempfile.TemporaryDirectory() as raw:
                project = prepare_project(raw, route)
                if route == "direct-create":
                    self.assertEqual("opened", begin_p02(project)["status"])
                else:
                    with self.assertRaisesRegex(RuntimeError, "require one completed page candidate"):
                        begin_p02(project)
                    candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
                    self.write_valid_candidate(candidate)
                    self.assertEqual("opened", begin_p02(project)["status"])
                lease = json.loads(
                    (project / "analysis/page-authoring/P02.lease.json").read_text(
                        encoding="utf-8"
                    )
                )
                if route == "direct-create":
                    self.assertEqual([], lease["candidate_sources_at_begin"])
                else:
                    self.assertEqual(
                        "analysis/page-candidates/P02/agent-a/P02.svg",
                        lease["candidate_sources_at_begin"][0]["path"],
                    )

    def test_begin_accepts_hash_bound_previous_page_pending_completion(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis/page-context").mkdir(parents=True)
            (project / "analysis/layout-geometry").mkdir(parents=True)
            (project / "analysis/page-authoring").mkdir(parents=True)
            (project / "analysis/renders").mkdir(parents=True)
            (project / "svg_output").mkdir(parents=True)
            (project / "analysis/page-context/P02.usage.json").write_text("{}\n")
            (project / "analysis/layout-geometry/P02.scaffold.json").write_text("{}\n")
            (project / "svg_output/P01.svg").write_text("<svg/>\n")
            freeze = project / "analysis/page-authoring/P01.freeze.r001.json"
            freeze.write_text("{}\n")
            previous_lease = {
                "schema": AUTHORING.LEASE_SCHEMA,
                "page": "P01",
                "status": "frozen",
                "current_freeze": str(freeze.relative_to(project)),
            }
            (project / "analysis/page-authoring/P01.lease.json").write_text(
                json.dumps(previous_lease) + "\n"
            )
            render = project / "analysis/renders/P01.png"
            render.write_bytes(b"png")

            with (
                mock.patch.object(AUTHORING, "requires_page_candidate", return_value=False),
                mock.patch.object(AUTHORING, "authored_pages", return_value=["P01.svg"]),
                mock.patch.object(AUTHORING, "current_render_artifact", return_value=render),
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
                mock.patch.object(AUTHORING.EXECUTION_JOURNAL, "append_events"),
            ):
                result = AUTHORING.begin(project, "P02")

            self.assertEqual("opened", result["status"])
            lease = json.loads(
                (project / "analysis/page-authoring/P02.lease.json").read_text()
            )
            self.assertIsNone(lease["previous_receipt_sha256"])
            self.assertEqual(
                AUTHORING.sha256(freeze),
                lease["previous_review_ready_freeze_sha256"],
            )

    def test_long_deck_authoring_does_not_require_representative_review(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "deck_plan.json").write_text(
                json.dumps({
                    "slides": [
                        {"slide_number": index, "role": "content"}
                        for index in range(1, 11)
                    ]
                }),
                encoding="utf-8",
            )
            context = project / "analysis/page-context/P01.usage.json"
            scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
            context.parent.mkdir(parents=True)
            scaffold.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            scaffold.write_text("{}\n", encoding="utf-8")
            with mock.patch.object(AUTHORING.EXECUTION_JOURNAL, "append_events"):
                self.assertEqual("opened", AUTHORING.begin(project, "P01")["status"])

    def test_provenance_requires_candidate_only_for_candidate_bound_pages(self) -> None:
        direct_lease = {"candidate_sources_at_begin": []}
        for candidate_required in (True, False):
            failures = PROVENANCE.candidate_roster_failures(
                page="P02",
                candidate_required=candidate_required,
                author_mode="main-agent-direct",
                lease=direct_lease,
                freeze={},
                receipt={},
            )
            if candidate_required:
                self.assertTrue(any("lacks a bound page candidate" in item for item in failures))
            else:
                self.assertEqual([], failures)
        candidate_record = {
            "path": "analysis/page-candidates/P02/agent-a/P02.svg",
            "sha256": "candidate-hash",
        }
        candidate_lease = {"candidate_sources_at_begin": [candidate_record]}
        candidate = {
            "candidate_source": candidate_record["path"],
            "candidate_source_sha256": candidate_record["sha256"],
        }
        self.assertEqual(
            [],
            PROVENANCE.candidate_roster_failures(
                page="P02",
                candidate_required=True,
                author_mode="main-agent-candidate-integration",
                lease=candidate_lease,
                freeze=candidate,
                receipt=candidate,
            ),
        )

    def test_scale_readiness_reuses_spec_lock_schema_validation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "spec_lock.md").write_text(
                """<!-- ppt-master-schema: spec-lock/v1 -->
# Execution Lock

## canvas
- viewBox: 0 0 1280 720
- format: PPT 16:9

## communication
- audience: 投委会
- communication_intent: 决策
- audience_outcome: 确认
- core_message: 结论
- delivery_context: 现场
- artifact_afterlife: 存档
- consumption_mode: balanced

## mode
- mode: pyramid

## visual_style
- visual_style: dark-tech

## colors
- bg: #07111F
- primary: #3CC8D4
- accent: #4C8DFF
- text: #E8F0F7

## typography
- font_family: Arial, KaiTi
- latin_family: Arial
- east_asian_family: KaiTi
- body: 16px
- title: 36

## icons
- library: native-editable-geometry
- inventory: none

## page_rhythm
- P01: anchor

## pptx_structure
- mode: flat

## forbidden
- Mixing icon libraries
""",
                encoding="utf-8",
            )
            failures, warnings = SCALE_READINESS.validate_project_artifact_contract(project)
            self.assertEqual([], warnings)
            self.assertTrue(
                any("section 'typography' field 'body'" in item for item in failures),
                failures,
            )
            self.assertTrue(any("does not match" in item for item in failures), failures)

    def test_financial_text_gate_checks_common_currency_percent_and_multiple_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text x="10" y="20" font-size="12" data-pptx-frame="10 8 400 20">'
                '$1.5bn / 25% / 12.5x / 10亿元 / 12,000'
                '</text></svg>',
                encoding="utf-8",
            )
            report = FINANCIAL_TEXT.validate(svg)
            self.assertEqual("passed", report["status"])
            self.assertEqual(1, len(report["checked"]))

    def test_financial_text_gate_does_not_treat_a_plain_year_as_large_amount(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text x="10" y="20">2026</text></svg>',
                encoding="utf-8",
            )
            report = FINANCIAL_TEXT.validate(svg)
            self.assertEqual("passed", report["status"])
            self.assertEqual([], report["checked"])

    def test_chinese_language_purity_rejects_decorative_english_translation(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text>VALUE CREATION PATH</text>'
                '<text>PRE-IPO INVESTMENT DECK / 2026.08</text>'
                '<text>DEEPSEEK · 02</text>'
                '</svg>',
                encoding="utf-8",
            )
            failures, _ = FINANCIAL_TEXT.validate_svg(svg, "zh-CN")
            self.assertEqual(
                [
                    "decorative-english-label-in-zh",
                    "decorative-english-label-in-zh",
                    "decorative-english-page-label-in-zh",
                ],
                [item["id"] for item in failures],
            )

    def test_chinese_language_purity_infers_brief_language_and_rejects_metric_prose(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            svg_dir.mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "core_request": "请制作两页中芯国际公司介绍，重点说明经营表现。",
                    }
                ),
                encoding="utf-8",
            )
            (svg_dir / "P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text data-pptx-frame="0 0 500 40">'
                '1.059m monthly / 9.7m shipped'
                '</text></svg>',
                encoding="utf-8",
            )

            report = FINANCIAL_TEXT.validate(svg_dir)

            self.assertEqual("zh-CN", report["language"])
            self.assertEqual("passed", report["status"])
            self.assertIn(
                "nonessential-english-metric-phrase-in-zh",
                [item["id"] for item in report["warnings"]],
            )

    def test_chinese_page_rejects_visible_fact_payload_and_raw_numeric_checklist(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_dir = project / "svg_output"
            svg_dir.mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps({"core_request": "请制作一页A股IPO市场分析。"}),
                encoding="utf-8",
            )
            (svg_dir / "P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<text x="10" y="20" data-pptx-frame="10 5 500 20">'
                '核验口径：71; 70.6; +39%; +89%｜companies and RMB bn｜2026H1'
                '</text>'
                '<text x="10" y="50" data-pptx-frame="10 35 500 20">'
                '106; 122.023; +9.28%; +95.29%; 104; 98%'
                '</text></svg>',
                encoding="utf-8",
            )

            report = FINANCIAL_TEXT.validate(svg_dir)
            failure_ids = {item["id"] for item in report["failures"]}

            self.assertEqual("failed", report["status"])
            self.assertIn("internal-verification-caption-in-visible-text", failure_ids)
            self.assertIn("raw-numeric-anchor-list-in-visible-text", failure_ids)
            self.assertIn(
                "nonessential-english-metric-phrase-in-zh",
                {item["id"] for item in report["warnings"]},
            )

    def test_numeric_anchor_label_limits_checks_to_reader_facing_subset(self) -> None:
        tokens = CONTENT_DENSITY.numeric_anchor_tokens(
            {
                "anchor_id": "N02",
                "label": "2026H1募资706亿元、同比+89%",
                "fact_ids": ["F002"],
            },
            {
                "value": "71; 70.6; +39%; +89%",
                "unit": "companies and RMB bn",
                "period": "2026 H1",
            },
        )

        self.assertEqual(["2026h1", "706亿元", "+89%"], tokens)
        self.assertNotIn("companiesandrmbbn", tokens)
        self.assertNotIn("71;70.6;+39%;+89%", tokens)

    def test_numeric_anchor_accepts_value_and_unit_split_across_text_nodes(self) -> None:
        visible = CONTENT_DENSITY.comparable_token(
            "IPO上市家数 71｜IPO募资额（人民币亿元）706"
        )

        self.assertTrue(CONTENT_DENSITY.numeric_anchor_token_visible("71家", visible))
        self.assertTrue(CONTENT_DENSITY.numeric_anchor_token_visible("706亿元", visible))
        self.assertFalse(CONTENT_DENSITY.numeric_anchor_token_visible("72家", visible))

    def test_qualitative_anchor_is_diagnostic_not_a_false_numeric_hard_stop(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "information_density": "finance-dense",
                        "scenario": "交易执行计划",
                    }
                ),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "content",
                                "density_budget": {
                                    "density_profile": "execution-timeline",
                                    "effective_body_chars_hard_min": 1,
                                    "effective_body_chars_target_min": 1,
                                    "effective_body_chars_target_max": 200,
                                    "quantitative_facts_min": 1,
                                    "quantitative_fact_ids": ["F001", "F002"],
                                },
                                "content_surface": {
                                    "numeric_anchors": [
                                        {
                                            "anchor_id": "N01",
                                            "label": "按百万token与PTU小时：按量和容量并存",
                                            "fact_ids": ["F001"],
                                        },
                                        {
                                            "anchor_id": "N02",
                                            "label": "批量推理相对按需低50%",
                                            "fact_ids": ["F002"],
                                        }
                                    ]
                                },
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "facts.json").write_text(
                json.dumps(
                    {
                        "facts": [
                            {
                                "id": "F001",
                                "status": "verified",
                                "claim": "基础计费同时覆盖按量与容量",
                                "unit": None,
                            },
                            {
                                "id": "F002",
                                "status": "verified",
                                "claim": "批量推理相对按需价格低50%",
                                "value": "50%",
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "evidence_map.json").write_text(
                json.dumps(
                    {"mappings": [{"fact_id": "F001"}, {"fact_id": "F002"}]}
                ),
                encoding="utf-8",
            )
            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                '<g data-density-fact-id="F001">'
                '<text x="10" y="20">按量调用与承诺容量并存</text>'
                '</g><g data-density-fact-id="F002">'
                '<text x="10" y="40">批量推理相对按需低50%</text>'
                '</g></svg>',
                encoding="utf-8",
            )

            report = CONTENT_DENSITY.validate_project(project)

            self.assertEqual("passed", report["status"], report["failures"])
            self.assertTrue(
                any(
                    "treated as qualitative" in item["message"]
                    for item in report["warnings"]
                ),
                report,
            )

    def test_chinese_language_purity_preserves_real_names_acronyms_and_models(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text>API</text><text>MIT</text><text>OpenAI</text>'
                '<text data-pptx-frame="0 0 200 30">EBITDA</text>'
                '<text>V4-Flash</text>'
                '</svg>',
                encoding="utf-8",
            )
            failures, _ = FINANCIAL_TEXT.validate_svg(svg, "zh-CN")
            self.assertEqual([], failures)

    def test_language_purity_allows_explicit_bilingual_or_reasoned_element_exemption(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            bilingual = Path(raw) / "P01.svg"
            bilingual.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text>VALUE CREATION PATH</text></svg>',
                encoding="utf-8",
            )
            bilingual_failures, _ = FINANCIAL_TEXT.validate_svg(
                bilingual,
                "zh-CN bilingual",
            )
            self.assertEqual([], bilingual_failures)

            inherited = Path(raw) / "P02.svg"
            inherited.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text data-language-purity-exempt="true" '
                'data-language-purity-exemption-reason="inherited strict-template label">'
                'PRE-IPO INVESTMENT DECK</text></svg>',
                encoding="utf-8",
            )
            inherited_failures, _ = FINANCIAL_TEXT.validate_svg(inherited, "zh-CN")
            self.assertEqual([], inherited_failures)

    def test_language_purity_exemption_requires_specific_reason(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg">'
                '<text data-language-purity-exempt="true">'
                'VALUE CREATION PATH</text></svg>',
                encoding="utf-8",
            )
            failures, _ = FINANCIAL_TEXT.validate_svg(svg, "zh-CN")
            self.assertEqual(
                ["missing-language-purity-exemption-reason"],
                [item["id"] for item in failures],
            )

    def test_declared_layout_repetition_is_advisory_not_a_hard_failure(self) -> None:
        page = {
            "family": "evidence-grid",
            "silhouette": "two-column",
            "reading_path": "left-to-right",
            "hero_evidence": "metric",
            "visual_center": "left",
            "connection_form": "none",
        }
        report = LAYOUT_DIVERSITY.validate_plan({"pages": [page, dict(page)]})
        self.assertEqual("passed", report["status"])
        self.assertEqual([], report["failures"])
        self.assertTrue(report["warnings"])
        self.assertEqual("advisory", report["adjacent_pairs"][0]["status"])

    def test_actual_layout_repetition_routes_to_visual_review_without_blocking(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            (project / "deck_plan.json").write_text(
                json.dumps({
                    "slides": [
                        {"slide_number": 1, "role": "content"},
                        {"slide_number": 2, "role": "content"},
                    ],
                }),
                encoding="utf-8",
            )
            self.write_valid_candidate(project / "svg_output/P01.svg")
            self.write_valid_candidate(project / "svg_output/P02.svg")
            report = LAYOUT_DIVERSITY.validate_svg_project(project)
            self.assertEqual("passed", report["status"])
            self.assertEqual([], report["failures"])
            self.assertTrue(report["warnings"])
            self.assertEqual(["P01", "P02"], report["multimodal_review_candidates"])
            self.assertEqual("advisory", report["adjacent_pairs"][0]["status"])

    def test_repeated_composition_signature_is_a_planning_advisory(self) -> None:
        warnings = SCALE_READINESS.composition_repetition_advisories(
            ["same"] * 4,
        )
        self.assertEqual(2, len(warnings))
        self.assertTrue(all("advisory" in item for item in warnings))

    def test_pending_visual_review_exposes_legal_finding_contract(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            with (
                mock.patch.object(VISUAL_DIVERSITY, "load_object", return_value={
                    "schema": VISUAL_DIVERSITY.LAYOUT_SCHEMA,
                    "multimodal_review_candidates": [],
                }),
                mock.patch.object(VISUAL_DIVERSITY, "render_surface_failures", return_value=[]),
                mock.patch.object(VISUAL_DIVERSITY, "render_fingerprint", return_value={}),
                mock.patch.object(VISUAL_DIVERSITY, "sha256", return_value="hash"),
            ):
                payload = VISUAL_DIVERSITY.prepare_review(
                    project,
                    project / "analysis/visual_diversity_review.json",
                )
            contract = payload["finding_contract"]
            self.assertEqual(
                ["resolved", "approved-exception"],
                contract["status_values"],
            )
            self.assertIn("description", contract["required_fields"])
            self.assertIn("resolution", contract["required_fields"])

    def test_scale_readiness_counts_structured_surface_items(self) -> None:
        self.assertTrue(
            SCALE_READINESS.meaningful_surface_item(
                {
                    "block_id": "E01",
                    "label": "竞争格局",
                    "fact_ids": ["F001"],
                    "visible_content": "四类参与者与控制点",
                },
                kind="evidence",
            )
        )
        self.assertTrue(
            SCALE_READINESS.meaningful_surface_item(
                {
                    "anchor_id": "N01",
                    "label": "控制力评分",
                    "fact_ids": ["F002"],
                },
                kind="numeric",
            )
        )
        self.assertTrue(
            SCALE_READINESS.meaningful_surface_item(
                "兼容既有字符串证据块",
                kind="evidence",
            )
        )
        self.assertFalse(
            SCALE_READINESS.meaningful_surface_item(
                {"label": "空锚点", "fact_ids": []},
                kind="numeric",
            )
        )

    def test_scale_readiness_accepts_page_specific_density_budget(self) -> None:
        failures, route = SCALE_READINESS.validate_finance_density_budget(
            {
                "effective_body_chars_hard_min": 400,
                "effective_body_chars_target_min": 550,
                "effective_body_chars_target_max": 750,
            }
        )
        self.assertEqual([], failures)
        self.assertIsNone(route)

    def test_scale_readiness_rejects_invalid_density_budget_relationships(self) -> None:
        failures, route = SCALE_READINESS.validate_finance_density_budget(
            {
                "effective_body_chars_hard_min": 400,
                "effective_body_chars_target_min": 399,
                "effective_body_chars_target_max": 398,
            }
        )
        self.assertEqual("plan_thin", route)
        self.assertTrue(any("target_min" in item for item in failures))
        self.assertTrue(any("target_max" in item for item in failures))
        self.assertFalse(any("quantitative" in item for item in failures))

    def test_legacy_quantitative_budget_is_not_a_second_numeric_authority(self) -> None:
        budget = {
            "effective_body_chars_hard_min": 400,
            "effective_body_chars_target_min": 550,
            "effective_body_chars_target_max": 750,
            "quantitative_facts_min": 99,
            "quantitative_fact_ids": ["qualitative-first-fact"],
        }
        failures, route = SCALE_READINESS.validate_finance_density_budget(
            budget,
        )
        self.assertEqual([], failures)
        self.assertIsNone(route)

    def test_financial_text_gate_measures_protected_tokens_not_whole_paragraph(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg">
                <text x="10" y="20" font-size="15" data-pptx-frame="10 10 80 40">
                证据边界：缺最终Term Sheet、来源绑定预测及确定退出现金流；不使用占位IRR/MOIC。
                </text></svg>""",
                encoding="utf-8",
            )
            failures, checked = FINANCIAL_TEXT.validate_svg(svg, "简体中文")
            self.assertEqual([], failures)
            self.assertEqual(1, len(checked))

            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg">
                <text x="10" y="20" font-size="15" data-pptx-frame="10 10 20 40">
                IRR/MOIC
                </text></svg>""",
                encoding="utf-8",
            )
            failures, _ = FINANCIAL_TEXT.validate_svg(svg, "简体中文")
            self.assertEqual("financial-token-frame-too-small", failures[0]["id"])

    def test_candidate_mechanical_repair_adds_missing_financial_frame(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
                <text id="market-value" x="320" y="180" text-anchor="middle" font-size="20">$12.4bn</text>
                </svg>""",
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)

            self.assertEqual(1, len(repairs))
            self.assertEqual("financial-token-missing-explicit-frame", repairs[0]["id"])
            self.assertEqual("market-value", repairs[0]["element"])
            self.assertIn("data-pptx-frame", svg.read_text(encoding="utf-8"))
            failures, checked = FINANCIAL_TEXT.validate_svg(svg, "简体中文")
            self.assertEqual([], failures)
            self.assertEqual(1, len(checked))

    def test_candidate_mechanical_repair_preserves_native_record_authority(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
                <text id="native-metric" x="320" y="180" font-size="20"
                  data-pptx-native-ref="r0" data-pptx-frame="1 2 3 4">333.6</text>
                </svg>""",
                encoding="utf-8",
            )
            store = project / "templates/native_payloads.json.gz"
            store.parent.mkdir(parents=True)
            store.write_bytes(
                AUTHORING.NATIVE_PAYLOADS.serialize_native_payload_store(
                    {},
                    {"r0": {"data-pptx-frame": "300 150 120 40"}},
                )
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)
            first_bytes = svg.read_bytes()
            repeated = AUTHORING.repair_candidate_mechanical_metadata(svg)
            root = AUTHORING.ET.parse(svg).getroot()
            native_text = next(
                element
                for element in root.iter()
                if element.get("id") == "native-metric"
            )
            failures, checked = FINANCIAL_TEXT.validate_svg(svg, "简体中文")

            self.assertEqual(
                ["native-record-duplicate-financial-frame"],
                [item["id"] for item in repairs],
            )
            self.assertIsNone(native_text.get("data-pptx-frame"))
            self.assertEqual([], repeated)
            self.assertEqual(first_bytes, svg.read_bytes())
            self.assertEqual([], failures)
            self.assertEqual([], checked)

            AUTHORING.NATIVE_PAYLOADS.hydrate_native_payload_refs(root, svg)
            self.assertEqual("300 150 120 40", native_text.get("data-pptx-frame"))
            self.assertIsNone(native_text.get("data-pptx-native-ref"))

    def test_candidate_mechanical_repair_does_not_rewrite_inherited_template_layout(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
                <defs data-layout-align-x="auto-x-01">
                  <clipPath id="clip"><rect x="0" y="0" width="20" height="20"/></clipPath>
                </defs>
                <rect id="master-a" data-pptx-layer="master" data-pptx-editable="false"
                  data-layout-align-x="brand-edge,auto-x-02" x="20" y="20" width="40" height="40"/>
                <rect id="master-b" data-pptx-layer="master" data-pptx-editable="false"
                  data-layout-align-x="auto-x-02" x="20" y="80" width="40" height="40"/>
                <g id="title-slot" data-pptx-placeholder="title"
                  data-layout-align-y="auto-y-03">
                  <text id="title-text" x="100" y="80"
                    data-layout-align-y="auto-y-03">标题</text>
                </g>
                <g id="authored">
                  <rect id="card-a" x="100" y="120" width="200" height="80"/>
                  <rect id="card-b" x="100" y="240" width="200" height="80"/>
                </g>
                </svg>""",
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)
            root = AUTHORING.ET.parse(svg).getroot()
            by_id = {
                element.get("id"): element
                for element in root.iter()
                if element.get("id")
            }
            defs = next(
                element
                for element in root.iter()
                if AUTHORING.GEOMETRY_GATE.local_name(element.tag) == "defs"
            )

            self.assertIsNone(defs.get("data-layout-align-x"))
            self.assertEqual("brand-edge", by_id["master-a"].get("data-layout-align-x"))
            self.assertIsNone(by_id["master-b"].get("data-layout-align-x"))
            self.assertIsNone(by_id["title-slot"].get("data-layout-align-y"))
            self.assertIsNone(by_id["title-text"].get("data-layout-align-y"))
            self.assertTrue(by_id["card-a"].get("data-layout-align-x"))
            self.assertEqual(
                by_id["card-a"].get("data-layout-align-x"),
                by_id["card-b"].get("data-layout-align-x"),
            )
            self.assertIn(
                "inherited-template-auto-alignment",
                {item["id"] for item in repairs},
            )

    def test_candidate_mechanical_repair_adds_stable_ids_without_visual_change(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
                <rect data-pptx-role="background" x="0" y="0" width="1280" height="720"/>
                <text data-pptx-role="headline" x="80" y="100">公司概览</text>
                <text id="pptx-headline-01" data-pptx-role="headline" x="80" y="150">已命名</text>
                </svg>""",
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)
            first_bytes = svg.read_bytes()
            repeated = AUTHORING.repair_candidate_mechanical_metadata(svg)

            stable_id_repairs = [
                item for item in repairs if item["id"] == "semantic-role-missing-stable-id"
            ]
            self.assertEqual(2, len(stable_id_repairs))
            self.assertEqual(
                {"pptx-background-01", "pptx-headline-02"},
                {item["element"] for item in stable_id_repairs},
            )
            self.assertEqual([], repeated)
            self.assertEqual(first_bytes, svg.read_bytes())

    def test_candidate_mechanical_repair_completes_only_locked_font_prefixes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
                <text id="missing" x="80" y="100">缺少字体</text>
                <text id="short" x="80" y="160" style="font-family: Arial; fill: #111111">短字体栈</text>
                <text id="complete" x="80" y="220" font-family="Arial, KaiTi">完整字体栈</text>
                <text id="foreign" x="80" y="280" font-family="Inter">不同字体</text>
                <g data-pptx-layer="master" data-pptx-editable="false">
                  <text id="master" x="80" y="340">母版文字</text>
                </g>
                </svg>""",
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(
                svg,
                locked_font_stacks=("Arial, KaiTi",),
            )
            first_bytes = svg.read_bytes()
            repeated = AUTHORING.repair_candidate_mechanical_metadata(
                svg,
                locked_font_stacks=("Arial, KaiTi",),
            )
            root = AUTHORING.ET.parse(svg).getroot()
            by_id = {
                element.get("id"): element
                for element in root.iter()
                if element.get("id")
            }

            self.assertEqual("Arial, KaiTi", by_id["missing"].get("font-family"))
            self.assertIn("font-family: Arial, KaiTi", by_id["short"].get("style") or "")
            self.assertEqual("Arial, KaiTi", by_id["complete"].get("font-family"))
            self.assertEqual("Inter", by_id["foreign"].get("font-family"))
            self.assertIsNone(by_id["master"].get("font-family"))
            self.assertEqual(
                {"missing-locked-font-stack", "incomplete-locked-font-stack"},
                {
                    item["id"]
                    for item in repairs
                    if item["id"].endswith("locked-font-stack")
                },
            )
            self.assertEqual([], repeated)
            self.assertEqual(first_bytes, svg.read_bytes())
            self.assertEqual("80", by_id["missing"].get("x"))
            self.assertEqual("缺少字体", "".join(by_id["missing"].itertext()))

    def test_mechanical_repair_derives_safe_box_and_alignment_from_existing_geometry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"
                data-layout-content-box="70 80 1140 570" data-layout-contract-version="2"
                data-layout-container-check="required">
                <g id="evidence-zone" data-layout-occupancy-zone="true">
                  <rect id="card-a" x="90" y="120" width="300" height="160"/>
                  <rect id="card-b" x="90" y="320" width="300" height="160"/>
                  <text id="label-a" x="110" y="160">第一项证据</text>
                  <text id="label-b" x="110" y="360">第二项证据</text>
                </g></svg>""",
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)
            report = LAYOUT_GEOMETRY.validate_target(svg)
            root = AUTHORING.ET.parse(svg).getroot()
            zone = next(item for item in root.iter() if item.get("id") == "evidence-zone")
            cards = [item for item in root.iter() if item.get("id") in {"card-a", "card-b"}]

            self.assertTrue(zone.get("data-layout-container"))
            self.assertTrue(zone.get("data-layout-safe-box"))
            self.assertTrue(all(item.get("data-layout-align-x") for item in cards))
            self.assertEqual(cards[0].get("data-layout-align-x"), cards[1].get("data-layout-align-x"))
            repaired_ids = {item["id"] for item in repairs}
            self.assertIn("occupancy-zone-missing-container", repaired_ids)
            self.assertIn("missing-container-safe-box", repaired_ids)
            self.assertIn("missing-alignment-relationships", repaired_ids)
            failure_ids = {
                item.get("id")
                for item in report["failures"]
                if isinstance(item, dict)
            }
            self.assertNotIn("missing-layout-container", failure_ids)
            self.assertNotIn("missing-container-safe-box", failure_ids)
            self.assertNotIn("missing-alignment-relationships", failure_ids)

    def test_occupancy_panel_cannot_pass_by_metadata_relabeling(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"
                data-layout-content-box="0 0 1000 500" data-layout-min-occupancy="0.70"
                data-layout-container-check="required">
                <g id="zone" data-layout-container="zone" data-layout-safe-box="0 0 1000 500"
                data-layout-occupancy-zone="true">
                  <rect id="panel" x="0" y="0" width="1000" height="500"
                  data-layout-occupancy-evidence="true" data-density-fact-id="F001"
                  data-layout-align-x="left"/>
                  <rect id="fact-a" x="20" y="20" width="80" height="30"
                  data-layout-align-x="left"/>
                  <rect id="fact-b" x="20" y="70" width="80" height="30"/>
                </g></svg>""",
                encoding="utf-8",
            )

            report = LAYOUT_GEOMETRY.validate_target(svg)

            self.assertTrue(
                any(item["id"] == "content-under-occupied" for item in report["warnings"]),
                report,
            )
            occupancy_warning = next(
                item for item in report["warnings"] if item["id"] == "content-under-occupied"
            )
            self.assertEqual("Advisory", occupancy_warning["severity"])
            self.assertLess(report["pages"][0]["occupancy"]["ratio"], 0.70)

    def test_inherited_master_and_layout_paint_do_not_count_as_occupancy(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"
                data-layout-content-box="0 0 1000 500" data-layout-min-occupancy="0.70">
                <rect x="0" y="0" width="1000" height="500"
                data-pptx-layer="master" data-pptx-editable="false"/>
                <rect x="0" y="470" width="1000" height="30"
                data-pptx-layer="layout" data-pptx-editable="false"/>
                <rect id="author-evidence" x="20" y="20" width="100" height="60"/>
                </svg>""",
                encoding="utf-8",
            )

            report = LAYOUT_GEOMETRY.validate_target(svg)

            self.assertLess(report["pages"][0]["occupancy"]["ratio"], 0.10)
            self.assertTrue(
                any(item["id"] == "content-under-occupied" for item in report["warnings"]),
                report,
            )

    def test_bottom_dead_zone_thresholds_are_advisory_on_content_pages(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"
                data-layout-content-box="50 80 900 360"
                data-layout-min-content-bottom-ratio="0.875"
                data-layout-max-bottom-gap-ratio="0.055">
                <g data-layout-occupancy-zone="true">
                  <rect x="50" y="80" width="900" height="300"
                  data-layout-align-x="body-left"/>
                  <text x="50" y="100" data-layout-align-x="body-left">正文</text>
                </g></svg>""",
                encoding="utf-8",
            )

            report = LAYOUT_GEOMETRY.validate_target(svg)
            warning_by_id = {
                item["id"]: item
                for item in report["warnings"]
                if isinstance(item, dict) and "id" in item
            }

            failure_ids = {
                item.get("id")
                for item in report["failures"]
                if isinstance(item, dict)
            }
            self.assertNotIn("content-box-ends-too-early", failure_ids)
            self.assertNotIn("bottom-dead-zone", failure_ids)
            self.assertEqual(
                "Advisory",
                warning_by_id["content-box-ends-too-early"]["severity"],
            )
            self.assertEqual(
                "Advisory",
                warning_by_id["bottom-dead-zone"]["severity"],
            )

    def test_structured_template_content_box_must_match_compiled_safe_area(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"
                data-catalyst-frame-role="body"
                data-catalyst-content-safe-area="50,80,900,360"
                data-layout-content-box="100 100 800 300"
                data-layout-contract-version="2" data-layout-container-check="required">
                <g data-layout-container="body" data-layout-safe-box="100 100 800 295"
                data-layout-occupancy-zone="true">
                  <rect x="100" y="100" width="800" height="295"
                  data-layout-align-x="body-left"/>
                  <text x="100" y="130" data-layout-align-x="body-left">正文</text>
                </g>
                </svg>""",
                encoding="utf-8",
            )

            report = LAYOUT_GEOMETRY.validate_target(svg)
            failure_ids = {
                item["id"]
                for item in report["failures"]
                if isinstance(item, dict) and "id" in item
            }

            self.assertEqual("failed", report["status"])
            self.assertIn("structured-content-box-mismatch", failure_ids)

    def test_structured_template_utilization_uses_compiled_safe_area(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500"
                data-catalyst-frame-role="body"
                data-catalyst-content-safe-area="50,80,900,360"
                data-layout-content-box="50 80 900 360"
                data-layout-contract-version="2" data-layout-container-check="required">
                <g data-layout-container="body" data-layout-safe-box="50 80 900 352"
                data-layout-occupancy-zone="true">
                  <rect x="50" y="80" width="430" height="352"
                  data-layout-align-x="body-left"/>
                  <rect x="520" y="80" width="430" height="352"/>
                  <text x="50" y="110" data-layout-align-x="body-left">正文</text>
                </g>
                </svg>""",
                encoding="utf-8",
            )

            report = LAYOUT_GEOMETRY.validate_target(svg)
            page = report["pages"][0]

            self.assertEqual("passed", report["status"])
            self.assertEqual(
                "template-content-safe-area",
                page["horizontal_utilization"]["reference_kind"],
            )
            self.assertEqual(900.0, page["horizontal_utilization"]["reference_width"])
            self.assertEqual(360.0, page["vertical_utilization"]["reference_height"])
            self.assertEqual(1.0, page["horizontal_utilization"]["content_width_ratio"])

    def test_author_source_records_small_locked_title_and_body_as_advisory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            (project / "spec_lock.md").write_text(
                """# Spec lock
## typography
- font_family: Arial, 楷体
- title_family: Arial, 楷体
- body_family: Arial, 楷体
- enforce_template_fonts: true
- title: 36
- body: 16
""",
                encoding="utf-8",
            )
            svg = project / "svg_output/P01.svg"
            svg.write_text(
                """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"
                data-pptx-page-role="content">
                <g data-layout-container="title"><text font-family="Arial, 楷体"
                font-size="27">内容页标题</text></g>
                <g data-layout-container="body"><text font-family="Arial, 楷体"
                font-size="11">正文证据一</text><text font-family="Arial, 楷体"
                font-size="12">正文证据二</text></g>
                </svg>""",
                encoding="utf-8",
            )

            report = QUALITY_CHECKER.SVGQualityChecker().check_file(str(svg))

            self.assertTrue(report["passed"])
            self.assertEqual([], report["errors"])
            self.assertTrue(
                any(
                    "typography title is below the authoring review floor" in item
                    for item in report["warnings"]
                ),
                report,
            )
            self.assertTrue(
                any(
                    "typography body median is below the authoring review floor" in item
                    for item in report["warnings"]
                ),
                report,
            )
            self.assertFalse(
                any("enforce_template_fonts" in item for item in report["errors"]),
                report,
            )

    def test_authoring_normalizer_demotes_plain_paths_mislabeled_as_connectors(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<path id="template-rule" d="M 0 10 L 100 10" '
                'data-pptx-layer="master" data-pptx-object="connector" '
                'data-pptx-prst="line"/>'
                '<path id="gridlines" d="M 10 20 L 100 20 M 10 30 L 100 30" '
                'data-pptx-object="connector"/>'
                '</svg>',
                encoding="utf-8",
            )

            repairs = AUTHORING.repair_candidate_mechanical_metadata(svg)
            root = AUTHORING.ET.parse(svg).getroot()
            by_id = {element.get("id"): element for element in root.iter() if element.get("id")}

            self.assertEqual("connector", by_id["template-rule"].get("data-pptx-object"))
            self.assertIsNone(by_id["gridlines"].get("data-pptx-object"))
            self.assertIn(
                "plain-path-mislabeled-as-connector",
                {item["id"] for item in repairs},
            )

    def test_quality_checker_rejects_unresolved_connector_without_native_geometry(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<g data-pptx-object="connector">'
                '<path d="M 10 20 L 100 20"/>'
                '</g></svg>',
                encoding="utf-8",
            )

            report = QUALITY_CHECKER.SVGQualityChecker().check_file(str(svg))

            self.assertFalse(report["passed"])
            self.assertTrue(
                any(
                    'data-pptx-object="connector" requires preset or preserved custom geometry'
                    in item
                    for item in report["errors"]
                ),
                report,
            )

    def test_quality_checker_dependency_failure_is_technical_not_hard(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg_output = project / "svg_output"
            svg_output.mkdir()
            (project / "spec_lock.md").write_text(
                "## pptx_structure\n- mode: flat\n",
                encoding="utf-8",
            )
            (svg_output / "P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )

            checker = QUALITY_CHECKER.SVGQualityChecker()
            with (
                mock.patch.object(
                    QUALITY_CHECKER,
                    "_load_pptx_structure_lock",
                    None,
                ),
                mock.patch.object(
                    QUALITY_CHECKER,
                    "_TemplateStructureError",
                    None,
                ),
                self.assertRaisesRegex(
                    RuntimeError,
                    "template_structure module could not be imported",
                ),
            ):
                checker.check_directory(str(project))

            self.assertFalse(
                any(
                    "module could not be imported" in message
                    for _severity, message in checker._pptx_structure_issues
                ),
                checker._pptx_structure_issues,
            )

    def test_theme_validator_dependency_failure_is_technical_not_hard(self) -> None:
        with mock.patch.object(
            QUALITY_CHECKER,
            "_load_theme_font_spec",
            None,
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "theme loader modules could not be imported",
            ):
                QUALITY_CHECKER._generated_theme_contract_errors(Path("."))

    def test_required_visual_preflight_dependency_failure_is_technical(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'viewBox="0 0 1280 720"/>\n',
                encoding="utf-8",
            )

            with (
                mock.patch.object(
                    QUALITY_CHECKER,
                    "_collect_unsupported_visuals",
                    None,
                ),
                self.assertRaisesRegex(
                    RuntimeError,
                    "native visual-element preflight",
                ),
            ):
                QUALITY_CHECKER.SVGQualityChecker().check_file(str(svg))

    def test_hyperlink_validator_dependency_failure_is_technical_when_used(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'xmlns:xlink="http://www.w3.org/1999/xlink" '
                'viewBox="0 0 1280 720">'
                '<a xlink:href="https://example.com"><text>Example</text></a>'
                '</svg>\n',
                encoding="utf-8",
            )

            with (
                mock.patch.object(
                    QUALITY_CHECKER,
                    "_project_hyperlink_errors",
                    None,
                ),
                self.assertRaisesRegex(
                    RuntimeError,
                    "hyperlink validator",
                ),
            ):
                QUALITY_CHECKER.SVGQualityChecker().check_file(str(svg))

    def test_invalid_svg_utf8_is_a_hard_content_finding(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P01.svg"
            svg.write_bytes(b'<svg xmlns="http://www.w3.org/2000/svg">\xff</svg>')

            report = QUALITY_CHECKER.SVGQualityChecker().check_file(str(svg))

            self.assertFalse(report["passed"])
            self.assertTrue(
                any("Invalid UTF-8 text input" in item for item in report["errors"]),
                report,
            )

    def test_animation_config_io_failure_is_technical_not_hard(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "animations.json").write_text("{}\n", encoding="utf-8")
            checker = QUALITY_CHECKER.SVGQualityChecker()

            with (
                mock.patch.object(
                    QUALITY_CHECKER,
                    "_load_animation_config",
                    side_effect=OSError("disk unavailable"),
                ),
                self.assertRaisesRegex(RuntimeError, "could not be read"),
            ):
                checker._check_animation_config_contract(project)

            self.assertEqual([], checker._animation_issues)

    def test_invalid_animation_config_remains_a_hard_content_finding(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "animations.json").write_text("{}\n", encoding="utf-8")
            checker = QUALITY_CHECKER.SVGQualityChecker()

            with mock.patch.object(
                QUALITY_CHECKER,
                "_load_animation_config",
                side_effect=ValueError("unsupported version"),
            ):
                checker._check_animation_config_contract(project)

            self.assertEqual(
                [("error", "animations.json is invalid: unsupported version")],
                checker._animation_issues,
            )

    def test_density_character_thresholds_are_advisory(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            fact_ids = [f"F{index:03d}" for index in range(1, 9)]
            (project / "presentation_spec.json").write_text(
                '{"information_density":"finance-dense"}\n',
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({
                    "slides": [{
                        "slide_number": 1,
                        "role": "content",
                        "density_budget": {
                            "effective_body_chars_hard_min": 400,
                            "effective_body_chars_target_min": 550,
                            "effective_body_chars_target_max": 750,
                            "quantitative_facts_min": 8,
                            "quantitative_fact_ids": fact_ids,
                        },
                    }],
                }),
                encoding="utf-8",
            )
            (project / "facts.json").write_text(
                json.dumps({
                    "facts": [
                        {"id": fact_id, "status": "verified"}
                        for fact_id in fact_ids
                    ],
                }),
                encoding="utf-8",
            )
            (project / "evidence_map.json").write_text(
                json.dumps({
                    "mappings": [{"fact_id": fact_id} for fact_id in fact_ids],
                }),
                encoding="utf-8",
            )
            fact_attribute = " ".join(fact_ids)
            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                f'<g data-density-fact-id="{fact_attribute}">'
                f'<text x="10" y="20">{"甲" * 450}</text>'
                "</g></svg>",
                encoding="utf-8",
            )

            report = CONTENT_DENSITY.validate_project(project)
            self.assertEqual("passed", report["status"], report["failures"])
            self.assertTrue(
                any(
                    "below target minimum 550" in item["message"]
                    for item in report["warnings"]
                )
            )

            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                f'<g data-density-fact-id="{fact_attribute}">'
                f'<text x="10" y="20">{"甲" * 399}</text>'
                "</g></svg>",
                encoding="utf-8",
            )
            report = CONTENT_DENSITY.validate_project(project)
            self.assertEqual("passed", report["status"])
            self.assertEqual([], report["failures"])
            self.assertTrue(
                any(
                    "below configured review floor 400" in item["message"]
                    for item in report["warnings"]
                )
            )

    def test_numeric_anchor_requires_visible_value_currency_unit_and_period(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "information_density": "finance-dense",
                        "scenario": "交易执行计划",
                    }
                ),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "content",
                                "density_budget": {
                                    "density_profile": "execution-timeline",
                                    "effective_body_chars_hard_min": 1,
                                    "effective_body_chars_target_min": 1,
                                    "effective_body_chars_target_max": 200,
                                    "quantitative_facts_min": 1,
                                    "quantitative_fact_ids": ["F001"],
                                },
                                "content_surface": {
                                    "numeric_anchors": [
                                        {
                                            "anchor_id": "N01",
                                            "fact_ids": ["F001"],
                                        }
                                    ]
                                },
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "facts.json").write_text(
                json.dumps(
                    {
                        "facts": [
                            {
                                "id": "F001",
                                "status": "verified",
                                "value": 12.4,
                                "currency": "$",
                                "unit": "bn",
                                "period": "2025",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "evidence_map.json").write_text(
                json.dumps({"mappings": [{"fact_id": "F001"}]}),
                encoding="utf-8",
            )
            svg = project / "svg_output/P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                '<g data-density-fact-id="F001">'
                '<text x="10" y="20">12.4 | 2025</text>'
                '</g></svg>',
                encoding="utf-8",
            )

            failed = CONTENT_DENSITY.validate_project(project)
            self.assertEqual("failed", failed["status"])
            self.assertTrue(
                any(
                    "number/currency/unit/period" in item["message"]
                    for item in failed["failures"]
                ),
                failed["failures"],
            )

            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                '<g data-density-fact-id="F001">'
                '<text x="10" y="20">$12.4bn | 2025</text>'
                '</g></svg>',
                encoding="utf-8",
            )
            passed = CONTENT_DENSITY.validate_project(project)
            self.assertEqual("passed", passed["status"], passed["failures"])

    def test_density_reports_empty_fact_carriers_as_unassessed_not_missing_numbers(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "svg_output").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "information_density": "finance-dense",
                        "scenario": "交易执行计划",
                    }
                ),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {
                                "slide_number": 1,
                                "role": "content",
                                "density_budget": {
                                    "density_profile": "execution-timeline",
                                    "effective_body_chars_hard_min": 300,
                                    "effective_body_chars_target_min": 300,
                                    "effective_body_chars_target_max": 600,
                                    "quantitative_facts_min": 2,
                                    "quantitative_fact_ids": ["F001", "F002"],
                                },
                                "content_surface": {
                                    "numeric_anchors": [
                                        {
                                            "anchor_id": "N01",
                                            "label": "收入",
                                            "fact_ids": ["F001"],
                                        },
                                        {
                                            "anchor_id": "N02",
                                            "label": "利润率",
                                            "fact_ids": ["F002"],
                                        },
                                    ]
                                },
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "facts.json").write_text(
                json.dumps(
                    {
                        "facts": [
                            {
                                "id": "F001",
                                "status": "verified",
                                "value": 100,
                                "unit": "亿元",
                                "period": "2025",
                            },
                            {
                                "id": "F002",
                                "status": "verified",
                                "value": 20,
                                "unit": "%",
                                "period": "2025",
                            },
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "evidence_map.json").write_text(
                json.dumps(
                    {
                        "mappings": [
                            {"fact_id": "F001"},
                            {"fact_id": "F002"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "svg_output/P01.svg").write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                f'<text x="10" y="20">{"甲" * 420}</text>'
                '<g data-density-fact-id="F001 F002"/>'
                '</svg>',
                encoding="utf-8",
            )

            report = CONTENT_DENSITY.validate_project(project)

            self.assertEqual("blocked", report["status"])
            self.assertEqual([], report["metrics"]["traceable_fact_ids"])
            self.assertEqual([], report["failures"])
            self.assertEqual(
                {"numeric-anchor-binding-unavailable"},
                {item["id"] for item in report["blockers"]},
            )
            CONTENT_DENSITY.require_diagnostic_report(report, "P01", project / "svg_output/P01.svg")

    def test_density_and_geometry_share_root_or_explicit_body_box(self) -> None:
        from xml.etree import ElementTree as ET
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            transforms = {
                "translated-body": "translate(10 20)",
                "scaled-body": "scale(0.1)",
                "matrix-body": "matrix(0.1 0 0 0.1 0 0)",
                "nested-body": "translate(10 20) scale(0.1)",
            }
            invalid_boxes = {"invalid": "0 0 0 0", "nan": "NaN 0 0 400 400", "junk": "0 0 400 400 garbage"}
            for location in ("root", "body", *transforms, "missing", *invalid_boxes, "ambiguous"):
                with self.subTest(location=location):
                    root_box = 'data-layout-content-box="0 0 400 400"' if location == "root" else ""
                    body_box = 'data-layout-content-box="0 0 400 400"' if location in {"body", *transforms, "ambiguous"} else f'data-layout-content-box="{invalid_boxes[location]}"' if location in invalid_boxes else ""
                    transform = f'transform="{transforms[location]}"' if location in transforms else ""
                    outer = ' transform="translate(100 120) scale(2)"' if location == "nested-body" else ""
                    duplicate = '<g id="pptx-body-P03" data-layout-content-box="0 0 400 400"/>' if location == "ambiguous" else ""
                    svg.write_text(
                        f'<svg xmlns="http://www.w3.org/2000/svg" {root_box}><g{outer}>'
                        f'<g id="pptx-body-P02" {body_box} {transform}>'
                        '<text x="40" y="80">Visible body</text></g>' + duplicate + '</g></svg>',
                        encoding="utf-8",
                    )
                    box = LAYOUT_GEOMETRY.parse_content_box(ET.parse(svg).getroot())
                    if location in {"missing", *invalid_boxes, "ambiguous"}:
                        self.assertIsNone(box)
                        with self.assertRaises(ValueError):
                            CONTENT_DENSITY.svg_density(svg)
                    else:
                        metrics = CONTENT_DENSITY.svg_density(svg)
                        self.assertEqual([box.x, box.y, box.width, box.height], metrics["content_box"])
                        self.assertEqual(len("Visiblebody"), metrics["effective_unique_nonspace_chars"])

    def test_numeric_anchor_matching_preserves_number_boundaries_and_split_units(self) -> None:
        for expected, visible, found in (
            ("18%", "118%", False), ("3", "30", False), ("3", "-3", False),
            ("18%", "margin18%", True), ("3", "about3times", True),
            ("170美元", "revenue170label美元", True), ("$", "$12.4bn", True),
        ):
            with self.subTest(expected=expected, visible=visible):
                self.assertEqual(found, CONTENT_DENSITY.numeric_anchor_token_visible(expected, visible))

    def test_numeric_anchor_equivalence_keeps_units_periods_and_fact_scope(self) -> None:
        for expected, visible, equivalent in (
            ("43284百万元人民币", "432.84亿元人民币", True),
            ("33.9billionUSD", "339亿美元", True),
            ("0.25ratio", "25%", True),
            ("4328.4百万元", "43.28亿元", True),
            ("4328.4百万元", "规模（亿元）43.28", True),
            ("43.28亿元", "4328.4百万元", False),
            ("2026Q1", "2026年第一季度", True),
            ("2026-09-04", "2026年9月4日", True),
            ("43284百万元人民币", "4328.4亿元人民币", False),
            ("33.9billionUSD", "339亿元人民币", False),
            ("25%", "25个百分点", False),
            ("2026Q1", "2026Q2", False),
            ("2026", "FY2026", False),
        ):
            with self.subTest(expected=expected, visible=visible):
                self.assertEqual(equivalent, CONTENT_DENSITY.numeric_anchor_token_visible(expected, visible))
        self.assertIsNone(CONTENT_DENSITY.numeric_anchor_token_visible("25%", "0.25 custom-units"))
        for expected, visible in (("25custom-units", "25other-units"), ("25custom-units", "25"),
                                  ("100元/人", "100元"), ("100元每人", "100元"), ("25%", "0.25custom-units 3人")):
            self.assertIsNone(CONTENT_DENSITY.numeric_anchor_token_visible(expected, visible), (expected, visible))
        self.assertIn("25custom-units", CONTENT_DENSITY.numeric_anchor_tokens({}, {"value": 25, "unit": "custom-units"}))
        self.assertEqual(["亿元"], CONTENT_DENSITY.numeric_anchor_tokens({"unit": "亿元"}, {}))
        amount_tokens = CONTENT_DENSITY.numeric_anchor_tokens({}, {"value": 2024, "unit": "百万元", "period": "2025"})
        self.assertEqual(["2024百万元", "2025"], amount_tokens)
        self.assertTrue(all(CONTENT_DENSITY.numeric_anchor_token_visible(token, "2025年收入20.24亿元") for token in amount_tokens))
        unknown_year_tokens = CONTENT_DENSITY.numeric_anchor_tokens({}, {"value": 2024, "unit": "custom-units", "period": "2025"})
        self.assertEqual(["2024custom-units", "2025"], unknown_year_tokens)
        self.assertIsNone(CONTENT_DENSITY.numeric_anchor_token_visible(unknown_year_tokens[0], "2025年收入2024 custom-units"))
        widget_tokens = CONTENT_DENSITY.numeric_anchor_tokens({"label": "2025年销量2024 widgets"}, {"value": 2024, "unit": "widgets", "period": "2025"})
        self.assertEqual(["2025年", "2024widgets"], widget_tokens)
        self.assertTrue(CONTENT_DENSITY.numeric_anchor_token_visible("2025年", "2025年销量2024 widgets", bound_units=("widgets",)))
        self.assertFalse(CONTENT_DENSITY.numeric_anchor_token_visible("2024年", "2025年销量2024 widgets", bound_units=("widgets",)))
        self.assertIsNone(CONTENT_DENSITY.numeric_anchor_token_visible("2024widgets", "2025年销量2024 widgets", bound_units=("widgets",)))
        tokens = CONTENT_DENSITY.numeric_anchor_tokens(
            {}, {"value": 43284, "unit": "百万元人民币", "period": "2026Q1"}
        )
        self.assertIn("43284百万元人民币", tokens)
        self.assertNotIn("43284", tokens)
        # An unrelated carrier cannot satisfy F001 even when the right amount
        # exists elsewhere on the page.
        carriers = {"F001": "4328.4亿元人民币", "F002": "432.84亿元人民币"}
        self.assertFalse(CONTENT_DENSITY.numeric_anchor_token_visible(tokens[0], carriers["F001"]))

    def test_invalid_geometry_exemptions_warn_but_do_not_skip_real_checks(self) -> None:
        cases = (
            ('data-layout-geometry-exempt="invented" data-layout-exemption-reason="test"', "", "invalid-geometry-exemption"),
            ('data-layout-geometry-exempt="cover"', "", "missing-geometry-exemption-reason"),
            ("", 'data-layout-text-overlap-exempt="true"', "missing-text-overlap-exemption-reason"),
            ("", 'data-layout-container-exempt="true"', "missing-container-exemption-reason"),
        )
        with tempfile.TemporaryDirectory() as raw:
            svg = Path(raw) / "P02.svg"
            for root_attrs, text_attrs, warning_id in cases:
                for overlap in (False, True):
                    with self.subTest(warning=warning_id, overlap=overlap):
                        second = '<text id="second" x="40" y="80">Visible content</text>' if overlap else ""
                        svg.write_text(
                            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" {root_attrs}>'
                            '<g data-layout-container="body" data-layout-safe-box="0 0 400 300">'
                            f'<text id="first" x="40" y="80" {text_attrs}>Visible content</text>'
                            + second + '</g></svg>', encoding="utf-8",
                        )
                        report = LAYOUT_GEOMETRY.validate_target(svg)
                        self.assertIn(warning_id, {item["id"] for item in report["warnings"]})
                        self.assertEqual(overlap, any(item["id"] == "same-line-text-overlap" for item in report["failures"]))
                        self.assertEqual("failed" if overlap else "passed", report["status"])

    def test_receipt_is_signed_after_review_and_formal_reopen_preserves_history(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=1)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"slide_number": 1, "role": "cover"}]}),
                encoding="utf-8",
            )
            context = project / "analysis/page-context/P01.usage.json"
            scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
            starter = project / "analysis/layout-geometry/P01.starter.svg"
            context.parent.mkdir(parents=True)
            starter.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-catalyst-mechanical-shell="true" '
                'data-pptx-page-role="cover"/>\n',
                encoding="utf-8",
            )
            AUTHORING.write_json(
                scaffold,
                {
                    "starter_svg": {
                        "path": starter.relative_to(project).as_posix(),
                        "sha256": AUTHORING.sha256(starter),
                    },
                    "contract": {},
                },
            )
            (project / "svg_output").mkdir()

            def financial(_project: Path, page: str, _svg: Path) -> Path:
                report = _project / "analysis/page-authoring" / f"{page}.precomplete-financial-text.json"
                AUTHORING.write_json(report, {
                    "schema": "catalyst.finance-text-integrity.v1",
                    "status": "passed",
                    "source": str(_svg.resolve()),
                    "source_fingerprint": {
                        "file_count": 1,
                        "files": [{"file": _svg.name, "sha256": AUTHORING.sha256(_svg)}],
                    },
                    "failures": [],
                })
                return report

            def geometry(_project: Path, page: str, _svg: Path) -> Path:
                report = _project / "analysis/page-authoring" / f"{page}.precomplete-geometry.json"
                AUTHORING.write_json(report, {"status": "passed"})
                return report

            def quality(_project: Path, page: str, _svg: Path) -> Path:
                report = _project / "analysis/page-authoring" / f"{page}.precomplete-quality.json"
                AUTHORING.write_json(
                    report,
                    {
                        "schema": AUTHORING.EVIDENCE.QUALITY_REPORT_SCHEMA,
                        "status": "failed",
                        "stage": "final",
                        "summary": {"errors": 4, "warnings": 2},
                        "source_fingerprint": {
                            "algorithm": "sha256",
                            "file_count": 1,
                            "files": [
                                {
                                    "file": _svg.name,
                                    "sha256": AUTHORING.sha256(_svg),
                                }
                            ],
                        },
                    },
                )
                return report

            with (
                mock.patch.object(AUTHORING, "require_precomplete_financial_text", side_effect=financial),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=quality,
                ),
                mock.patch.object(AUTHORING, "require_precomplete_geometry", side_effect=geometry),
            ):
                self.assertEqual(AUTHORING.begin(project, "P01")["status"], "opened")
                svg = project / "svg_output/P01.svg"
                svg.write_text("<svg>first</svg>\n", encoding="utf-8")
                with (
                    mock.patch.object(
                        AUTHORING.EXECUTION_JOURNAL,
                        "append_events",
                        side_effect=RuntimeError("journal unavailable"),
                    ),
                    self.assertRaises(RuntimeError),
                ):
                    AUTHORING.freeze(project, "P01")
                rolled_back_lease = json.loads(
                    (project / "analysis/page-authoring/P01.lease.json").read_text(
                        encoding="utf-8"
                    )
                )
                self.assertEqual(rolled_back_lease["status"], "active")
                self.assertFalse(
                    (project / "analysis/page-authoring/P01.freeze.r001.json").exists()
                )
                self.assertEqual(AUTHORING.freeze(project, "P01")["status"], "frozen")
                self.assertFalse((project / "analysis/page-authoring/P01.receipt.json").exists())

                render = project / "analysis/renders/P01.png"
                render.parent.mkdir(parents=True)
                render.write_bytes(b"png-first")
                AUTHORING.EXECUTION_JOURNAL.append_events(project, "P01", [("render", render)])
                geometry_path = project / "analysis/page-authoring/P01.precomplete-geometry.json"
                original_geometry = geometry_path.read_bytes()
                geometry_path.write_text(
                    '{"status":"passed","tampered":true}\n',
                    encoding="utf-8",
                )
                with self.assertRaisesRegex(RuntimeError, "geometry gate evidence.*stale"):
                    AUTHORING.review(project, "P01")
                geometry_path.write_bytes(original_geometry)
                self.assertEqual("reviewed", AUTHORING.review(project, "P01")["status"])
                with (
                    mock.patch.object(
                        AUTHORING.EXECUTION_JOURNAL,
                        "append_events",
                        side_effect=RuntimeError("journal unavailable"),
                    ),
                    self.assertRaises(RuntimeError),
                ):
                    AUTHORING.complete(project, "P01")
                rolled_back_lease = json.loads(
                    (project / "analysis/page-authoring/P01.lease.json").read_text(
                        encoding="utf-8"
                    )
                )
                self.assertEqual(rolled_back_lease["status"], "frozen")
                self.assertFalse((project / "analysis/page-authoring/P01.receipt.json").exists())
                failed_timing = AUTHORING.WORKFLOW_TIMING.load(project, "create")
                self.assertEqual("inProgress", failed_timing["stages"][-1]["status"])
                self.assertEqual(AUTHORING.complete(project, "P01")["status"], "completed")
                self.assertEqual(
                    [],
                    PROVENANCE.trusted_page_authoring_failures(
                        project.resolve(),
                        "P01",
                        workflow_route="direct-create",
                        page_count=1,
                        previous_receipt=None,
                    ),
                )
                timing = AUTHORING.WORKFLOW_TIMING.load(project, "create")
                authoring_stages = [
                    item for item in timing["stages"] if item.get("stage") == "authoring"
                ]
                self.assertEqual(1, len(authoring_stages))
                self.assertEqual("completed", authoring_stages[0]["status"])

                closeout = project / "analysis/refinement_closeout_report.json"
                export_receipt = project / "exports/current_export_receipt.json"
                closeout.parent.mkdir(parents=True, exist_ok=True)
                export_receipt.parent.mkdir(parents=True, exist_ok=True)
                closeout.write_text('{"status":"failed"}\n', encoding="utf-8")
                export_receipt.write_text('{"status":"passed"}\n', encoding="utf-8")
                export_preview = project / "analysis/export-renders/contact-sheet.png"
                export_preview.parent.mkdir(parents=True, exist_ok=True)
                export_preview.write_bytes(b"old-preview")
                workflow_state = project / "analysis/workflow-control/state.json"
                AUTHORING.write_json(
                    workflow_state,
                    {
                        "schema": "catalyst.ppt-workflow-state.v1",
                        "closeout_quality_blocker": {"kind": "stale-blocker"},
                        "closeout_quality_warning": {"page": "P01"},
                    },
                )

                reopened = AUTHORING.reopen(project, "P01")
                self.assertEqual(reopened["status"], "reopened")
                self.assertFalse((project / "analysis/page-authoring/P01.receipt.json").exists())
                history = project / "analysis/page-authoring/history/P01/revision-001"
                self.assertTrue((history / "receipt.json").is_file())
                self.assertTrue((history / "execution-events.json").is_file())
                self.assertFalse(closeout.exists())
                self.assertFalse(export_receipt.exists())
                self.assertTrue(
                    (
                        history
                        / "invalidated-downstream/analysis/refinement_closeout_report.json"
                    ).is_file()
                )
                self.assertTrue(
                    (
                        history
                        / "invalidated-downstream/exports/current_export_receipt.json"
                    ).is_file()
                )
                self.assertTrue(
                    (
                        history
                        / "invalidated-downstream/analysis/export-renders/contact-sheet.png"
                    ).is_file()
                )
                current_state = json.loads(workflow_state.read_text(encoding="utf-8"))
                self.assertNotIn("closeout_quality_blocker", current_state)
                self.assertNotIn("closeout_quality_warning", current_state)

                svg.write_text("<svg>second</svg>\n", encoding="utf-8")
                candidate = project / "analysis/page-candidates/P01/agent-a/P01.svg"
                candidate.parent.mkdir(parents=True)
                candidate.write_text("<svg>candidate</svg>\n", encoding="utf-8")
                self.assertEqual(
                    AUTHORING.freeze(project, "P01", candidate_source=candidate)["status"],
                    "frozen",
                )
                render.write_bytes(b"png-second")
                AUTHORING.EXECUTION_JOURNAL.append_events(project, "P01", [("render", render)])
                self.assertEqual("reviewed", AUTHORING.review(project, "P01")["status"])
                repair_cap = project / "analysis/page-authoring/P01.repair-cap.json"
                AUTHORING.write_json(
                    repair_cap,
                    {
                        "schema": "catalyst.page-authoring-repair-cap.v1",
                        "page": "P01",
                        "revision": 2,
                        "status": "delivered-with-warning",
                        "requested_reason": "minor visual issue remains",
                    },
                )
                self.assertEqual(AUTHORING.complete(project, "P01")["status"], "completed")
                receipt = json.loads(
                    (project / "analysis/page-authoring/P01.receipt.json").read_text(encoding="utf-8")
                )
                self.assertEqual(receipt["revision"], 2)
                self.assertEqual(receipt["schema"], "catalyst.page-authoring-receipt.v2")
                self.assertEqual(receipt["author_mode"], "main-agent-candidate-integration")
                self.assertEqual(
                    receipt["candidate_source"],
                    "analysis/page-candidates/P01/agent-a/P01.svg",
                )
                self.assertEqual(
                    "analysis/page-authoring/P01.repair-cap.json",
                    receipt["repair_cap_report"],
                )
                self.assertEqual(
                    AUTHORING.sha256(repair_cap),
                    receipt["repair_cap_report_sha256"],
                )

                with mock.patch.object(
                    PROVENANCE.EVIDENCE,
                    "validate_quality_report_path",
                    return_value=({}, []),
                ):
                    provenance = PROVENANCE.validate_project(project)
                self.assertEqual(provenance["status"], "passed", provenance["failures"])
                source = project / "ppt-pro-inputs/source/original.pptx"
                source.parent.mkdir(parents=True)
                with zipfile.ZipFile(source, "w") as archive:
                    archive.writestr("ppt/slides/slide1.xml", "<p:sld/>")
                AUTHORING.write_json(
                    project / "analysis/revision_manifest.json",
                    {
                        "schema": "catalyst.ppt-revision-manifest.v1",
                        "source": "ppt-pro-inputs/source/original.pptx",
                        "source_sha256": AUTHORING.sha256(source),
                        "source_page_count": 1,
                        "target_slides": [1],
                        "neighbor_slides": [],
                        "dependent_slides": [],
                        "immutable_slides": [],
                        "insertions": [],
                        "route": "affected-page-regeneration",
                        "changes": [{
                            "location": "P01",
                            "page_purpose": "测试正式重开",
                            "requested_change": "替换当前页内容",
                            "evidence": "测试输入",
                            "acceptance": "当前页通过完整质量检查",
                        }],
                        "acceptance_checks": ["修改页可编辑", "PPTX 可打开"],
                    },
                )

                AUTHORING.write_json(
                    project / "analysis/revision_manifest_report.json",
                    REVISION_MANIFEST.validate(project),
                )
                AUTHORING.write_json(
                    project / "analysis/visible_acceptance_report.json",
                    {
                        "schema": "catalyst.visible-acceptance.v1",
                        "status": "passed",
                        "font_substitutions": [],
                        "unresolved_warnings": [],
                        "pages": [{
                            "page": "P01",
                            "density_status": "passed",
                            "font_status": "passed",
                            "craft_status": "passed",
                            "language_naturalness_status": "passed",
                            "template_fidelity_status": "passed",
                            "render_path": "analysis/renders/P01.png",
                            "render_sha256": AUTHORING.sha256(render),
                        }],
                    },
                )
                revised = project / "exports/revised.pptx"
                revised.parent.mkdir(exist_ok=True)
                with zipfile.ZipFile(revised, "w") as archive:
                    archive.writestr("ppt/slides/slide1.xml", "<p:sld/>")
                AUTHORING.write_json(
                    project / "analysis/revision_integrity_report.json",
                    {
                        "schema": "catalyst.ppt-revision-integrity-report.v1",
                        "status": "passed",
                        "source": {
                            "expected_sha256": AUTHORING.sha256(source),
                            "source_page_count": 1,
                        },
                        "output": {
                            "path": "exports/revised.pptx",
                            "sha256": AUTHORING.sha256(revised),
                            "page_count": 1,
                        },
                        "affected_font_results": [],
                    },
                )
                apply_plan = project / "analysis/revision-plans/revision-001.json"
                apply_plan.parent.mkdir(parents=True)
                apply_plan.write_text("{}", encoding="utf-8")
                final_preview = (
                    project
                    / "analysis/revision-pages/revision-001/P01/final-preview.png"
                )
                final_preview.parent.mkdir(parents=True, exist_ok=True)
                final_preview.write_bytes(b"final-preview")
                AUTHORING.write_json(
                    project / "analysis/revision_active_export.json",
                    {
                        "schema": "catalyst.ppt-revision-active-export.v1",
                        "output": "exports/revised.pptx",
                        "output_sha256": AUTHORING.sha256(revised),
                        "apply_plan": "analysis/revision-plans/revision-001.json",
                        "apply_plan_sha256": AUTHORING.sha256(apply_plan),
                        "final_previews": [{
                            "output_slide": 1,
                            "path": final_preview.relative_to(project).as_posix(),
                            "sha256": AUTHORING.sha256(final_preview),
                        }],
                    },
                )
                with mock.patch.object(
                    REVISION_RECEIPT.INTEGRITY,
                    "affected_font_results",
                    return_value=[],
                ):
                    REVISION_RECEIPT.issue(project)
                    execution = EXECUTION.validate_project(
                        project,
                        authoring_evidence=provenance,
                    )
                self.assertEqual(execution["status"], "passed", execution["failures"])

    def test_earlier_page_repair_reuses_unchanged_suffix_and_rebinds_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir()
            (project / "exports").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="revise-existing", slides=3)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"role": "cover"},
                            {"role": "content"},
                            {"role": "closing"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            first_gate = project / "analysis/page-authoring/P01.precomplete-quality.json"
            first_gate.parent.mkdir(parents=True)
            first_gate.write_text("{}\n", encoding="utf-8")

            for page in ("P01", "P02", "P03"):
                context = project / "analysis/page-context" / f"{page}.usage.json"
                scaffold = project / "analysis/layout-geometry" / f"{page}.scaffold.json"
                context.parent.mkdir(parents=True, exist_ok=True)
                scaffold.parent.mkdir(parents=True, exist_ok=True)
                context.write_text("{}\n", encoding="utf-8")
                scaffold.write_text("{}\n", encoding="utf-8")

            def financial(_project: Path, page: str, svg: Path) -> Path:
                report = (
                    _project
                    / "analysis/page-authoring"
                    / f"{page}.precomplete-financial-text.json"
                )
                AUTHORING.write_json(
                    report,
                    {
                        "schema": "catalyst.finance-text-integrity.v1",
                        "status": "passed",
                        "source": str(svg.resolve()),
                        "source_fingerprint": {
                            "file_count": 1,
                            "files": [
                                {"file": svg.name, "sha256": AUTHORING.sha256(svg)}
                            ],
                        },
                        "failures": [],
                    },
                )
                return report

            def geometry(_project: Path, page: str, _svg: Path) -> Path:
                report = (
                    _project
                    / "analysis/page-authoring"
                    / f"{page}.precomplete-geometry.json"
                )
                AUTHORING.write_json(report, {"status": "passed"})
                return report

            def quality(_project: Path, page: str, _svg: Path) -> Path:
                report = (
                    _project
                    / "analysis/page-authoring"
                    / f"{page}.precomplete-quality.json"
                )
                AUTHORING.write_json(
                    report,
                    {
                        "schema": AUTHORING.EVIDENCE.QUALITY_REPORT_SCHEMA,
                        "status": "passed",
                        "stage": "final",
                        "summary": {"errors": 0, "warnings": 0},
                        "source_fingerprint": {
                            "algorithm": "sha256",
                            "file_count": 1,
                            "files": [
                                {
                                    "file": _svg.name,
                                    "sha256": AUTHORING.sha256(_svg),
                                }
                            ],
                        },
                    },
                )
                return report

            def first_page_gate(_project: Path, number: int) -> Path | None:
                return first_gate if number > 1 else None

            original_p03 = b"<svg>page-three-original</svg>\n"
            with (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=financial,
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=quality,
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=geometry,
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_first_page_gate",
                    side_effect=first_page_gate,
                ),
            ):
                for page, payload in (
                    ("P01", b"<svg>page-one</svg>\n"),
                    ("P02", b"<svg>page-two</svg>\n"),
                    ("P03", original_p03),
                ):
                    self.assertEqual("opened", AUTHORING.begin(project, page)["status"])
                    svg = project / "svg_output" / f"{page}.svg"
                    svg.write_bytes(payload)
                    self.assertEqual("frozen", AUTHORING.freeze(project, page)["status"])
                    render = project / "analysis/renders" / f"{page}.png"
                    render.parent.mkdir(parents=True, exist_ok=True)
                    render.write_bytes(b"png-" + page.encode("ascii"))
                    AUTHORING.EXECUTION_JOURNAL.append_events(
                        project, page, [("render", render)]
                    )
                    self.assertEqual("reviewed", AUTHORING.review(project, page)["status"])
                    self.assertEqual("completed", AUTHORING.complete(project, page)["status"])

                failure = {
                    "kind": "page-native-conversion",
                    "page": "P02",
                    "svg_path": "svg_output/P02.svg",
                    "svg_sha256": AUTHORING.sha256(project / "svg_output/P02.svg"),
                    "reason": "unsupported visual SVG element",
                }
                export_receipt = project / "exports/current_export_receipt.json"
                export_receipt.parent.mkdir(parents=True, exist_ok=True)
                AUTHORING.write_json(
                    export_receipt,
                    {
                        "schema": "catalyst.pptx-export-receipt.v1",
                        "status": "failed",
                        "failure": failure,
                    },
                )
                closeout_report = project / "analysis/refinement_closeout_report.json"
                AUTHORING.write_json(
                    closeout_report,
                    {
                        "schema": REFINEMENT_CLOSEOUT.REPORT_SCHEMA,
                        "project": str(project),
                        "status": "failed",
                        "failure_scope": "deterministic-command",
                        "failed_step": "editable-pptx-export-and-postflight",
                        "trust": {"status": "passed", "failures": []},
                        "source_fingerprint": REFINEMENT_CLOSEOUT.content_tree_fingerprint(
                            REFINEMENT_CLOSEOUT.source_inputs(project)
                        ),
                        "repairable_page_failure": failure,
                    },
                )
                stage = CLOSEOUT_STAGE.CloseoutStage(
                    SimpleNamespace(
                        store=SimpleNamespace(
                            read_object=REFINEMENT_CLOSEOUT.read_object,
                        )
                    ),
                    SimpleNamespace(refinement_closeout=REFINEMENT_CLOSEOUT),
                )
                with mock.patch.object(
                    REFINEMENT_CLOSEOUT,
                    "authoring_trust_failures",
                    return_value=[],
                ):
                    repair_action = stage.repair_failed_input(
                        project,
                        "run-closeout",
                        {"kind": "run-closeout"},
                        "bound-failure",
                        "export failed",
                        SKILL_ROOT / "scripts/presentation_engine/ppt169.py",
                    )
                self.assertIsNotNone(repair_action)
                assert repair_action is not None
                self.assertEqual("user-approval", repair_action["boundary"])
                command = repair_action["decision_argv"]["repair"]
                with (
                    mock.patch.object(sys, "argv", command[1:]),
                    mock.patch("sys.stdout", new=io.StringIO()),
                ):
                    self.assertEqual(0, AUTHORING.main())
                reopened_lease = json.loads(
                    (project / "analysis/page-authoring/P02.lease.json").read_text(
                        encoding="utf-8"
                    )
                )
                self.assertEqual("active", reopened_lease["status"])
                self.assertTrue((project / "svg_output/P02.svg").is_file())
                self.assertFalse((project / "svg_output/P03.svg").exists())
                p03_history = (
                    project
                    / "analysis/page-authoring/history/P03/revision-001/original.svg"
                )
                self.assertEqual(original_p03, p03_history.read_bytes())
                self.assertFalse(
                    (project / "analysis/page-authoring/P03.receipt.json").exists()
                )
                p02_history = project / "analysis/page-authoring/history/P02/revision-001"
                self.assertTrue(
                    (
                        p02_history
                        / "invalidated-downstream/analysis/refinement_closeout_report.json"
                    ).is_file()
                )
                self.assertTrue(
                    (
                        p02_history
                        / "invalidated-downstream/exports/current_export_receipt.json"
                    ).is_file()
                )

                with mock.patch.object(
                    PROVENANCE.EVIDENCE,
                    "validate_quality_report_path",
                    return_value=({}, []),
                ):
                    pending = PROVENANCE.validate_project(project)
                self.assertEqual("failed", pending["status"])
                self.assertIn("page suffix repair is still active", pending["failures"])

                p02 = project / "svg_output/P02.svg"
                p02.write_bytes(b"<svg>page-two-fixed</svg>\n")
                self.assertEqual("frozen", AUTHORING.freeze(project, "P02")["status"])
                p02_render = project / "analysis/renders/P02.png"
                p02_render.write_bytes(b"png-P02-fixed")
                AUTHORING.EXECUTION_JOURNAL.append_events(
                    project, "P02", [("render", p02_render)]
                )
                self.assertEqual("reviewed", AUTHORING.review(project, "P02")["status"])
                self.assertEqual("completed", AUTHORING.complete(project, "P02")["status"])

                rebound = AUTHORING.rebind_unchanged_repair_suffix(project)
                self.assertEqual(["P03"], rebound)
                self.assertEqual(original_p03, (project / "svg_output/P03.svg").read_bytes())

                second_reopen = AUTHORING.reopen(
                    project,
                    "P01",
                    cascade=True,
                    repair_reason="a second export exposed an earlier visible defect",
                )
                self.assertEqual("reopened", second_reopen["status"])
                second_p03_history = (
                    project
                    / "analysis/page-authoring/history/P03/revision-002/"
                    "execution-events.json"
                )
                self.assertTrue(second_p03_history.is_file())
                second_p03_payload = json.loads(
                    second_p03_history.read_text(encoding="utf-8")
                )
                self.assertEqual(1, second_p03_payload["revision"])
                self.assertEqual(2, second_p03_payload["history_revision"])

                p01 = project / "svg_output/P01.svg"
                p01.write_bytes(b"<svg>page-one-fixed</svg>\n")
                self.assertEqual("frozen", AUTHORING.freeze(project, "P01")["status"])
                p01_render = project / "analysis/renders/P01.png"
                p01_render.write_bytes(b"png-P01-fixed")
                AUTHORING.EXECUTION_JOURNAL.append_events(
                    project, "P01", [("render", p01_render)]
                )
                self.assertEqual("reviewed", AUTHORING.review(project, "P01")["status"])
                self.assertEqual("completed", AUTHORING.complete(project, "P01")["status"])
                self.assertEqual(
                    ["P02", "P03"],
                    AUTHORING.rebind_unchanged_repair_suffix(project),
                )

            p02_receipt = json.loads(
                (project / "analysis/page-authoring/P02.receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            p03_receipt = json.loads(
                (project / "analysis/page-authoring/P03.receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("main-agent-repair", p02_receipt["author_mode"])
            self.assertNotEqual("main-agent-repair", p03_receipt["author_mode"])
            self.assertEqual(2, p02_receipt["revision"])
            self.assertEqual(1, p03_receipt["revision"])
            journal = json.loads(
                (project / "analysis/execution_journal.json").read_text(encoding="utf-8")
            )
            self.assertNotIn("active_repair", journal)
            self.assertEqual("completed", journal["last_repair"]["status"])
            with mock.patch.object(
                PROVENANCE.EVIDENCE,
                "validate_quality_report_path",
                return_value=({}, []),
            ):
                final = PROVENANCE.validate_project(project)
            self.assertEqual("passed", final["status"], final["failures"])

    def test_cascade_repair_requires_a_reason(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            with self.assertRaisesRegex(RuntimeError, "non-empty repair reason"):
                AUTHORING.reopen(Path(raw), "P01", cascade=True)

    def test_suffix_repair_rejects_a_non_tail_page_roster(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            events: list[dict[str, object]] = []
            for page in ("P01", "P02", "P03"):
                for stage in AUTHORING.EXECUTION_JOURNAL.ORDER:
                    artifact = project / "analysis/test-evidence" / f"{page}-{stage}.txt"
                    artifact.parent.mkdir(parents=True, exist_ok=True)
                    artifact.write_text(f"{page}-{stage}\n", encoding="utf-8")
                    events.append(
                        {
                            "page": page,
                            "stage": stage,
                            "artifact": str(artifact.relative_to(project)),
                            "sha256": AUTHORING.sha256(artifact),
                            "recorded_at_ns": len(events) + 1,
                        }
                    )
            AUTHORING.write_json(
                project / "analysis/execution_journal.json",
                {
                    "schema": "catalyst.serial-execution-journal.v2",
                    "recording_mode": "live",
                    "events": events,
                },
            )
            with self.assertRaisesRegex(RuntimeError, "completed tail"):
                AUTHORING.EXECUTION_JOURNAL.rewind_suffix(
                    project,
                    "P02",
                    [
                        {
                            "page": "P02",
                            "revision": 1,
                            "source_svg": (
                                "analysis/page-authoring/history/P02/"
                                "revision-001/original.svg"
                            ),
                            "source_svg_sha256": "0" * 64,
                        }
                    ],
                    "visible defect",
                )

    def test_restore_rejects_out_of_order_or_stale_archived_source(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            source = (
                project
                / "analysis/page-authoring/history/P03/revision-001/original.svg"
            )
            source.parent.mkdir(parents=True)
            source.write_text("<svg>original</svg>\n", encoding="utf-8")
            record = {
                "page": "P03",
                "previous_revision": 1,
                "source_svg": str(source.relative_to(project)),
                "source_svg_sha256": AUTHORING.sha256(source),
            }
            repair = {"status": "active", "reason": "visible defect"}
            with (
                mock.patch.object(
                    AUTHORING.EXECUTION_JOURNAL,
                    "repair_page_record",
                    return_value=record,
                ),
                mock.patch.object(
                    AUTHORING.EXECUTION_JOURNAL,
                    "active_repair",
                    return_value=repair,
                ),
                mock.patch.object(AUTHORING, "authored_pages", return_value=["P01.svg"]),
            ):
                with self.assertRaisesRegex(RuntimeError, "previous repair pages"):
                    AUTHORING.restore(project, "P03")

            source.write_text("<svg>changed</svg>\n", encoding="utf-8")
            with (
                mock.patch.object(
                    AUTHORING.EXECUTION_JOURNAL,
                    "repair_page_record",
                    return_value=record,
                ),
                mock.patch.object(
                    AUTHORING.EXECUTION_JOURNAL,
                    "active_repair",
                    return_value=repair,
                ),
            ):
                with self.assertRaisesRegex(RuntimeError, "archived repair source is invalid"):
                    AUTHORING.restore(project, "P03")

    def test_suffix_repair_can_resume_after_archive_commit_precedes_live_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            context = project / "analysis/page-context/P01.usage.json"
            scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
            context.parent.mkdir(parents=True)
            scaffold.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            scaffold.write_text("{}\n", encoding="utf-8")
            (project / "svg_output").mkdir()

            def gate_report(name: str) -> Path:
                path = project / "analysis/page-authoring" / f"P01.{name}.json"
                AUTHORING.write_json(path, {"status": "passed"})
                return path

            with (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=lambda *_args: gate_report(
                        "precomplete-financial-text"
                    ),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=lambda *_args: gate_report("precomplete-quality"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=lambda *_args: gate_report("precomplete-geometry"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_first_page_gate",
                    return_value=None,
                ),
            ):
                self.assertEqual("opened", AUTHORING.begin(project, "P01")["status"])
                svg = project / "svg_output/P01.svg"
                svg.write_bytes(b"<svg>page-one</svg>\n")
                self.assertEqual("frozen", AUTHORING.freeze(project, "P01")["status"])
                render = project / "analysis/renders/P01.png"
                render.parent.mkdir(parents=True, exist_ok=True)
                render.write_bytes(b"png-P01")
                AUTHORING.EXECUTION_JOURNAL.append_events(
                    project,
                    "P01",
                    [("render", render)],
                )
                self.assertEqual("reviewed", AUTHORING.review(project, "P01")["status"])
                self.assertEqual("completed", AUTHORING.complete(project, "P01")["status"])

                with mock.patch.object(
                    AUTHORING,
                    "_finalize_active_suffix_repair",
                    side_effect=OSError("injected post-commit interruption"),
                ):
                    with self.assertRaisesRegex(
                        OSError,
                        "injected post-commit interruption",
                    ):
                        AUTHORING.reopen(
                            project,
                            "P01",
                            cascade=True,
                            repair_reason="visible defect",
                        )

                repair = AUTHORING.EXECUTION_JOURNAL.active_repair(project)
                assert repair is not None
                source = (
                    project
                    / "analysis/page-authoring/history/P01/revision-001/original.svg"
                )
                self.assertTrue(source.is_file())
                self.assertEqual(b"<svg>page-one</svg>\n", source.read_bytes())

                resumed = AUTHORING.reopen(
                    project,
                    "P01",
                    cascade=True,
                    repair_reason="visible defect",
                )
                self.assertEqual("reopened", resumed["status"])
                self.assertEqual(2, resumed["revision"])
                lease = json.loads(
                    (project / "analysis/page-authoring/P01.lease.json").read_text(
                        encoding="utf-8"
                    )
                )
                self.assertEqual("active", lease["status"])
                self.assertEqual(2, lease["revision"])
                self.assertEqual(
                    "analysis/page-authoring/history/P01/revision-001/original.svg",
                    lease["repair_source"],
                )

    def test_handwritten_passed_review_cannot_sign_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            context = project / "analysis/page-context/P01.usage.json"
            scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
            context.parent.mkdir(parents=True)
            scaffold.parent.mkdir(parents=True)
            context.write_text("{}\n", encoding="utf-8")
            scaffold.write_text("{}\n", encoding="utf-8")
            (project / "svg_output").mkdir()

            financial = project / "analysis/page-authoring/P01.precomplete-financial-text.json"
            geometry = project / "analysis/page-authoring/P01.precomplete-geometry.json"
            with (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    return_value=financial,
                ),
                mock.patch.object(AUTHORING, "require_precomplete_quality", return_value=None),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    return_value=geometry,
                ),
            ):
                AUTHORING.begin(project, "P01")
                svg = project / "svg_output/P01.svg"
                svg.write_text("<svg>page</svg>\n", encoding="utf-8")
                financial.parent.mkdir(parents=True, exist_ok=True)
                financial.write_text('{"status":"passed"}\n', encoding="utf-8")
                geometry.write_text('{"status":"passed"}\n', encoding="utf-8")
                AUTHORING.freeze(project, "P01")

            render = project / "analysis/renders/P01.png"
            render.parent.mkdir(parents=True)
            render.write_bytes(b"png")
            AUTHORING.EXECUTION_JOURNAL.append_events(project, "P01", [("render", render)])
            handwritten = project / "analysis/page-authoring/P01.review.json"
            handwritten.write_text('{"status":"passed"}\n', encoding="utf-8")
            AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                "P01",
                [("review", handwritten)],
            )
            with self.assertRaisesRegex(RuntimeError, "generated by author-page review"):
                AUTHORING.complete(project, "P01")
            self.assertFalse((project / "analysis/page-authoring/P01.receipt.json").exists())

    def test_execution_journal_rejects_noncanonical_render_path(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            legacy = project / "rendered/P01.png"
            legacy.parent.mkdir()
            legacy.write_bytes(b"png")
            with self.assertRaisesRegex(RuntimeError, "analysis/renders/P01.png"):
                AUTHORING.EXECUTION_JOURNAL.append_events(
                    project,
                    "P01",
                    [("render", legacy)],
                )

    def test_execution_journal_allows_rendered_pages_to_queue_before_completion(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()

            def artifact(page: str, stage: str) -> Path:
                suffix = ".png" if stage == "render" else ".json"
                if stage == "render":
                    path = project / "analysis" / "renders" / f"{page}{suffix}"
                else:
                    path = (
                        project
                        / "analysis"
                        / "test-execution-evidence"
                        / f"{page}-{stage}{suffix}"
                    )
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(f"{page}-{stage}\n", encoding="utf-8")
                return path

            first = "P01"
            second = "P02"
            AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                first,
                [
                    (stage, artifact(first, stage))
                    for stage in ("context", "scaffold", "author", "render")
                ],
            )
            AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                second,
                [
                    (stage, artifact(second, stage))
                    for stage in ("context", "scaffold", "author", "render")
                ],
            )
            AUTHORING.EXECUTION_JOURNAL.append_events(
                project,
                first,
                [
                    (stage, artifact(first, stage))
                    for stage in ("review", "complete")
                ],
            )

            journal = AUTHORING.EXECUTION_JOURNAL.load_live_journal(project)
            self.assertEqual(
                list(AUTHORING.EXECUTION_JOURNAL.ORDER),
                [event["stage"] for event in journal["events"][:6]],
            )
            self.assertEqual(
                ["context", "scaffold", "author", "render"],
                [
                    event["stage"]
                    for event in AUTHORING.EXECUTION_JOURNAL.page_events(project, second)
                ],
            )

    def test_review_ready_pages_require_visual_decisions_in_page_order(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis/renders").mkdir(parents=True)
            for page in ("P02", "P03"):
                (project / "analysis/renders" / f"{page}.png").write_bytes(valid_png_bytes())
            state = {
                "pages": {
                    "P01": {"status": "completed"},
                    "P02": {"status": "review-ready"},
                    "P03": {"status": "review-ready"},
                },
                "candidates": {},
            }
            with mock.patch.object(
                AUTHORING_STAGE,
                "ENGINE_ENTRY",
                SCRIPT,
                create=True,
            ):
                action = AUTHORING_STAGE.sequential_main_action(project, state)
            assert isinstance(action, dict)
            self.assertEqual("review-authored-page", action["kind"])
            self.assertEqual("P02", action["page"])
            self.assertEqual(["decide", "--decision", "pass"], action["decision_argv"]["pass"][-3:])
            self.assertIn("review_surface", action)
            self.assertNotIn("completion_schema", action)

            state["pages"]["P02"]["status"] = "completed"
            with mock.patch.object(
                AUTHORING_STAGE,
                "ENGINE_ENTRY",
                SCRIPT,
                create=True,
            ):
                next_action = AUTHORING_STAGE.sequential_main_action(project, state)
            assert isinstance(next_action, dict)
            self.assertEqual("review-authored-page", next_action["kind"])
            self.assertEqual("P03", next_action["page"])

    def test_only_previously_reviewed_pages_complete_deterministically(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis/renders").mkdir(parents=True)
            (project / "analysis/renders/P02.png").write_bytes(valid_png_bytes())
            actions: dict[str, dict[str, object]] = {}
            for status in ("review-ready", "completion-pending"):
                state = {
                    "pages": {
                        "P01": {"status": "completed"},
                        "P02": {"status": status},
                    },
                    "candidates": {},
                }
                with mock.patch.object(
                    AUTHORING_STAGE,
                    "ENGINE_ENTRY",
                    SCRIPT,
                    create=True,
                ):
                    action = AUTHORING_STAGE.sequential_main_action(project, state)
                assert isinstance(action, dict)
                actions[status] = action
            self.assertEqual("review-authored-page", actions["review-ready"]["kind"])
            self.assertEqual([], actions["review-ready"]["argv"])
            self.assertEqual("complete-reviewed-page", actions["completion-pending"]["kind"])
            self.assertEqual(["decide", "--decision", "pass"], actions["completion-pending"]["argv"][-3:])
            self.assertTrue(actions["review-ready"]["read_paths"][0].endswith("P02.png"))
            self.assertTrue(
                actions["completion-pending"]["read_paths"][0].endswith("P02.review.json")
            )

    def test_authorized_resume_does_not_create_a_review_barrier(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            receipt_path = project / "analysis/workflow-control/deterministic_failure.json"
            receipt_path.parent.mkdir(parents=True)
            receipt = {
                "status": "terminal",
                "stage": "authoring",
                "action_kind": "complete-reviewed-page",
                "failure_fingerprint": "f" * 64,
            }
            receipt_path.write_text(json.dumps(receipt), encoding="utf-8")
            state = {
                "pages": {
                    "P01": {"status": "completed"},
                    "P02": {"status": "review-ready"},
                },
                "candidates": {},
            }
            with (
                mock.patch.object(
                    AUTHORING_STAGE,
                    "_require_resume_evidence",
                    return_value=state,
                ),
                mock.patch.object(
                    AUTHORING_STAGE,
                    "write_json",
                    AUTHORING.write_json,
                    create=True,
                ),
                mock.patch.object(
                    AUTHORING_STAGE,
                    "sha256",
                    AUTHORING.sha256,
                    create=True,
                ),
                mock.patch.object(
                    AUTHORING_STAGE,
                    "SCHEMA",
                    "catalyst.ppt-pro-authoring-workflow.v1",
                    create=True,
                ),
            ):
                result = AUTHORING_STAGE.authorize_deterministic_resume_state(
                    project,
                    "continue the verified project",
                    receipt_path,
                    receipt,
                )
            self.assertEqual("resume-authorized", result["status"])
            self.assertNotIn("recovery_review_barrier", state)

    def test_reconcile_migrates_a_legacy_recovery_review_barrier(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            state = {
                "pages": {"P01": {"status": "pending"}},
                "candidates": {},
                "recovery_review_barrier": {
                    "page": "P01",
                    "failure_fingerprint": "legacy",
                },
            }
            AUTHORING_STAGE.reconcile(project, state)
            self.assertNotIn("recovery_review_barrier", state)

    def test_review_cli_treats_reviewed_as_success(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            with (
                mock.patch.object(
                    AUTHORING.sys,
                    "argv",
                    ["page_authoring_state.py", raw, "P01", "review", "--json"],
                ),
                mock.patch.object(
                    AUTHORING,
                    "review",
                    return_value={
                        "status": "reviewed",
                        "page": "P01",
                        "review": "review.json",
                    },
                ),
                mock.patch("builtins.print"),
            ):
                self.assertEqual(0, AUTHORING.main())

    def test_submit_normalizes_p01_renders_and_review_decision_completes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis/page-context").mkdir(parents=True)
            (project / "analysis/layout-geometry").mkdir(parents=True)
            (project / "svg_output").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=1)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"slide_number": 1, "role": "content"}]}),
                encoding="utf-8",
            )
            (project / "analysis/page-context/P01.usage.json").write_text(
                "{}\n", encoding="utf-8"
            )
            self.write_starter_scaffold(project, "P01", role="content")
            self.assertEqual("opened", AUTHORING.begin(project, "P01")["status"])
            svg = project / "svg_output/P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">'
                '<text id="metric" x="100" y="120" font-size="28">$1,000</text>'
                '</svg>\n',
                encoding="utf-8",
            )

            def gate(name: str):
                def run(_project: Path, page: str, _svg: Path) -> Path:
                    report = _project / "analysis/page-authoring" / f"{page}.{name}.json"
                    AUTHORING.write_json(report, {"status": "passed"})
                    return report

                return run

            def render(_project: Path, page: str, *, backend: str) -> Path:
                self.assertEqual("engine", backend)
                output = _project / "analysis/renders" / f"{page}.png"
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(b"real-render-surface")
                return output

            with (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=gate("precomplete-financial-text"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=gate("precomplete-quality"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=gate("precomplete-geometry"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "render_current_page",
                    side_effect=render,
                ),
            ):
                submitted = AUTHORING.submit(
                    project,
                    "P01",
                    render_backend="engine",
                )

            self.assertEqual("review-ready", submitted["status"])
            self.assertIn("data-pptx-frame", svg.read_text(encoding="utf-8"))
            self.assertEqual(
                ["context", "scaffold", "author", "render"],
                [
                    event["stage"]
                    for event in AUTHORING.EXECUTION_JOURNAL.page_events(project, "P01")
                ],
            )

            completed = AUTHORING.review_decision(project, "P01", decision="pass")
            self.assertEqual("completed", completed["status"])

    def test_candidate_resubmit_preserves_model_repair_instead_of_recopying_source(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            candidate = project / "analysis/page-candidates/P02/candidate-a/P02.svg"
            candidate.parent.mkdir(parents=True)
            candidate.write_text("candidate original\n", encoding="utf-8")
            starter = project / "analysis/layout-geometry/P02.starter.svg"
            starter.parent.mkdir(parents=True)
            starter.write_text("compiler starter\n", encoding="utf-8")
            target = project / "svg_output/P02.svg"
            target.parent.mkdir(parents=True)
            target.write_text("model repaired page\n", encoding="utf-8")
            authoring = project / "analysis/page-authoring"
            authoring.mkdir(parents=True)
            record = {
                "path": str(candidate.relative_to(project)),
                "sha256": AUTHORING.sha256(candidate),
                "candidate_id": "candidate-a",
            }
            AUTHORING.write_json(
                authoring / "P02.lease.json",
                {
                    "schema": AUTHORING.LEASE_SCHEMA,
                    "page": "P02",
                    "status": "active",
                    "allowed_output": "svg_output/P02.svg",
                    "candidate_sources_at_begin": [record],
                    "mechanical_seed": str(starter.relative_to(project)),
                    "mechanical_seed_sha256": AUTHORING.sha256(starter),
                },
            )

            def stop_after_copy_check(
                _project: Path,
                _page: str,
                *,
                candidate_source: Path | None = None,
            ) -> dict[str, object]:
                self.assertEqual(candidate.resolve(), candidate_source)
                self.assertEqual("model repaired page\n", target.read_text(encoding="utf-8"))
                raise RuntimeError("stop after copy check")

            with (
                mock.patch.object(
                    AUTHORING,
                    "candidate_source_evidence",
                    return_value=record,
                ),
                mock.patch.object(
                    AUTHORING,
                    "repair_candidate_mechanical_metadata",
                    return_value=[],
                ),
                mock.patch.object(
                    AUTHORING,
                    "freeze",
                    side_effect=stop_after_copy_check,
                ),
                self.assertRaisesRegex(RuntimeError, "stop after copy check"),
            ):
                AUTHORING.submit(project, "P02", candidate_source=candidate)

    def test_validated_candidate_replaces_authoritative_starter_on_submit_and_retry(self) -> None:
        for scenario in ("first-submit", "lease-retry", "candidate-tampered"):
            with self.subTest(scenario=scenario):
                with tempfile.TemporaryDirectory() as raw:
                    project = Path(raw).resolve()
                    (project / "analysis/page-authoring").mkdir(parents=True)
                    (project / "svg_output").mkdir()
                    (project / "presentation_spec.json").write_text(
                        json.dumps(self.create_spec(route="direct-create", slides=3)),
                        encoding="utf-8",
                    )
                    (project / "deck_plan.json").write_text(
                        json.dumps(
                            {
                                "slides": [
                                    {"slide_number": 1, "role": "cover"},
                                    {"slide_number": 2, "role": "content"},
                                    {"slide_number": 3, "role": "closing"},
                                ]
                            }
                        ),
                        encoding="utf-8",
                    )
                    (project / "design_spec.md").write_text(
                        "# Design spec\n", encoding="utf-8"
                    )
                    (project / "spec_lock.md").write_text(
                        "# Spec lock\n", encoding="utf-8"
                    )
                    (project / "svg_output/P01.svg").write_text(
                        "<svg/>\n", encoding="utf-8"
                    )
                    p01_context = project / "analysis/page-context/P01.usage.json"
                    p01_context.parent.mkdir(parents=True)
                    p01_context.write_text("{}\n", encoding="utf-8")
                    p01_scaffold = project / "analysis/layout-geometry/P01.scaffold.json"
                    p01_scaffold.parent.mkdir(parents=True)
                    p01_scaffold.write_text("{}\n", encoding="utf-8")
                    p01_receipt = project / "analysis/page-authoring/P01.receipt.json"
                    p01_receipt.write_text(
                        '{"status":"completed"}\n', encoding="utf-8"
                    )
                    p01_render = project / "analysis/renders/P01.png"
                    p01_render.parent.mkdir(parents=True)
                    p01_render.write_bytes(b"rendered P01")
                    AUTHORING.EXECUTION_JOURNAL.append_events(
                        project,
                        "P01",
                        [
                            ("context", p01_context),
                            ("scaffold", p01_scaffold),
                            ("author", p01_receipt),
                            ("render", p01_render),
                        ],
                    )

                    starter = project / "analysis/layout-geometry/P02.authoritative-starter.svg"
                    starter.parent.mkdir(parents=True, exist_ok=True)
                    starter.write_text(
                        '<svg xmlns="http://www.w3.org/2000/svg" '
                        'data-catalyst-mechanical-shell="true"/>\n',
                        encoding="utf-8",
                    )

                    def prepare_inputs(argv: list[str], *, label: str) -> None:
                        if label != "prepare authoritative inputs for P02":
                            return
                        context = project / "analysis/page-context/P02.usage.json"
                        context.parent.mkdir(parents=True, exist_ok=True)
                        context.write_text("{}\n", encoding="utf-8")
                        AUTHORING.write_json(
                            project / "analysis/layout-geometry/P02.scaffold.json",
                            {
                                "starter_svg": {
                                    "path": starter.relative_to(project).as_posix(),
                                    "sha256": AUTHORING.sha256(starter),
                                }
                            },
                        )

                    with mock.patch.multiple(
                        AUTHORING_STAGE,
                        LAYOUT_DIVERSITY_SCRIPT=project / "fake-layout-diversity.py",
                        PAGE_SCAFFOLD_SCRIPT=project / "fake-page-scaffold.py",
                        compat_run_checked=prepare_inputs,
                        page_context_path=lambda root, page: (
                            root / "analysis/page-context" / f"{page}.usage.json"
                        ),
                        authoritative_scaffold_path=lambda root, page: (
                            root / "analysis/layout-geometry" / f"{page}.scaffold.json"
                        ),
                        create=True,
                    ):
                        prepared = AUTHORING_STAGE.prepare_authoritative_inputs(
                            project,
                            "P02",
                        )
                    self.assertEqual("authoritative", prepared["kind"])

                    candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
                    self.write_valid_candidate(candidate)
                    self.write_starter_scaffold(
                        project,
                        "P02",
                        role="content",
                        candidate=True,
                        title_shell=False,
                    )
                    candidate_hash = AUTHORING.sha256(candidate)
                    AUTHORING.write_json(
                        project / "analysis/workflow_state.json",
                        {
                            "candidates": {
                                "agent-a": {
                                    "page": "P02",
                                    "status": "ready",
                                    "output_path": candidate.relative_to(project).as_posix(),
                                    "candidate_source_sha256": candidate_hash,
                                }
                            }
                        },
                    )
                    with (
                        mock.patch.object(
                            AUTHORING,
                            "repair_candidate_mechanical_metadata",
                            return_value=[],
                        ),
                        mock.patch.object(
                            AUTHORING,
                            "run_svg_quality_check",
                            return_value=({"status": "passed", "failures": []}, []),
                        ),
                        mock.patch.object(
                            AUTHORING.GEOMETRY_GATE,
                            "validate_target",
                            return_value={"status": "passed", "failures": []},
                        ),
                        mock.patch.object(
                            AUTHORING.FINANCIAL_TEXT_GATE,
                            "validate",
                            return_value={"status": "passed", "failures": []},
                        ),
                    ):
                        _record, check = AUTHORING.check_candidate_source(
                            project,
                            "P02",
                            candidate,
                        )
                    self.assertEqual("passed", check["status"], check["failures"])

                    gate_patches = (
                        mock.patch.object(
                            AUTHORING,
                            "require_first_page_gate",
                            return_value=None,
                        ),
                    )
                    if scenario != "first-submit":
                        with gate_patches[0]:
                            AUTHORING.begin(project, "P02")
                        self.assertEqual(
                            starter.read_bytes(),
                            (project / "svg_output/P02.svg").read_bytes(),
                        )

                    target = project / "svg_output/P02.svg"
                    if scenario == "candidate-tampered":
                        candidate.write_text("tampered after candidate-ready\n", encoding="utf-8")
                        with self.assertRaisesRegex(
                            RuntimeError,
                            "candidate changed after workflow validation",
                        ):
                            AUTHORING.submit(
                                project,
                                "P02",
                                candidate_source=candidate,
                            )
                        self.assertEqual(starter.read_bytes(), target.read_bytes())
                        continue

                    def stop_after_candidate_import(
                        _project: Path,
                        _page: str,
                        *,
                        candidate_source: Path | None = None,
                    ) -> dict[str, object]:
                        self.assertEqual(candidate.resolve(), candidate_source)
                        self.assertEqual(candidate.read_bytes(), target.read_bytes())
                        raise RuntimeError("stop after candidate import")

                    with (
                        mock.patch.object(
                            AUTHORING,
                            "require_first_page_gate",
                            return_value=None,
                        ),
                        mock.patch.object(
                            AUTHORING,
                            "repair_candidate_mechanical_metadata",
                            return_value=[],
                        ),
                        mock.patch.object(
                            AUTHORING,
                            "freeze",
                            side_effect=stop_after_candidate_import,
                        ),
                        self.assertRaisesRegex(
                            RuntimeError,
                            "stop after candidate import",
                        ),
                    ):
                        AUTHORING.submit(
                            project,
                            "P02",
                            candidate_source=candidate,
                        )

    def test_equivalent_amount_survives_candidate_authoring_and_real_closeout(self) -> None:
        self.test_unmeasured_density_allows_three_page_lifecycle_and_real_closeout(equivalent=True)

    def test_unknown_equivalence_survives_candidate_authoring_and_real_closeout(self) -> None:
        self.test_unmeasured_density_allows_three_page_lifecycle_and_real_closeout(equivalent=True, unknown=True)

    def test_unmeasured_density_allows_three_page_lifecycle_and_real_closeout(self, *, equivalent: bool = False, unknown: bool = False) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            spec = self.create_spec(route="direct-create", slides=3)
            spec["information_density"] = "finance-dense"
            AUTHORING.write_json(project / "presentation_spec.json", spec)
            AUTHORING.write_json(project / "deck_plan.json", {"slides": [
                {"slide_number": index, "role": "cover" if index == 1 else "content",
                 "content_surface": {"numeric_anchors": [{"fact_ids": ["F001"]}]} if equivalent and index == 2 else {},
                 "density_budget": {"effective_body_chars_hard_min": 1,
                                    "effective_body_chars_target_min": 1,
                                    "effective_body_chars_target_max": 1000}}
                for index in range(1, 4)
            ]})
            if equivalent:
                AUTHORING.write_json(project / "facts.json", {"facts": [{
                    "id": "F001", "status": "verified", "claim": "2026年规模432.84亿元人民币",
                    "value": 43284, "unit": "百万元人民币", "period": "2026",
                }]})
                AUTHORING.write_json(project / "evidence_map.json", {"mappings": [{"fact_id": "F001"}]})
            (project / "spec_lock.md").write_text(
                "# Spec lock\n\n## canvas\n- viewBox: 0 0 1280 720\n\n"
                "## colors\n- bg: #FFFFFF\n- primary: #17365D\n- text: #111111\n\n"
                "## typography\n- font_family: Arial\n- title_family: Arial\n"
                "- body_family: Arial\n- title: 36\n- body: 20\n\n"
                "## pptx_structure\n- mode: flat\n", encoding="utf-8",
            )
            for page in ("P01", "P02", "P03"):
                AUTHORING.write_json(project / f"analysis/page-context/{page}.usage.json", {})
                role = "cover" if page == "P01" else "content"
                self.write_starter_scaffold(project, page, role=role)
                if page != "P01":
                    self.write_starter_scaffold(project, page, role=role, candidate=True, title_shell=False)
                if page == "P01":
                    AUTHORING.begin(project, page)
                    svg = project / f"svg_output/{page}.svg"
                else:
                    svg = project / f"analysis/page-candidates/{page}/diagnostic-e2e/{page}.svg"
                self.write_valid_candidate(svg, role=role)
                content = svg.read_text(encoding="utf-8").replace(
                    ' data-layout-content-box="70,80,1140,600"', ""
                ).replace('</svg>', '<text x="100" y="230" fill="#FFFFFF">Readable page content</text></svg>')
                if equivalent and page == "P02":
                    content = content.replace('<svg ', '<svg data-layout-content-box="70,80,1140,600" ', 1).replace(
                        '</svg>', '<text x="100" y="300" fill="#FFFFFF" data-density-fact-id="F001">2026年规模432.84亿元人民币</text></svg>')
                    if unknown:
                        content = content.replace("432.84亿元人民币", "432.84 custom-units")
                svg.write_text(content, encoding="utf-8")
                if page != "P01":
                    _, check = AUTHORING.check_candidate_source(project, page, svg)
                    self.assertEqual("passed", check["status"])
                    if page == "P02":
                        self.assertEqual("passed" if equivalent and not unknown else "blocked", check["density"]["status"])
                submitted = AUTHORING.submit(
                    project, page, render_backend="engine",
                    **({"candidate_source": svg} if page != "P01" else {}),
                )
                self.assertEqual("review-ready", submitted["status"])
                self.assertEqual("completed", AUTHORING.review_decision(project, page, decision="pass")["status"])
                if page == "P02":
                    density = json.loads((project / "analysis/page-authoring/P02.precomplete-density.json").read_text())
                    self.assertEqual("passed" if equivalent and not unknown else "blocked", density["status"])
                    if unknown:
                        self.assertEqual([], density["failures"])
                        self.assertIn("numeric-anchor-equivalence-uncheckable", [item["id"] for item in density["blockers"]])
                    # The per-page bound diagnostic survives; the old global
                    # density gate must not be required by P03 or provenance.
                    self.assertFalse((project / "analysis/content_density_first_content_report.json").exists())
            self.assertEqual([], PROVENANCE.authoring_trust_failures(project))
            if not equivalent:
                diagnostic = next(item for item in REFINEMENT_CLOSEOUT.authoring_diagnostics(project)
                                  if item.get("id") == "density-measurement-unavailable")
                self.assertEqual("blocked", diagnostic["assessment_status"])
            output = project / "exports/diagnostic-e2e.pptx"
            log = io.StringIO()
            with mock.patch.object(sys, "argv", ["closeout", str(project), "--output", str(output)]), mock.patch("sys.stdout", log):
                code = REFINEMENT_CLOSEOUT.main()
            self.assertEqual(0, code, log.getvalue())
            with zipfile.ZipFile(output) as package:
                self.assertEqual(3, len([name for name in package.namelist()
                                        if name.startswith("ppt/slides/slide") and name.endswith(".xml")]))
            report = json.loads((project / "analysis/refinement_closeout_report.json").read_text())
            self.assertEqual("completed-with-warnings", report["status"])
            self.assertEqual([], report["release_errors"])
            self.assertTrue(REFINEMENT_CLOSEOUT.report_is_fresh(project, report))
            self.assertFalse((project / "analysis/workflow-control/deterministic_failure.json").exists())
            stage = CLOSEOUT_STAGE.CloseoutStage(
                SimpleNamespace(store=SimpleNamespace(
                    read_object=REFINEMENT_CLOSEOUT.read_object,
                    sha256=AUTHORING.sha256,
                )),
                SimpleNamespace(authoring=AUTHORING, refinement_closeout=REFINEMENT_CLOSEOUT,
                                engine_entry=SKILL_ROOT / "scripts/presentation_engine/ppt169.py"),
            )
            delivery = stage.action_contract(project, {"main_action": stage.main_action(project)})
            self.assertEqual("deliver-completed-pptx", delivery["kind"])
            self.assertEqual("completed-with-warnings", delivery["delivery_status"])

    def test_svglib_compatibility_diagnostics_preserve_source_and_respect_text_inheritance(self) -> None:
        cases = [
            ('<svg><text>A&B</text></svg>', 'SVG XML'),
            ('<svg font-family="Arial"><text font-family="Kaiti SC">中文</text></svg>', None),
            ('<svg font-family="Arial"><text><tspan font-family="Kaiti SC">中文</tspan></text></svg>', None),
            ('<svg style="font-family:Arial"><text>中文</text></svg>', 'Arial-first'),
            ('<svg><defs><linearGradient id="g"/></defs><rect fill="url(#g)" opacity="0.5"/></svg>', 'gradient'),
            ('<svg><defs><radialGradient id="g"/></defs><rect style="fill:url(#g)"/></svg>', 'gradient'),
            ('<svg><defs><linearGradient id="unused"/></defs><rect fill="#123456" opacity="100%"/></svg>', None),
        ]
        with tempfile.TemporaryDirectory() as raw, mock.patch.dict(AUTHORING.svg_rendering_issues.__globals__, {"PNG_RENDERER": "svglib"}):
            svg = Path(raw) / "P01.svg"
            for source, expected in cases:
                with self.subTest(source=source):
                    svg.write_text(source)
                    issues = AUTHORING.svg_rendering_issues(svg)
                    self.assertEqual(source, svg.read_text())
                    if expected is None:
                        self.assertEqual([], issues)
                    else:
                        self.assertIn(expected, '; '.join(issues))

    def test_fixed_two_page_lifecycle_e2e_uses_real_gates_and_render(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            for directory in (
                "analysis/page-context",
                "analysis/layout-geometry",
                "svg_output",
            ):
                (project / directory).mkdir(parents=True, exist_ok=True)
            spec = self.create_spec(route="direct-create", slides=2)
            (project / "presentation_spec.json").write_text(
                json.dumps(spec), encoding="utf-8"
            )
            (project / "spec_lock.md").write_text(
                "# Spec lock\n\n"
                "## canvas\n- viewBox: 0 0 1280 720\n\n"
                "## colors\n- bg: #FFFFFF\n- primary: #17365D\n"
                "- accent: #4F81BD\n- text: #111111\n\n"
                "## typography\n- font_family: Arial\n- title_family: Arial\n"
                "- body_family: Arial\n- title: 36\n- body: 20\n\n"
                "## pptx_structure\n- mode: flat\n",
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover"},
                            {"slide_number": 2, "role": "content"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            for page in ("P01", "P02"):
                (project / f"analysis/page-context/{page}.usage.json").write_text(
                    "{}\n", encoding="utf-8"
                )
                role = "cover" if page == "P01" else "content"
                self.write_starter_scaffold(project, page, role=role)
                if page == "P02":
                    self.write_starter_scaffold(
                        project,
                        page,
                        role=role,
                        candidate=True,
                        title_shell=False,
                    )

            AUTHORING.begin(project, "P01")
            self.write_valid_candidate(project / "svg_output/P01.svg", role="cover")
            # Reproduce a legacy frozen attempt whose renderer never produced a PNG.
            AUTHORING.freeze(project, "P01")
            with mock.patch.object(AUTHORING, "render_current_page", side_effect=RuntimeError("cannot render P01: backend failed")):
                with self.assertRaisesRegex(RuntimeError, "cannot render P01"):
                    AUTHORING.submit(project, "P01", render_backend="engine")
            svg = project / "svg_output/P01.svg"
            frozen = svg.read_bytes()
            svg.write_bytes(frozen + b"<!-- unbound edit -->")
            with self.assertRaisesRegex(RuntimeError, "unreviewed frozen evidence"):
                AUTHORING.reopen(project, "P01", repair_reason="Repair optional decoration")
            self.assertFalse((project / "analysis/page-authoring/history/P01").exists())
            svg.write_bytes(frozen)
            reopened = AUTHORING.reopen(project, "P01", repair_reason="Repair optional decoration")
            self.assertEqual(2, reopened["revision"])
            self.assertEqual(["context", "scaffold"], [e["stage"] for e in AUTHORING.EXECUTION_JOURNAL.page_events(project, "P01")])
            self.assertEqual(frozen, (Path(reopened["history"]).parent / "original.svg").read_bytes())
            self.write_valid_candidate(svg, role="cover")
            p01 = AUTHORING.submit(project, "P01", render_backend="engine")
            # Compatibility repair consumed revision 2; a visible defect must still
            # reopen rather than become an automatically accepted repair-cap warning.
            repaired = AUTHORING.review_decision(project, "P01", decision="repair", repair_reason="Visible title clipping requires correction")
            self.assertEqual(3, repaired["revision"])
            self.assertFalse((project / "analysis/page-authoring/P01.receipt.json").exists())
            self.write_valid_candidate(svg, role="cover")
            p01 = AUTHORING.submit(project, "P01", render_backend="engine")
            self.assertEqual("review-ready", p01["status"])
            self.assertEqual(
                "completed",
                AUTHORING.review_decision(project, "P01", decision="pass")["status"],
            )

            candidate = project / "analysis/page-candidates/P02/fixed-e2e/P02.svg"
            self.write_valid_candidate(candidate)
            _, check = AUTHORING.check_candidate_source(project, "P02", candidate)
            self.assertEqual("passed", check["status"], check["failures"])
            p02 = AUTHORING.submit(
                project,
                "P02",
                candidate_source=candidate,
                render_backend="engine",
            )
            self.assertEqual("review-ready", p02["status"])
            self.assertEqual(
                "completed",
                AUTHORING.review_decision(project, "P02", decision="pass")["status"],
            )

            self.assertTrue((project / "analysis/renders/P01.png").is_file())
            self.assertTrue((project / "analysis/renders/P02.png").is_file())
            manifest = json.loads(
                (project / "analysis/renders/manifest.json").read_text(encoding="utf-8")
            )
            self.assertEqual(["P01.svg", "P02.svg"], sorted(manifest["pages"]))
            for page in ("P01", "P02"):
                self.assertTrue(
                    (project / f"analysis/page-authoring/{page}.receipt.json").is_file()
                )
                self.assertEqual(
                    list(AUTHORING.EXECUTION_JOURNAL.ORDER),
                    [
                        event["stage"]
                        for event in AUTHORING.EXECUTION_JOURNAL.page_events(project, page)
                    ],
                )
            timing = AUTHORING.WORKFLOW_TIMING.load(project, "create")
            authoring_stage = next(
                item for item in timing["stages"] if item["stage"] == "authoring"
            )
            self.assertEqual("completed", authoring_stage["status"])
            self.assertTrue(
                (project / "analysis/page-authoring/P01.receipt.json").is_file()
            )
            self.assertEqual(
                ["context", "scaffold", "author", "render", "review", "complete"],
                [
                    event["stage"]
                    for event in AUTHORING.EXECUTION_JOURNAL.page_events(project, "P01")
                ],
            )

            repeated = AUTHORING.review_decision(project, "P01", decision="pass")
            self.assertEqual("completed", repeated["status"])
            self.assertTrue(repeated["existing"])

    def test_review_repair_reopens_same_page_with_bound_reason_and_can_resubmit(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "analysis/page-context").mkdir(parents=True)
            (project / "analysis/layout-geometry").mkdir(parents=True)
            (project / "svg_output").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=1)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps({"slides": [{"slide_number": 1, "role": "content"}]}),
                encoding="utf-8",
            )
            (project / "analysis/page-context/P01.usage.json").write_text(
                "{}\n", encoding="utf-8"
            )
            self.write_starter_scaffold(project, "P01", role="content")
            AUTHORING.begin(project, "P01")
            svg = project / "svg_output/P01.svg"
            self.write_valid_candidate(svg)

            def gate(name: str):
                def run(_project: Path, page: str, _svg: Path) -> Path:
                    report = _project / "analysis/page-authoring" / f"{page}.{name}.json"
                    AUTHORING.write_json(report, {"status": "passed"})
                    return report

                return run

            def render(_project: Path, page: str, *, backend: str) -> Path:
                output = _project / "analysis/renders" / f"{page}.png"
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(f"render-{page}-{backend}".encode())
                return output

            gates = (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=gate("precomplete-financial-text"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=gate("precomplete-quality"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=gate("precomplete-geometry"),
                ),
                mock.patch.object(AUTHORING, "render_current_page", side_effect=render),
            )
            with gates[0], gates[1], gates[2], gates[3]:
                AUTHORING.submit(project, "P01", render_backend="engine")

            repaired = AUTHORING.review_decision(
                project,
                "P01",
                decision="repair",
                repair_reason="标题与核心指标间距过小，需要扩大视觉层级",
            )
            self.assertEqual("reopened", repaired["status"])
            self.assertEqual(2, repaired["revision"])
            lease = json.loads(
                (project / "analysis/page-authoring/P01.lease.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("active", lease["status"])
            self.assertEqual(
                "标题与核心指标间距过小，需要扩大视觉层级",
                lease["repair_reason"],
            )
            self.assertTrue((project / lease["repair_source"]).is_file())
            self.assertEqual(
                ["context", "scaffold"],
                [
                    event["stage"]
                    for event in AUTHORING.EXECUTION_JOURNAL.page_events(project, "P01")
                ],
            )

            with gates[0], gates[1], gates[2], gates[3]:
                resubmitted = AUTHORING.submit(project, "P01", render_backend="engine")
            self.assertEqual("review-ready", resubmitted["status"])
            self.assertEqual(
                "completed",
                AUTHORING.review_decision(project, "P01", decision="pass")["status"],
            )

    def test_second_visual_hard_repair_is_not_automatically_passed(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            (project / "svg_output").mkdir()
            (project / "svg_output/P01.svg").write_text("<svg/>")
            authoring_dir = project / "analysis/page-authoring"
            authoring_dir.mkdir(parents=True)
            (authoring_dir / "P01.lease.json").write_text(
                json.dumps(
                    {
                        "schema": AUTHORING.LEASE_SCHEMA,
                        "page": "P01",
                        "status": "frozen",
                        "revision": 2,
                    }
                ),
                encoding="utf-8",
            )
            events = [
                {"stage": stage}
                for stage in ("context", "scaffold", "author", "render")
            ]
            with (
                mock.patch.object(
                    AUTHORING.EXECUTION_JOURNAL,
                    "page_events",
                    return_value=events,
                ),
                mock.patch.object(AUTHORING.EXECUTION_JOURNAL, "append_events"),
                mock.patch.object(AUTHORING, "reopen", return_value={"status": "reopened", "revision": 3}) as reopen,
                mock.patch.object(AUTHORING, "review") as review,
                mock.patch.object(
                    AUTHORING,
                    "complete",
                    return_value={"status": "completed", "page": "P01"},
                ) as complete,
            ):
                result = AUTHORING.review_decision(
                    project,
                    "P01",
                    decision="repair",
                    repair_reason="导出预览仍有连接线穿过核心节点文字",
                )

            self.assertEqual("reopened", result["status"])
            self.assertEqual(3, result["revision"])
            self.assertEqual("repair", result["decision"])
            review.assert_not_called()
            complete.assert_not_called()
            reopen.assert_called_once_with(project, "P01", repair_reason="导出预览仍有连接线穿过核心节点文字")
            self.assertFalse((authoring_dir / "P01.repair-cap.json").exists())


    def test_execution_fidelity_does_not_rejudge_authoring_density(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            for directory in (
                "svg_output",
                "analysis/page-authoring",
                "analysis/renders",
                "analysis/page-context",
                "analysis/layout-geometry",
            ):
                (project / directory).mkdir(parents=True, exist_ok=True)
            fact_ids = [f"F{index:03d}" for index in range(1, 9)]
            AUTHORING.write_json(
                project / "presentation_spec.json",
                {"information_density": "finance-dense"},
            )
            AUTHORING.write_json(
                project / "deck_plan.json",
                {
                    "slides": [
                        {
                            "slide_number": 1,
                            "role": "content",
                            "density_budget": {
                                "effective_body_chars_hard_min": 400,
                                "effective_body_chars_target_min": 550,
                                "effective_body_chars_target_max": 750,
                                "quantitative_facts_min": 8,
                                "quantitative_fact_ids": fact_ids,
                            },
                        }
                    ]
                },
            )
            AUTHORING.write_json(
                project / "facts.json",
                {"facts": [{"id": item, "status": "verified"} for item in fact_ids]},
            )
            AUTHORING.write_json(
                project / "evidence_map.json",
                {"mappings": [{"fact_id": item} for item in fact_ids]},
            )
            svg = project / "svg_output/P01.svg"
            svg.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-layout-content-box="0 0 1000 700">'
                f'<g data-density-fact-id="{" ".join(fact_ids)}">'
                f'<text x="10" y="20">{"甲" * 399}</text>'
                "</g></svg>",
                encoding="utf-8",
            )
            recomputed = CONTENT_DENSITY.validate_project(project)
            self.assertEqual("passed", recomputed["status"])
            self.assertTrue(
                any(
                    "below configured review floor 400" in warning["message"]
                    for warning in recomputed["warnings"]
                )
            )
            AUTHORING.write_json(
                project / "analysis/content_density_first_content_report.json",
                {
                    **recomputed,
                    "status": "failed",
                    "failures": ["density was already adjudicated during authoring"],
                },
            )
            AUTHORING.write_json(
                project / "analysis/scale_readiness_report.json",
                {"status": "passed"},
            )
            render = project / "analysis/renders/P01.png"
            render.write_bytes(b"png")
            AUTHORING.write_json(
                project / "analysis/visible_acceptance_report.json",
                {
                    "schema": "catalyst.visible-acceptance.v1",
                    "status": "passed",
                    "font_substitutions": [],
                    "unresolved_warnings": [],
                    "pages": [
                        {
                            "page": "P01",
                            "density_status": "passed",
                            "font_status": "passed",
                            "craft_status": "passed",
                            "language_naturalness_status": "passed",
                            "render_path": str(render.relative_to(project)),
                            "render_sha256": AUTHORING.sha256(render),
                        }
                    ],
                },
            )
            artifacts = {
                "context": project / "analysis/page-context/P01.usage.json",
                "scaffold": project / "analysis/layout-geometry/P01.scaffold.json",
                "author": project / "analysis/page-authoring/P01.freeze.r002.json",
                "render": render,
                "review": project / "analysis/page-authoring/P01.review.json",
                "complete": project / "analysis/page-authoring/P01.receipt.json",
            }
            for stage, path in artifacts.items():
                if stage != "render":
                    path.write_text("{}\n", encoding="utf-8")
            AUTHORING.write_json(
                project / "analysis/execution_journal.json",
                {
                    "schema": "catalyst.serial-execution-journal.v2",
                    "recording_mode": "live",
                    "events": [
                        {
                            "page": "P01",
                            "stage": stage,
                            "artifact": str(path.relative_to(project)),
                            "sha256": AUTHORING.sha256(path),
                        }
                        for stage, path in artifacts.items()
                    ],
                },
            )

            report = EXECUTION.validate_project(
                project,
                authoring_evidence={"status": "passed", "failures": []},
            )

            self.assertEqual("passed", report["status"], report["failures"])
            self.assertNotIn("first_content_density", report)
            self.assertNotIn(
                "first_content_density", report["source_fingerprints"]
            )

    def test_validated_p02_candidate_submits_into_formal_lifecycle_without_manual_copy(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw).resolve()
            for directory in (
                "analysis/page-context",
                "analysis/layout-geometry",
                "svg_output",
            ):
                (project / directory).mkdir(parents=True, exist_ok=True)
            (project / "presentation_spec.json").write_text(
                json.dumps(self.create_spec(route="direct-create", slides=2)),
                encoding="utf-8",
            )
            (project / "deck_plan.json").write_text(
                json.dumps(
                    {
                        "slides": [
                            {"slide_number": 1, "role": "cover"},
                            {"slide_number": 2, "role": "content"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            for page in ("P01", "P02"):
                (project / f"analysis/page-context/{page}.usage.json").write_text(
                    "{}\n", encoding="utf-8"
                )
                role = "cover" if page == "P01" else "content"
                self.write_starter_scaffold(project, page, role=role)
                if page == "P02":
                    self.write_starter_scaffold(
                        project,
                        page,
                        role=role,
                        candidate=True,
                        title_shell=False,
                    )

            def gate(name: str):
                def run(_project: Path, page: str, _svg: Path) -> Path:
                    report = _project / "analysis/page-authoring" / f"{page}.{name}.json"
                    AUTHORING.write_json(report, {"status": "passed"})
                    return report

                return run

            def render(_project: Path, page: str, *, backend: str) -> Path:
                output = _project / "analysis/renders" / f"{page}.png"
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(f"render-{page}-{backend}".encode())
                return output

            gate_patches = (
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_financial_text",
                    side_effect=gate("precomplete-financial-text"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_quality",
                    side_effect=gate("precomplete-quality"),
                ),
                mock.patch.object(
                    AUTHORING,
                    "require_precomplete_geometry",
                    side_effect=gate("precomplete-geometry"),
                ),
                mock.patch.object(AUTHORING, "render_current_page", side_effect=render),
            )
            AUTHORING.begin(project, "P01")
            self.write_valid_candidate(project / "svg_output/P01.svg")
            with gate_patches[0], gate_patches[1], gate_patches[2], gate_patches[3]:
                AUTHORING.submit(project, "P01", render_backend="engine")
            AUTHORING.review_decision(project, "P01", decision="pass")

            candidate = project / "analysis/page-candidates/P02/agent-a/P02.svg"
            self.write_valid_candidate(candidate)
            with (
                mock.patch.object(
                    AUTHORING,
                    "run_svg_quality_check",
                    return_value=({"status": "passed"}, []),
                ),
                mock.patch.object(
                    AUTHORING.GEOMETRY_GATE,
                    "validate_target",
                    return_value={"status": "passed", "failures": []},
                ),
                mock.patch.object(
                    AUTHORING.FINANCIAL_TEXT_GATE,
                    "validate",
                    return_value={"status": "passed", "failures": []},
                ),
            ):
                _, candidate_check = AUTHORING.check_candidate_source(
                    project, "P02", candidate
                )
            self.assertEqual("passed", candidate_check["status"])

            with (
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
                gate_patches[0],
                gate_patches[1],
                gate_patches[2],
                gate_patches[3],
            ):
                submitted = AUTHORING.submit(
                    project,
                    "P02",
                    candidate_source=candidate,
                    render_backend="engine",
                )
            self.assertEqual("review-ready", submitted["status"])
            freeze = json.loads(
                (project / "analysis/page-authoring/P02.freeze.r001.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                "analysis/page-candidates/P02/agent-a/P02.svg",
                freeze["candidate_source"],
            )
            self.assertTrue((project / "svg_output/P02.svg").is_file())
            with (
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
            ):
                completed = AUTHORING.review_decision(
                    project, "P02", decision="pass"
                )
            self.assertEqual("completed", completed["status"])

            reopened = AUTHORING.reopen(
                project,
                "P02",
                repair_reason="实际导出截图显示箭头兼容异常",
            )
            self.assertEqual("reopened", reopened["status"])
            repair_lease = json.loads(
                (project / "analysis/page-authoring/P02.lease.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual([], repair_lease["candidate_sources_at_begin"])
            archived_lease = json.loads(
                (
                    project
                    / "analysis/page-authoring/history/P02/revision-001/lease.json"
                ).read_text(encoding="utf-8")
            )
            self.assertTrue(archived_lease["candidate_sources_at_begin"])

            self.write_valid_candidate(project / "svg_output/P02.svg")
            with (
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
                gate_patches[0],
                gate_patches[1],
                gate_patches[2],
                gate_patches[3],
            ):
                resubmitted = AUTHORING.submit(
                    project,
                    "P02",
                    render_backend="engine",
                )
            self.assertEqual("review-ready", resubmitted["status"])
            with (
                mock.patch.object(AUTHORING, "require_first_page_gate", return_value=None),
            ):
                repaired = AUTHORING.review_decision(
                    project,
                    "P02",
                    decision="pass",
                )
            self.assertEqual("completed", repaired["status"])
            repair_receipt = json.loads(
                (project / "analysis/page-authoring/P02.receipt.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("main-agent-repair", repair_receipt["author_mode"])
            repair_freeze = json.loads(
                (project / "analysis/page-authoring/P02.freeze.r002.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                [],
                PROVENANCE.candidate_roster_failures(
                    page="P02",
                    candidate_required=True,
                    author_mode="main-agent-repair",
                    lease=repair_lease,
                    freeze=repair_freeze,
                    receipt=repair_receipt,
                ),
            )


if __name__ == "__main__":
    unittest.main()
