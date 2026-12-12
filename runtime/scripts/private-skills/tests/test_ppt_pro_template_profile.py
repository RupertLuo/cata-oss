#!/usr/bin/env python3
# Boundary: deterministic PPT Pro template-profile and recovery tests; owns no product runtime state.
"""Boundary: deterministic PPT Pro template profile and recovery tests."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
ORIGINAL_SYS_PATH = list(sys.path)
sys.path.insert(0, str(SKILL_ROOT))
sys.path.insert(0, str(SKILL_ROOT / "scripts" / "presentation_engine"))


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


try:
    PROFILE = load_module(
        "catalyst_test_template_profile",
        SKILL_ROOT / "scripts/presentation_engine/template_profile_contract.py",
    )
    WORKFLOW = load_module(
        "catalyst_test_template_profile_workflow",
        SKILL_ROOT / "scripts/author/workflow_control.py",
    )
    AUTHORING = load_module(
        "catalyst_test_template_profile_authoring",
        SKILL_ROOT / "scripts/author/page_authoring_state.py",
    )
finally:
    sys.path[:] = ORIGINAL_SYS_PATH


WHITE_SHA = "86273ccc0a2497ce439671835a9bb01f6bd4c67cc96d4b4eec2d815c50a019f9"


class TemplateProfileTests(unittest.TestCase):
    def make_project(
        self,
        root: Path,
        *,
        source_sha: str = WHITE_SHA,
        template_id: str = "builtin-white-light-v1",
        kind: str = "builtin",
    ) -> Path:
        project = root / "task" / "deck_ppt169_20260810"
        (project / "analysis").mkdir(parents=True)
        (project / "template_source/import").mkdir(parents=True)
        (project / "templates").mkdir()
        (project.parent / "ppt-pro-inputs").mkdir()
        (project.parent / "ppt-pro-inputs/manifest.json").write_text(
            json.dumps(
                {
                    "inputs": [
                        {
                            "role": "template",
                            "relativePath": "ppt-pro-inputs/template.pptx",
                            "sha256": source_sha,
                            "templateIdentity": {
                                "templateId": template_id,
                                "kind": kind,
                            },
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        (project / "template_source/template_manifest.json").write_text(
            json.dumps(
                {
                    "schema": "catalyst.template-source-manifest.v1",
                    "source_pptx_sha256": source_sha,
                    "prototypes": [
                        {
                            "id": "001_cover",
                            "kind": "source-slide",
                            "page_type": "cover",
                            "source_slide": 1,
                            "master": "master-1",
                            "layout": "layout-1",
                        },
                        {
                            "id": "layout_layout-1",
                            "kind": "layout-definition",
                            "page_type": "layout-definition",
                            "master": "master-1",
                            "layout": "layout-1",
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        (project / "template_source/import/native_structure.json").write_text(
            json.dumps(
                {
                    "schema": "ppt-master.native-structure.v1",
                    "slideSize": {"width_px": 1280, "height_px": 720},
                    "strategy": {"preservationEligible": True},
                    "masters": [
                        {
                            "key": "master-1",
                            "name": "Master",
                            "theme": {"colors": {"accent1": "#173A32"}},
                            "layoutKeys": ["layout-1"],
                        }
                    ],
                    "layouts": [
                        {
                            "key": "layout-1",
                            "name": "Content",
                            "masterKey": "master-1",
                            "placeholders": [
                                {"semanticRole": "title"},
                                {"semanticRole": "body"},
                            ],
                        }
                    ],
                    "slides": [
                        {
                            "index": 1,
                            "pageType": "cover",
                            "masterKey": "master-1",
                            "layoutKey": "layout-1",
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        return project

    def personal_completion(self) -> dict[str, object]:
        return {
            "template_name": "Personal Finance",
            "summary": "A concise institutional finance template.",
            "mode": "dark",
            "colors": {
                "background": "#10211C",
                "primary": "#F1F4F2",
                "accent": "#D9773F",
                "text": "#FFFFFF",
            },
            "title_font": "Arial",
            "body_font": "Arial",
            "layout_guidance": ["Preserve the native layout safe areas."],
            "preserve_rules": ["Preserve Master and Layout identity."],
            "avoid_rules": ["Do not retain example business content."],
        }

    def test_core_identified_builtin_installs_reviewed_profile_without_model(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(Path(raw))

            result = PROFILE.prepare_profile(project)

            self.assertEqual("completed-from-builtin-profile", result["status"])
            self.assertEqual([], PROFILE.profile_issues(project))
            profile = json.loads(
                (project / "analysis/template_brand_profile.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("workbench-core", profile["template_identity"]["authority"])
            self.assertIn("Catalyst White Light", (project / "templates/design_spec.md").read_text(encoding="utf-8"))

    def test_personal_template_requires_one_bounded_completion(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(
                Path(raw),
                source_sha="a" * 64,
                template_id="personal-aaaaaaaa",
                kind="personal",
            )

            prepared = PROFILE.prepare_profile(project)
            self.assertEqual("awaiting-model-completion", prepared["status"])
            self.assertTrue(PROFILE.profile_issues(project))

            PROFILE.compile_profile(project, self.personal_completion())
            self.assertEqual([], PROFILE.profile_issues(project))

    def test_stale_profile_input_cannot_be_washed_into_a_current_profile(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(
                Path(raw),
                source_sha="a" * 64,
                template_id="personal-aaaaaaaa",
                kind="personal",
            )
            PROFILE.prepare_profile(project)
            native_path = project / "template_source/import/native_structure.json"
            native = json.loads(native_path.read_text(encoding="utf-8"))
            native["layouts"][0]["name"] = "Changed after issue"
            native_path.write_text(json.dumps(native) + "\n", encoding="utf-8")

            self.assertFalse(PROFILE.profile_input_is_current(project))
            with self.assertRaisesRegex(ValueError, "profile input is stale"):
                PROFILE.compile_profile(project, self.personal_completion())
            self.assertFalse(
                (project / "analysis/template_brand_profile.json").exists()
            )
            self.assertFalse((project / "templates/design_spec.md").exists())

    def test_template_profile_completion_is_fingerprint_bound(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(
                Path(raw),
                source_sha="a" * 64,
                template_id="personal-aaaaaaaa",
                kind="personal",
            )
            PROFILE.prepare_profile(project)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "brand-recompose",
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            action = WORKFLOW.advance(project)["action"]
            fingerprint = action["semantic_action_fingerprint"]
            self.assertEqual("complete-template-profile", action["kind"])

            native_path = project / "template_source/import/native_structure.json"
            native = json.loads(native_path.read_text(encoding="utf-8"))
            native["strategy"] = {"preservationEligible": False}
            native_path.write_text(json.dumps(native) + "\n", encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "stale semantic action"):
                WORKFLOW.complete_template_profile(
                    project,
                    self.personal_completion(),
                    action_fingerprint=fingerprint,
                )

    def test_profile_frontmatter_quotes_and_flattens_model_text(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(
                Path(raw),
                source_sha="a" * 64,
                template_id="personal-aaaaaaaa",
                kind="personal",
            )
            PROFILE.prepare_profile(project)
            completion = self.personal_completion()
            completion["template_name"] = "Finance: Q1\nInjected heading"
            completion["summary"] = "Growth: Q1\n---\ninjected"

            PROFILE.compile_profile(project, completion)

            design_spec = (project / "templates/design_spec.md").read_text(
                encoding="utf-8"
            )
            self.assertEqual(2, design_spec.splitlines().count("---"))
            self.assertIn('summary: "Growth: Q1 --- injected"', design_spec)
            self.assertIn("# Finance: Q1 Injected heading", design_spec)

    def test_profile_is_stale_when_generated_design_spec_changes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = self.make_project(Path(raw))
            PROFILE.prepare_profile(project)
            with (project / "templates/design_spec.md").open("a", encoding="utf-8") as stream:
                stream.write("drift\n")

            self.assertIn(
                "template design spec is stale for template brand profile",
                PROFILE.profile_issues(project),
            )

    def test_stale_precomplete_report_does_not_create_repair_state(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            svg = project / "svg_output/P01.svg"
            svg.parent.mkdir(parents=True)
            svg.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>\n', encoding="utf-8")
            report = project / "analysis/page-authoring/P01.precomplete-quality.json"
            report.parent.mkdir(parents=True)
            report.write_text(
                json.dumps(
                    {
                        "schema": "ppt-master.svg-quality-report.v1",
                        "summary": {"errors": 1},
                        "categories": {"blocking": {"count": 1, "issues": []}},
                        "source_fingerprint": {
                            "files": [{"file": "P01.svg", "sha256": WORKFLOW.sha256(svg)}]
                        },
                    }
                ),
                encoding="utf-8",
            )

            with self.assertRaisesRegex(RuntimeError, "first-page diagnostic is stale"):
                AUTHORING.require_first_page_gate(project, 2)
            WORKFLOW.write_json(
                project / "analysis/page-authoring/P01.lease.json",
                {
                    "schema": WORKFLOW.AUTHORING.LEASE_SCHEMA,
                    "page": "P01",
                    "status": "active",
                    "candidate_sources_at_begin": [],
                },
            )
            action = WORKFLOW.active_authoring_action(project, "P01")
            self.assertEqual("submit-authored-page", action["kind"])
            self.assertFalse(
                (
                    project
                    / "analysis/page-authoring/P01.precomplete-quality-budget.json"
                ).exists()
            )

    def test_authoring_begin_preseeds_selected_native_prototype(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            for path in (
                project / "analysis/page-context",
                project / "analysis/layout-geometry",
                project / "analysis/page-authoring",
                project / "templates",
                project / "svg_output",
            ):
                path.mkdir(parents=True, exist_ok=True)
            (project / "analysis/page-context/P01.usage.json").write_text("{}\n", encoding="utf-8")
            (project / "analysis/layout-geometry/P01.scaffold.json").write_text("{}\n", encoding="utf-8")
            prototype = project / "templates/layout_layout-1.svg"
            prototype.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" data-pptx-master="master-1" data-pptx-layout="layout-1"/>\n',
                encoding="utf-8",
            )
            (project / "analysis/template_inheritance_plan.json").write_text(
                json.dumps(
                    {
                        "pages": [
                            {
                                "page": "P01",
                                "materialized_prototype": "layout_layout-1",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )

            result = AUTHORING.begin(project, "P01")

            self.assertEqual("opened", result["status"])
            seeded = project / "svg_output/P01.svg"
            self.assertEqual(prototype.read_bytes(), seeded.read_bytes())
            lease = json.loads(
                (project / "analysis/page-authoring/P01.lease.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("templates/layout_layout-1.svg", lease["prototype_seed"])
            self.assertEqual(AUTHORING.sha256(seeded), lease["prototype_seed_sha256"])

    def test_authoring_begin_preseeds_flat_mechanical_shell(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            for path in (
                project / "analysis/page-context",
                project / "analysis/layout-geometry",
                project / "analysis/page-authoring",
                project / "svg_output",
            ):
                path.mkdir(parents=True, exist_ok=True)
            (project / "analysis/page-context/P01.usage.json").write_text(
                "{}\n", encoding="utf-8"
            )
            starter = project / "analysis/layout-geometry/P01.starter.svg"
            starter.write_text(
                '<svg xmlns="http://www.w3.org/2000/svg" '
                'data-catalyst-mechanical-shell="true"/>\n',
                encoding="utf-8",
            )
            (project / "analysis/layout-geometry/P01.scaffold.json").write_text(
                json.dumps(
                    {
                        "starter_svg": {
                            "path": "analysis/layout-geometry/P01.starter.svg",
                            "sha256": AUTHORING.sha256(starter),
                        }
                    }
                ),
                encoding="utf-8",
            )

            result = AUTHORING.begin(project, "P01")

            self.assertEqual("opened", result["status"])
            seeded = project / "svg_output/P01.svg"
            self.assertEqual(starter.read_bytes(), seeded.read_bytes())
            lease = json.loads(
                (project / "analysis/page-authoring/P01.lease.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertIsNone(lease["prototype_seed"])
            self.assertEqual(
                "analysis/layout-geometry/P01.starter.svg",
                lease["mechanical_seed"],
            )
            self.assertEqual(AUTHORING.sha256(seeded), lease["mechanical_seed_sha256"])


if __name__ == "__main__":
    unittest.main()
