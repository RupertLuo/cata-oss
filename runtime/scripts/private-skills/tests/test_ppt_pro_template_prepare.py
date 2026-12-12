#!/usr/bin/env python3
"""Boundary: source-only deterministic PPT template preparation tests."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
from xml.etree import ElementTree as ET


REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = (
    REPO_ROOT
    / "skills/catalyst-ppt-pro/scripts/presentation_engine/template_prepare.py"
)
SPEC = importlib.util.spec_from_file_location("catalyst_template_prepare", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

MIRROR_SCRIPT = (
    REPO_ROOT
    / "skills/catalyst-ppt-pro/scripts/presentation_engine/mirror_template_materialize.py"
)
sys.path.insert(0, str(MIRROR_SCRIPT.parent))
MIRROR_SPEC = importlib.util.spec_from_file_location(
    "catalyst_mirror_template_materialize", MIRROR_SCRIPT
)
assert MIRROR_SPEC is not None and MIRROR_SPEC.loader is not None
MIRROR = importlib.util.module_from_spec(MIRROR_SPEC)
sys.modules[MIRROR_SPEC.name] = MIRROR
MIRROR_SPEC.loader.exec_module(MIRROR)

from svg_to_pptx.pptx_package.template_structure import (  # noqa: E402
    TemplateElementSpec,
    TemplateSlideSpec,
    template_placeholder_bindings,
)


class TemplatePrepareTests(unittest.TestCase):
    def test_materializers_treat_windows_drive_paths_as_local_assets(self) -> None:
        reference = r"C:\deck assets\image%20hero.png?cache=1#preview"
        decoded = r"C:\deck assets\image hero.png"

        module = MIRROR
        resolved = object()
        path_value = mock.Mock()
        path_value.resolve.return_value = resolved
        path_factory = mock.Mock(return_value=path_value)
        base_path = Path("unused")
        with (
            mock.patch.object(module, "Path", path_factory),
            mock.patch.object(module.os, "name", "nt"),
        ):
            result = module._local_asset_path(reference, base_path)

        self.assertIs(resolved, result)
        path_factory.assert_called_once_with(decoded)
        path_value.resolve.assert_called_once_with()

    def test_layout_definition_is_a_canonical_prototype_without_source_slide(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw) / "project"
            (project / "template_source/import").mkdir(parents=True)
            (project / "templates").mkdir()
            source = project / "template_source/source.pptx"
            source.write_bytes(b"pptx")
            (project / "template_source/import/native_structure.json").write_text(
                "{}\n", encoding="utf-8"
            )
            (project / "templates/template_execution_manifest.json").write_text(
                json.dumps(
                    {
                        "templates": [
                            {
                                "prototype": "layout_layout-1.svg",
                                "page_type": "layout-definition",
                                "master": "master-1",
                                "layout": "layout-1",
                            }
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            manifest = MODULE.build_canonical_manifest(project, source)

            self.assertEqual(
                [
                    {
                        "id": "layout_layout-1",
                        "kind": "layout-definition",
                        "prototype": "../templates/layout_layout-1.svg",
                        "page_type": "layout-definition",
                        "master": "master-1",
                        "layout": "layout-1",
                    }
                ],
                manifest["prototypes"],
            )

    def test_missing_placeholder_idx_is_scoped_by_semantic_role(self) -> None:
        layout = {
            "key": "layout-1",
            "placeholders": [
                {
                    "shapeId": "title-1",
                    "type": "title",
                    "geometry": {"x": 1, "y": 1, "width": 10, "height": 2},
                },
                {
                    "shapeId": "body-1",
                    "type": "body",
                    "geometry": {"x": 1, "y": 4, "width": 10, "height": 5},
                },
            ],
        }

        plans = MIRROR._slot_plans(
            layout,
            ET.Element("svg"),
            [],
            {},
            {"key": "master-1", "placeholders": []},
            ET.Element("svg"),
        )

        self.assertEqual(["title", "body"], [plan.semantic_role for plan in plans])
        self.assertEqual([None, None], [plan.idx for plan in plans])

    def test_repeated_body_placeholders_without_idx_keep_layout_order(self) -> None:
        layout = {
            "key": "layout-1",
            "placeholders": [
                {
                    "shapeId": "body-left",
                    "type": "body",
                    "geometry": {"x": 1, "y": 1, "width": 4, "height": 5},
                },
                {
                    "shapeId": "body-right",
                    "type": "body",
                    "geometry": {"x": 6, "y": 1, "width": 4, "height": 5},
                },
            ],
        }

        plans = MIRROR._slot_plans(
            layout,
            ET.Element("svg"),
            [],
            {},
            {"key": "master-1", "placeholders": []},
            ET.Element("svg"),
        )

        self.assertEqual(["body-left", "body-right"], [plan.shape_id for plan in plans])

    def test_duplicate_placeholder_identity_is_still_rejected(self) -> None:
        layout = {
            "key": "layout-1",
            "placeholders": [
                {
                    "shapeId": "body-1",
                    "type": "body",
                    "idx": 2,
                    "geometry": {"x": 1, "y": 1, "width": 10, "height": 2},
                },
                {
                    "shapeId": "body-2",
                    "type": "body",
                    "idx": 2,
                    "geometry": {"x": 1, "y": 4, "width": 10, "height": 5},
                },
            ],
        }

        with self.assertRaisesRegex(
            MIRROR.MirrorMaterializationError,
            "duplicate effective placeholder identities",
        ):
            MIRROR._slot_plans(
                layout,
                ET.Element("svg"),
                [],
                {},
                {"key": "master-1", "placeholders": []},
                ET.Element("svg"),
            )

    def test_missing_placeholder_idx_skips_later_explicit_idx(self) -> None:
        spec = TemplateSlideSpec(
            slide_num=1,
            svg_path=Path("layout.svg"),
            master_key="master-1",
            master_name="Master",
            layout_key="layout-1",
            layout_name="Layout",
            layout_show_master_shapes=True,
            slide_show_inherited_shapes=True,
            elements=(
                TemplateElementSpec(
                    element_id="title",
                    order=1,
                    tag="g",
                    placeholder="title",
                ),
                TemplateElementSpec(
                    element_id="body",
                    order=2,
                    tag="g",
                    placeholder="body",
                ),
                TemplateElementSpec(
                    element_id="date",
                    order=3,
                    tag="g",
                    placeholder="date",
                    placeholder_idx=1,
                ),
            ),
        )

        bindings = template_placeholder_bindings(spec)

        self.assertEqual([None, 2, 1], [item.assigned_idx for item in bindings])

    def test_fixed_atom_ids_separate_source_refs_from_anonymous_order(self) -> None:
        root = ET.Element("svg")
        referenced = ET.SubElement(
            root,
            "path",
            {MIRROR.SOURCE_REF_ATTRIBUTE: "layout:2", "d": "M 0 0 L 1 1"},
        )
        anonymous = ET.SubElement(root, "path", {"d": "M 1 1 L 2 2"})
        self.assertIsNotNone(referenced)
        self.assertIsNotNone(anonymous)

        atoms = MIRROR._fixed_atoms(root, scope="layout", key="layout-1")

        ids = [item.get("id") for item in atoms]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertIn("layout-layout-1-ref-2-1", ids)
        self.assertIn("layout-layout-1-node-2-1", ids)

    def test_canonical_manifest_uses_project_root_relative_paths(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw) / "project"
            (project / "template_source/import").mkdir(parents=True)
            (project / "templates").mkdir()
            source = project / "template_source/source.pptx"
            source.write_bytes(b"pptx")
            (project / "template_source/import/native_structure.json").write_text(
                "{}\n", encoding="utf-8"
            )
            (project / "templates/template_execution_manifest.json").write_text(
                json.dumps(
                    {
                        "templates": [
                            {
                                "prototype": "001_cover.svg",
                                "page_type": "cover",
                                "master": "master-1",
                                "layout": "layout-1",
                            },
                            {
                                "prototype": "layout_layout-1.svg",
                                "page_type": "layout-definition",
                            },
                        ]
                    }
                )
                + "\n",
                encoding="utf-8",
            )

            manifest = MODULE.build_canonical_manifest(project, source)

            self.assertEqual("import", manifest["import_workspace"])
            self.assertEqual("import/native_structure.json", manifest["native_structure"])
            self.assertEqual("..", manifest["structured_workspace"])
            self.assertEqual(
                "../templates/template_execution_manifest.json",
                manifest["template_execution_manifest"],
            )
            self.assertEqual(1, manifest["prototypes"][0]["source_slide"])
            self.assertEqual("001_cover", manifest["prototypes"][0]["id"])

    def test_prepare_failure_removes_only_new_files(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            project = root / "project"
            project.mkdir()
            preserved = project / "preserved.txt"
            preserved.write_text("keep\n", encoding="utf-8")
            uploaded = root / "source.pptx"
            uploaded.write_bytes(b"pptx")

            with mock.patch.object(
                MODULE,
                "run_step",
                side_effect=RuntimeError("forced import failure"),
            ):
                with self.assertRaisesRegex(RuntimeError, "forced import failure"):
                    MODULE.prepare(project, uploaded)

            self.assertEqual("keep\n", preserved.read_text(encoding="utf-8"))
            self.assertFalse((project / "template_source/source.pptx").exists())


if __name__ == "__main__":
    unittest.main()
