#!/usr/bin/env python3
"""
Boundary: source-only private Skill regression test. It verifies deterministic
OPC relationship validation and must not own product runtime, protocols,
storage, presentation content, or model behavior.
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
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

from svg_to_pptx.pptx_package.builder import (  # noqa: E402
    _canonical_opc_part_path,
    _solid_background_xml_from_shape,
    _verify_internal_rels_targets,
)


REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
PML_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
DML_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def relationship_xml(*relationships: str, namespace: str = REL_NS) -> str:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<Relationships xmlns="{namespace}">'
        + "".join(relationships)
        + "</Relationships>"
    )


def relationship(
    *,
    rel_id: str = "rId1",
    rel_type: str = "urn:test",
    target: str = "ppt/presentation.xml",
    target_mode: str | None = None,
) -> str:
    mode = f' TargetMode="{target_mode}"' if target_mode else ""
    return (
        f'<Relationship Id="{rel_id}" Type="{rel_type}" '
        f'Target="{target}"{mode}/>'
    )


class OpcValidationTests(unittest.TestCase):
    def test_template_background_accepts_subpixel_canvas_quantization(self) -> None:
        shape = ET.fromstring(
            f'''<p:sp xmlns:p="{PML_NS}" xmlns:a="{DML_NS}">
  <p:spPr>
    <a:xfrm><a:off x="0" y="0"/><a:ext cx="10689590" cy="7562850"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    <a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>
    <a:ln><a:noFill/></a:ln>
  </p:spPr>
</p:sp>'''
        )

        background = _solid_background_xml_from_shape(
            shape,
            (10688320, 7562850),
        )

        self.assertIsNotNone(background)
        self.assertIn("<p:bg", str(background))

    def test_template_background_rejects_geometry_outside_half_pixel(self) -> None:
        shape = ET.fromstring(
            f'''<p:sp xmlns:p="{PML_NS}" xmlns:a="{DML_NS}">
  <p:spPr>
    <a:xfrm><a:off x="0" y="0"/><a:ext cx="10693100" cy="7562850"/></a:xfrm>
    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
    <a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>
    <a:ln><a:noFill/></a:ln>
  </p:spPr>
</p:sp>'''
        )

        self.assertIsNone(
            _solid_background_xml_from_shape(shape, (10688320, 7562850))
        )

    def test_valid_internal_and_external_relationships_pass(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            package = Path(temporary_directory)
            (package / "_rels").mkdir()
            (package / "ppt").mkdir()
            (package / "ppt" / "presentation.xml").touch()
            (package / "_rels" / ".rels").write_text(
                relationship_xml(
                    relationship(),
                    relationship(
                        rel_id="rId2",
                        rel_type="urn:external",
                        target="https://example.com/resource",
                        target_mode="External",
                    ),
                ),
                encoding="utf-8",
            )

            self.assertEqual([], _verify_internal_rels_targets(package))

    def test_relationship_contract_failures_are_reported(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            package = Path(temporary_directory)
            (package / "_rels").mkdir()
            (package / "ppt").mkdir()
            (package / "ppt" / "presentation.xml").touch()
            (package / "_rels" / ".rels").write_text(
                relationship_xml(
                    relationship(),
                    relationship(rel_type="", target="missing.xml"),
                    relationship(
                        rel_id="rId3",
                        target_mode="Sideways",
                    ),
                ),
                encoding="utf-8",
            )

            problems = _verify_internal_rels_targets(package)

            self.assertTrue(
                any("duplicate relationship Id 'rId1'" in item for item in problems)
            )
            self.assertTrue(
                any("missing relationship Type" in item for item in problems)
            )
            self.assertTrue(any("missing.xml" in item for item in problems))
            self.assertTrue(
                any("invalid TargetMode 'Sideways'" in item for item in problems)
            )

    def test_invalid_namespace_and_child_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            package = Path(temporary_directory)
            (package / "_rels").mkdir()
            (package / "_rels" / ".rels").write_text(
                relationship_xml(namespace="urn:wrong"),
                encoding="utf-8",
            )
            problems = _verify_internal_rels_targets(package)
            self.assertTrue(
                any("invalid Relationships namespace" in item for item in problems)
            )

            (package / "_rels" / ".rels").write_text(
                relationship_xml('<Unexpected Id="rId1"/>'),
                encoding="utf-8",
            )
            problems = _verify_internal_rels_targets(package)
            self.assertTrue(
                any("invalid relationships child" in item for item in problems)
            )

    def test_part_name_canonicalization_rejects_unsafe_equivalents(self) -> None:
        self.assertEqual(
            "ppt/slides/slide1.xml",
            _canonical_opc_part_path("PPT/Slides/slide1.xml"),
        )
        self.assertIsNone(_canonical_opc_part_path("ppt/%2Fslides.xml"))
        self.assertIsNone(_canonical_opc_part_path("ppt/slides.xml?query"))
        self.assertIsNone(_canonical_opc_part_path("ppt/slides.xml#fragment"))
        self.assertIsNone(_canonical_opc_part_path("../ppt/slides.xml"))


if __name__ == "__main__":
    unittest.main()
