#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies deterministic
SVG ordering and must not own product runtime, protocol, storage, or content.
"""

from __future__ import annotations

import importlib.util
import re
import sys
import tempfile
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[3]
ENGINE_ROOT = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "presentation_engine"
)
sys.path.insert(0, str(ENGINE_ROOT))

from slide_roster import (  # noqa: E402
    canonical_slide_number,
    discover_slide_svgs,
    slide_artifact_sort_key,
)
from svg_to_pptx.pptx_package.discovery import find_svg_files  # noqa: E402


ENGINE_ENTRY = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "scripts"
    / "render"
    / "catalyst_ppt_engine.py"
)
ENGINE_SPEC = importlib.util.spec_from_file_location(
    "ppt_pro_slide_roster_engine_tested",
    ENGINE_ENTRY,
)
assert ENGINE_SPEC is not None and ENGINE_SPEC.loader is not None
ENGINE = importlib.util.module_from_spec(ENGINE_SPEC)
ENGINE_SPEC.loader.exec_module(ENGINE)


class SlideRosterTests(unittest.TestCase):
    def test_canonical_slide_number_accepts_two_or_more_canonical_digits(self) -> None:
        self.assertEqual(1, canonical_slide_number("P01"))
        self.assertEqual(99, canonical_slide_number("P99"))
        self.assertEqual(100, canonical_slide_number("P100"))
        self.assertEqual(101, canonical_slide_number("P101"))
        self.assertEqual(200, canonical_slide_number("P200"))
        self.assertEqual(1000, canonical_slide_number("P1000"))

    def test_canonical_slide_number_rejects_noncanonical_keys(self) -> None:
        for page in ("P00", "P1", "P010", "Q100", "p100", "P-1", "P"):
            with self.subTest(page=page):
                with self.assertRaises(ValueError):
                    canonical_slide_number(page)

    def test_slide_artifact_sort_key_orders_page_artifacts_numerically(self) -> None:
        artifacts = [
            Path("P200.usage.json"),
            Path("P101.png"),
            Path("P100.repair-cap.json"),
            Path("P99.svg"),
        ]

        self.assertEqual(
            ["P99.svg", "P100.repair-cap.json", "P101.png", "P200.usage.json"],
            [path.name for path in sorted(artifacts, key=slide_artifact_sort_key)],
        )

    def test_command_manifest_matches_canonical_slide_number_contract(self) -> None:
        pattern = ENGINE.COMMAND_CONTRACTS["page-scaffold"]["page_pattern"]
        self.assertIsInstance(pattern, str)
        for page in ("P01", "P09", "P10", "P99", "P100", "P200", "P1000"):
            with self.subTest(page=page, expected="accepted"):
                self.assertIsNotNone(re.fullmatch(pattern, page))
                self.assertGreater(canonical_slide_number(page), 0)
        for page in ("P00", "P1", "P010", "Q100", "p100", "P-1", "P"):
            with self.subTest(page=page, expected="rejected"):
                self.assertIsNone(re.fullmatch(pattern, page))
                with self.assertRaises(ValueError):
                    canonical_slide_number(page)

    def test_numeric_segments_define_slide_order(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            directory = Path(temporary_directory)
            for name in ("10.svg", "2.svg", "1.svg", "02.svg", "notes.txt"):
                (directory / name).touch()

            self.assertEqual(
                ["1.svg", "02.svg", "2.svg", "10.svg"],
                [path.name for path in discover_slide_svgs(directory)],
            )

    def test_export_discovery_keeps_100_plus_pages_numeric(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            project = Path(temporary_directory)
            svg_output = project / "svg_output"
            svg_output.mkdir()
            for page_number in range(105, 0, -1):
                (svg_output / f"P{page_number}.svg").touch()

            svg_files, directory_name = find_svg_files(project)

            self.assertEqual("svg_output", directory_name)
            self.assertEqual(
                [f"P{page_number}.svg" for page_number in range(1, 106)],
                [path.name for path in svg_files],
            )


if __name__ == "__main__":
    unittest.main()
