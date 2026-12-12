#!/usr/bin/env python3
"""
Boundary: source-only private Skill contract regression test. It keeps the PPT
Pro context coverage examples aligned with the deterministic gate and must not
own research, product runtime, UI, storage, or presentation authoring.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

from jsonschema import Draft202012Validator


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
CONTRACT_PATH = SKILL_ROOT / "references" / "context-orchestration.md"
GATE_PATH = SKILL_ROOT / "scripts" / "validate" / "context_package_gate.py"
SCALE_GATE_PATH = SKILL_ROOT / "scripts" / "validate" / "scale_readiness_gate.py"
SELECTOR_PATH = SKILL_ROOT / "scripts" / "plan" / "select_context_route.py"
CATALOG_PATH = SKILL_ROOT / "assets" / "templates" / "context-route-catalog.json"
ENGINE_ROOT = SKILL_ROOT / "scripts" / "presentation_engine"
sys.path.insert(0, str(ENGINE_ROOT))

from project_manager import (  # noqa: E402
    ProjectManager,
    compile_semantic_slide,
    context_gap_types,
    context_package_contract_template,
    create_contract_template,
    planning_completion_schema,
    semantic_topic_gaps,
    sha256_file,
    validate_project_artifacts,
)
import project_manager as PROJECT_MANAGER  # noqa: E402
import project_specs  # noqa: E402
import context_contract as CONTEXT_AUTHORITY  # noqa: E402
from planning_contract import (  # noqa: E402
    _compact_fact_index as compact_planning_fact_index,
    _fact_index as planning_fact_index,
    _normalized_numbers as planning_normalized_numbers,
    canonical_planning_contract,
    effective_evidence_projection,
    ensure_planning_execution_contract,
    planning_completion_schema as canonical_planning_completion_schema,
    planning_slide_patch_schema,
    planning_semantic_input_issues,
    slide_evidence_binding_issues,
)
from scripts.validate.typography_contract import default_east_asian_font  # noqa: E402


def load_gate_module():
    spec = importlib.util.spec_from_file_location("ppt_pro_context_package_gate", GATE_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load context package gate: {GATE_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_scale_gate_module():
    spec = importlib.util.spec_from_file_location(
        "ppt_pro_scale_readiness_gate", SCALE_GATE_PATH
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load scale readiness gate: {SCALE_GATE_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_selector_module():
    spec = importlib.util.spec_from_file_location("ppt_pro_context_route_selector", SELECTOR_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load context route selector: {SELECTOR_PATH}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def route_inputs(workflow_route: str, gap_types: list[str]) -> tuple[dict, dict, dict]:
    spec = {
        "workflow_route": workflow_route,
        "material_policy": {"external_research": "required"},
    }
    topics = []
    gaps = []
    questions = []
    for index, gap_type in enumerate(gap_types, start=1):
        topic_id = f"T{index:02d}"
        gap_id = f"G{index:02d}"
        topics.append({"topic_id": topic_id, "topic": gap_type, "criticality": "critical"})
        gaps.append(
            {
                "gap_id": gap_id,
                "topic_id": topic_id,
                "gap_type": gap_type,
                "criticality": "critical",
                "status": "open",
                "source_scope": "public-research",
                "objective": f"resolve {gap_type}",
            }
        )
        questions.append(
            {
                "question_id": f"Q{index:02d}",
                "gap_id": gap_id,
                "question": f"research {gap_type}",
                "completion_criteria": ["one verified answer"],
                "requested_outputs": ["facts", "evidence"],
            }
        )
    assessment = {
        "schema_version": 1,
        "material_inventory": [],
        "required_topics": topics,
        "gaps": gaps,
    }
    research_plan = {"schema_version": 1, "questions": questions}
    return spec, assessment, research_plan


def json_blocks_after_heading(markdown: str, heading: str) -> list[object]:
    section = markdown.split(heading, 1)
    if len(section) != 2:
        raise AssertionError(f"missing heading: {heading}")
    next_heading = re.split(r"\n### ", section[1], maxsplit=1)[0]
    return [
        json.loads(block)
        for block in re.findall(r"```json\s*(.*?)\s*```", next_heading, flags=re.DOTALL)
    ]


def planning_slide_schema(schema: dict, page: str) -> dict:
    reference = schema["properties"]["slides"]["properties"][page]["$ref"]
    return schema["$defs"][reference.rsplit("/", 1)[-1]]


class ContextContractTests(unittest.TestCase):
    @staticmethod
    def write_context_conversion_fixture(
        project: Path,
        *,
        claim: str,
        supports: str,
        unit_conversions: list[dict] | None = None,
        unit: str = "亿美元",
    ) -> None:
        (project / "analysis").mkdir(exist_ok=True)
        (project / "research_manuscript.md").write_text(
            "# Context audit\n", encoding="utf-8"
        )
        (project / "context_assessment.json").write_text(
            json.dumps(
                {
                    "required_topics": [
                        {"topic_id": "T01", "topic": "行业投资"}
                    ],
                    "gaps": [],
                }
            ),
            encoding="utf-8",
        )
        fact = {
            "fact_key": "global-investment",
            "claim": claim,
            "status": "verified",
            "fact_type": "researched",
            "period": "2024",
            "unit": unit,
            "value": claim,
            "evidence": [
                {
                    "source_key": "official",
                    "locator": "Top Takeaways / Economy",
                    "supports": supports,
                }
            ],
        }
        if unit_conversions is not None:
            fact["unit_conversions"] = unit_conversions
        (project / "analysis/context_package_contract.json").write_text(
            json.dumps(
                {
                    "schema": "catalyst.ppt-context-package-contract.v1",
                    "sources": [
                        {
                            "source_key": "official",
                            "title": "AI Index Report 2025",
                            "url_or_file": "https://example.com/ai-index",
                        }
                    ],
                    "facts": [fact],
                    "topics": [
                        {
                            "topic_id": "T01",
                            "status": "covered",
                            "supporting_fact_keys": ["global-investment"],
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )

    def test_context_gate_returns_failed_report_when_intake_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)

            report = load_gate_module().validate_package(project)

            self.assertEqual("failed", report["status"])
            self.assertTrue(
                any("intake assessment" in item for item in report["failures"]),
                report["failures"],
            )

    @staticmethod
    def planning_content_slide() -> dict:
        return {
            "role": "content",
            "title": "投资结论",
            "key_message": "单位经济决定长期价值",
            "page_necessity": "用直接事实形成可核验判断",
            "visual_or_data_plan": "原生可编辑证据矩阵",
            "page_rhythm": "dense",
            "transition_to_next": "进入下一项判断",
            "evidence": {
                "primary": {"carrier": "核心数字", "fact_ids": ["F004"]},
                "supporting": [
                    {"fact_ids": ["F003"]},
                    {"fact_ids": ["F006"]},
                ],
            },
            "content_surface": {
                "logic_line": "成本、采用与开放生态共同改变价值捕获",
                "claim": "直接事实支持投资判断",
                "evidence_blocks": [
                    {
                        "label": "推理成本",
                        "visible_content": "推理成本下降超过280倍",
                        "fact_ids": ["F004"],
                    },
                    {
                        "label": "企业采用",
                        "visible_content": "企业AI使用率达到78%",
                        "fact_ids": ["F003"],
                    },
                    {
                        "label": "开放生态",
                        "visible_content": "开放权重差距收窄至1.7%",
                        "fact_ids": ["F006"],
                    },
                ],
                "numeric_anchors": [
                    {"label": "推理成本下降", "fact_ids": ["F004"]},
                    {"label": "企业采用率", "fact_ids": ["F003"]},
                ],
                "so_what": "优先验证成本与留存",
                "takeaway": "直接证据优先",
                "layout_rationale": "按证据强弱形成视觉层级",
                "composition_signature": "evidence-matrix",
            },
        }

    def test_finance_dense_full_create_projects_exact_planning_density_requirements(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "information_density": "finance-dense",
                        "length": {"mode": "fixed", "slides": 12},
                    }
                ),
                encoding="utf-8",
            )

            schema = canonical_planning_completion_schema(project)
            fact_ids = planning_slide_schema(schema, "P02")["properties"][
                "fact_ids"
            ]
            self.assertEqual(4, fact_ids["minItems"])
            requirements_path = ensure_planning_execution_contract(project)
            requirements = json.loads(requirements_path.read_text(encoding="utf-8"))[
                "project_requirements"
            ]
            self.assertEqual(10, requirements["projected_content_pages"])
            self.assertNotIn("minimum_unique_sourced_facts", requirements)
            self.assertEqual(4, requirements["minimum_visible_evidence_blocks_per_page"])
            self.assertEqual(2, requirements["minimum_numeric_anchors_per_page"])

    def test_missing_density_defaults_all_planning_projections_to_finance_dense(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "length": {"mode": "fixed", "slides": 12},
                    }
                ),
                encoding="utf-8",
            )

            schema = canonical_planning_completion_schema(project)
            fact_ids = planning_slide_schema(schema, "P02")["properties"][
                "fact_ids"
            ]
            self.assertEqual(4, fact_ids["minItems"])
            requirements_path = ensure_planning_execution_contract(project)
            requirements = json.loads(requirements_path.read_text(encoding="utf-8"))[
                "project_requirements"
            ]
            self.assertEqual("finance-dense", requirements["information_density"])
            self.assertNotIn("minimum_unique_sourced_facts", requirements)
            self.assertEqual(4, requirements["minimum_visible_evidence_blocks_per_page"])
            self.assertEqual(2, requirements["minimum_numeric_anchors_per_page"])

    def test_context_does_not_duplicate_the_scale_fact_floor(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "information_density": "finance-dense",
                        "length": {"mode": "fixed", "slides": 12},
                    }
                ),
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "context_assessment.json").write_text(
                json.dumps({"required_topics": [], "gaps": []}), encoding="utf-8"
            )
            source = {
                "source_key": "official",
                "title": "Official source",
                "url_or_file": "https://example.com",
            }

            def write_contract(count: int) -> None:
                facts = [
                    {
                        "fact_key": f"fact-{index}",
                        "claim": "Independent sourced proposition",
                        "status": "verified",
                        "fact_type": "researched",
                        "evidence": [
                            {
                                "source_key": "official",
                                "locator": f"section-{index}",
                                "supports": "Independent sourced proposition",
                            }
                        ],
                    }
                    for index in range(1, count + 1)
                ]
                (project / "analysis/context_package_contract.json").write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.ppt-context-package-contract.v1",
                            "sources": [source],
                            "facts": facts,
                            "topics": [],
                        }
                    ),
                    encoding="utf-8",
                )

            write_contract(18)
            issues = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertFalse(any("usable canonical facts" in item for item in issues))
            repair_issues = CONTEXT_AUTHORITY.context_package_repair_input_issues(project)
            self.assertFalse(any("usable canonical facts" in item for item in repair_issues))

            write_contract(20)
            issues = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertFalse(any("usable canonical facts" in item for item in issues))

    def test_context_schema_exposes_only_explicit_auditable_unit_conversions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "context_assessment.json").write_text(
                json.dumps({"required_topics": [], "gaps": []}), encoding="utf-8"
            )

            fact_schema = CONTEXT_AUTHORITY.context_package_completion_schema(project)[
                "properties"
            ]["facts"]["items"]

        conversion = fact_schema["properties"]["unit_conversions"]
        self.assertNotIn("unit_conversions", fact_schema["required"])
        self.assertEqual(1, conversion["minItems"])
        self.assertEqual(
            {
                "source_value",
                "source_unit",
                "operation",
                "factor",
                "result_value",
                "result_unit",
            },
            set(conversion["items"]["required"]),
        )
        self.assertEqual(
            ["multiply", "divide"],
            conversion["items"]["properties"]["operation"]["enum"],
        )
        for field in ("source_unit", "result_unit"):
            description = conversion["items"]["properties"][field]["description"]
            self.assertIn("bound", description)
            self.assertIn("aliases", description)
        derived_guard = fact_schema["allOf"][1]
        self.assertEqual(
            ["input_fact_keys", "derivation"],
            derived_guard["then"]["required"],
        )
        self.assertIn(
            {"required": ["unit_conversions"]},
            derived_guard["then"]["not"]["anyOf"],
        )
        canonical_unit_guard = fact_schema["allOf"][2]
        self.assertEqual(["unit"], canonical_unit_guard["then"]["required"])
        self.assertEqual(
            {"type": "string", "minLength": 1},
            canonical_unit_guard["then"]["properties"]["unit"],
        )
        self.assertIn(
            "canonical fact.unit",
            conversion["items"]["properties"]["result_unit"]["description"],
        )
        self.assertIn("not required", conversion["description"])
        self.assertIn("do not prove", conversion["description"])

    def test_context_accepts_equivalent_source_scale_without_conversion_record(self) -> None:
        source = (
            "Generative AI attracted $33.9 billion globally in private investment "
            "in 2024, up 18.7% from 2023."
        )
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=source,
            )
            missing = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertEqual([], missing)

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到33.9十亿美元，较2023年增长18.7%。",
                supports=source,
            )
            unchanged = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertFalse(
                any("unit_conversions" in item for item in unchanged), unchanged
            )

            self.write_context_conversion_fixture(
                project,
                claim="2024年78%的组织正在使用AI，高于2023年的55%。",
                supports=(
                    "78% of organizations reported using AI in 2024, up from 55% "
                    "the year before."
                ),
            )
            translated_year = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertFalse(
                any("unit_conversions" in item for item in translated_year),
                translated_year,
            )

    def test_context_accepts_exact_conversion_and_rejects_tampered_factor(self) -> None:
        source = (
            "Generative AI attracted $33.9 billion globally in private investment "
            "in 2024, up 18.7% from 2023."
        )
        conversion = {
            "source_value": 33.9,
            "source_unit": "$ billion",
            "operation": "multiply",
            "factor": 10,
            "result_value": 339,
            "result_unit": "亿美元",
        }
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=source,
                unit_conversions=[conversion],
            )
            self.assertEqual(
                [], CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )

            for declared_unit in ("亿美元", "亿 USD"):
                self.write_context_conversion_fixture(
                    project,
                    claim="2024年全球生成式AI私人投资达到339亿美元规模，较上年增长。",
                    supports="Generative AI attracted $33.9 billion globally in 2024.",
                    unit=declared_unit,
                    unit_conversions=[
                        {
                            **conversion,
                            "result_unit": declared_unit,
                        }
                    ],
                )
                run_on_unit = (
                    CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
                )
                self.assertEqual([], run_on_unit, declared_unit)

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿元，较上年增长。",
                supports="Generative AI attracted $33.9 billion globally in 2024.",
                unit="亿美元",
                unit_conversions=[
                    {
                        **conversion,
                        "result_unit": "亿元",
                    }
                ],
            )
            canonical_mismatch = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertTrue(
                any(
                    "result_unit" in item and "canonical fact unit" in item
                    for item in canonical_mismatch
                ),
                canonical_mismatch,
            )

            country_conversions = [
                {
                    "source_value": source_value,
                    "source_unit": "$ billion",
                    "operation": "multiply",
                    "factor": 10,
                    "result_value": result_value,
                    "result_unit": "亿美元",
                }
                for source_value, result_value in (
                    (109.1, 1091),
                    (9.3, 93),
                    (4.5, 45),
                )
            ]
            self.write_context_conversion_fixture(
                project,
                claim="2024年美国私人AI投资为1091亿美元，中国93亿美元，英国45亿美元。",
                supports=(
                    "U.S. private AI investment grew to $109.1 billion, versus "
                    "China's $9.3 billion and the U.K.'s $4.5 billion."
                ),
                unit_conversions=country_conversions,
            )
            self.assertEqual(
                [], CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=source,
                unit_conversions=[{**conversion, "factor": 100}],
            )
            tampered = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertTrue(
                any("does not equal" in item and "factor" in item for item in tampered),
                tampered,
            )

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=source,
                unit_conversions=[
                    {
                        **conversion,
                        "source_value": 3.39,
                        "factor": 100,
                    }
                ],
            )
            wrong_source = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertTrue(
                any(
                    "source_value" in item and "does not appear" in item
                    for item in wrong_source
                ),
                wrong_source,
            )

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=source,
                unit_conversions=[
                    {
                        **conversion,
                        "factor": 20,
                        "result_value": 678,
                    }
                ],
            )
            wrong_result = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertTrue(
                any(
                    "result_value" in item and "does not appear" in item
                    for item in wrong_result
                ),
                wrong_result,
            )
            self.assertTrue(any("678 does not appear" in item for item in wrong_result), wrong_result)

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到678亿美元，较2023年增长18.7%。",
                supports=source,
                unit_conversions=[
                    {
                        **conversion,
                        "factor": 20,
                        "result_value": 678,
                    }
                ],
            )
            arbitrary_factor = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertTrue(
                any(
                    "power-of-ten" in item and "derived fact" in item
                    for item in arbitrary_factor
                ),
                arbitrary_factor,
            )

    def test_context_rejects_partially_tokenized_unit_declarations(self) -> None:
        conversion = {
            "source_value": 33.9,
            "source_unit": "USD billion",
            "operation": "multiply",
            "factor": 10,
            "result_value": 339,
            "result_unit": "亿美元",
        }
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            for invalid_source_unit in ("USD 999", "USD @@@", "USD✅"):
                self.write_context_conversion_fixture(
                    project,
                    claim="2024年全球生成式AI私人投资达到339亿美元。",
                    supports="Generative AI attracted USD 33.9 billion in 2024.",
                    unit_conversions=[
                        {
                            **conversion,
                            "source_unit": invalid_source_unit,
                        }
                    ],
                )
                malformed_unit = (
                    CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
                )
                self.assertTrue(
                    any(
                        "source_unit" in item and "unsupported" in item
                        for item in malformed_unit
                    ),
                    (invalid_source_unit, malformed_unit),
                )

    def test_context_rejects_unknown_fields_at_all_closed_schema_nodes(self) -> None:
        conversion = {
            "source_value": 33.9,
            "source_unit": "$ billion",
            "operation": "multiply",
            "factor": 10,
            "result_value": 339,
            "result_unit": "亿美元",
        }
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元。",
                supports="Generative AI attracted $33.9 billion in 2024.",
                unit_conversions=[conversion],
            )
            path = project / "analysis/context_package_contract.json"
            valid = json.loads(path.read_text(encoding="utf-8"))
            cases = (
                (("semantic_equivalence",), "semantic_equivalence"),
                (("facts", 0, "semantic_equivalence"), "facts[0].semantic_equivalence"),
                (
                    ("facts", 0, "evidence", 0, "semantic_equivalence"),
                    "facts[0].evidence[0].semantic_equivalence",
                ),
                (
                    ("facts", 0, "unit_conversions", 0, "semantic_equivalence"),
                    "facts[0].unit_conversions[0].semantic_equivalence",
                ),
                (("topics", 0, "semantic_equivalence"), "topics[0].semantic_equivalence"),
            )
            for key_path, expected_path in cases:
                with self.subTest(expected_path=expected_path):
                    payload = json.loads(json.dumps(valid))
                    target = payload
                    for key in key_path[:-1]:
                        target = target[key]
                    target[key_path[-1]] = "invented second authority"
                    path.write_text(json.dumps(payload), encoding="utf-8")

                    issues = (
                        CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
                    )

                    self.assertTrue(
                        any(
                            expected_path in item and "unexpected field" in item
                            for item in issues
                        ),
                        issues,
                    )
            source_extension = json.loads(json.dumps(valid))
            source_extension["sources"][0]["publisher_metadata"] = "allowed"
            path.write_text(json.dumps(source_extension), encoding="utf-8")
            source_issues = (
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )
            self.assertFalse(
                any("sources[0].publisher_metadata" in item for item in source_issues),
                source_issues,
            )

    def test_context_requires_json_number_conversion_fields(self) -> None:
        base_conversion = {
            "source_value": 33.9,
            "source_unit": "$ billion",
            "operation": "multiply",
            "factor": 10,
            "result_value": 339,
            "result_unit": "亿美元",
        }
        invalid_values = (
            ("source_value", "33.9"),
            ("factor", "10"),
            ("result_value", "339"),
            ("source_value", True),
            ("factor", False),
            ("result_value", True),
            ("source_value", float("nan")),
            ("factor", float("inf")),
            ("result_value", float("-inf")),
        )
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            for field, invalid_value in invalid_values:
                with self.subTest(field=field, invalid_value=repr(invalid_value)):
                    conversion = {**base_conversion, field: invalid_value}
                    self.write_context_conversion_fixture(
                        project,
                        claim="2024年全球生成式AI私人投资达到339亿美元。",
                        supports="Generative AI attracted $33.9 billion in 2024.",
                        unit_conversions=[conversion],
                    )
                    issues = (
                        CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
                    )
                    self.assertTrue(
                        any(
                            f"unit_conversions[0].{field}" in item
                            and "JSON number" in item
                            for item in issues
                        ),
                        issues,
                    )

    def test_context_binds_each_declared_unit_to_its_exact_numeric_context(self) -> None:
        conversion = {
            "source_value": 33.9,
            "source_unit": "$ billion",
            "operation": "multiply",
            "factor": 10,
            "result_value": 339,
            "result_unit": "亿美元",
        }
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，较2023年增长18.7%。",
                supports=(
                    "Generative AI attracted $33.9 billion globally in private "
                    "investment in 2024, up 18.7% from 2023."
                ),
                unit_conversions=[conversion],
            )
            self.assertEqual(
                [], CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            )

            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元，USD为报告口径。",
                supports=(
                    "USD is the reporting currency; generative AI attracted $33.9 "
                    "billion globally in private investment in 2024."
                ),
                unit_conversions=[
                    {
                        **conversion,
                        "source_unit": "USD billion",
                        "result_unit": "USD",
                    }
                ],
            )
            unbound = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            self.assertFalse(
                any("source_unit" in item and "adjacent" in item for item in unbound),
                unbound,
            )
            self.assertTrue(
                any("result_unit" in item and "adjacent" in item for item in unbound),
                unbound,
            )

    def test_context_forbids_unit_conversion_records_on_derived_facts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到339亿美元。",
                supports="Generative AI attracted USD 33.9 billion in 2024.",
                unit_conversions=[
                    {
                        "source_value": 33.9,
                        "source_unit": "USD billion",
                        "operation": "multiply",
                        "factor": 10,
                        "result_value": 339,
                        "result_unit": "亿美元",
                    }
                ],
            )
            path = project / "analysis/context_package_contract.json"
            payload = json.loads(path.read_text(encoding="utf-8"))
            payload["facts"][0].update(
                {
                    "fact_type": "derived",
                    "input_fact_keys": ["global-investment"],
                    "derivation": {"method": "lineage-only calculation"},
                    "unit_conversions": "silently-invalid",
                }
            )
            path.write_text(json.dumps(payload), encoding="utf-8")

            issues = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)

            self.assertTrue(
                any(
                    "unit_conversions" in item
                    and "derived facts must use" in item
                    for item in issues
                ),
                issues,
            )

    def test_planning_schema_enumerates_only_current_usable_mapped_fact_ids(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 1},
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
                                "fact_type": "researched",
                                "claim": "Growth reached 10% in 2024",
                                "value": 10,
                                "unit": "%",
                                "period": "2024",
                            },
                            {"id": "F002", "status": "unverified"},
                            {"id": "F003", "status": "qualified", "fact_type": "derived"},
                            {"id": "F004", "status": "verified"},
                            {
                                "id": "F005",
                                "status": "verified",
                                "fact_type": "provided",
                                "claim": "Provided growth reached 20% in 2024",
                                "value": 20,
                                "unit": "%",
                                "period": "2024",
                            },
                            {
                                "id": "F006",
                                "status": "verified",
                                "fact_type": "researched",
                                "value": 30,
                                "unit": "%",
                            },
                            {
                                "id": "F007",
                                "status": "qualified",
                                "fact_type": "researched",
                                "claim": "Estimated growth reached 40% in 2024",
                                "value": 40,
                                "unit": "%",
                                "period": "2024",
                            },
                            {
                                "id": "F008",
                                "status": "verified",
                                "fact_type": "researched",
                                "claim": "Reporting period 2024",
                                "value": 2024,
                                "unit": "%",
                                "period": "2024",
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
                            {"fact_id": "F001", "source_id": "S001"},
                            {"fact_id": "F002", "source_id": "S001"},
                            {"fact_id": "F003", "source_id": "S001"},
                            {"fact_id": "F005", "source_id": "S001"},
                            {"fact_id": "F006", "source_id": "S001"},
                            {"fact_id": "F007", "source_id": "S001"},
                            {"fact_id": "F008", "source_id": "S001"},
                        ]
                    }
                ),
                encoding="utf-8",
            )

            schema = canonical_planning_completion_schema(project)
            patch_schema = planning_slide_patch_schema(project, 1)
            fact_by_id, _ = planning_fact_index(project)

        fact_item = planning_slide_schema(schema, "P01")["properties"][
            "fact_ids"
        ]["items"]
        self.assertEqual(
            ["F001", "F003", "F005", "F006", "F007", "F008"],
            fact_item["enum"],
        )
        patch_fact_item = patch_schema["properties"]["slide"]["properties"][
            "fact_ids"
        ]["items"]
        self.assertEqual(fact_item["enum"], patch_fact_item["enum"])
        period_only_issues = slide_evidence_binding_issues(
            {
                "evidence": {
                    "blocks": [],
                    "numeric_anchors": [
                        {"label": "2024", "fact_ids": ["F008"]}
                    ],
                }
            },
            prefix="slides[0]",
            fact_by_id=fact_by_id,
        )
        self.assertTrue(
            any("missing numeric value" in item for item in period_only_issues),
            period_only_issues,
        )
        metric_with_period_issues = slide_evidence_binding_issues(
            {
                "evidence": {
                    "blocks": [],
                    "numeric_anchors": [
                        {"label": "10% in 2024", "fact_ids": ["F001"]}
                    ],
                }
            },
            prefix="slides[0]",
            fact_by_id=fact_by_id,
        )
        self.assertFalse(
            any("not supported" in item for item in metric_with_period_issues),
            metric_with_period_issues,
        )
        qualified_without_limitation = slide_evidence_binding_issues(
            {
                "evidence": {
                    "blocks": [],
                    "numeric_anchors": [
                        {"label": "40% in 2024", "fact_ids": ["F007"]}
                    ],
                }
            },
            prefix="slides[0]",
            fact_by_id=fact_by_id,
        )
        self.assertTrue(
            any("qualification" in item for item in qualified_without_limitation),
            qualified_without_limitation,
        )
        qualified_with_limitation = slide_evidence_binding_issues(
            {
                "evidence": {
                    "blocks": [],
                    "numeric_anchors": [
                        {
                            "label": "40% in 2024",
                            "fact_ids": ["F007"],
                            "qualification": "公开资料口径仍需保留",
                        }
                    ],
                }
            },
            prefix="slides[0]",
            fact_by_id=fact_by_id,
        )
        self.assertFalse(
            any("qualification" in item for item in qualified_with_limitation),
            qualified_with_limitation,
        )

    def test_intake_topics_and_gaps_seed_context_without_retyping(self) -> None:
        seed_builder = getattr(CONTEXT_AUTHORITY, "initial_context_plan_contract", None)
        self.assertTrue(callable(seed_builder))
        intake = {
            "preliminary_context": {
                "recognized_topics": ["行业规模", "竞争格局"],
                "gaps": [
                    {
                        "gap": "缺少可比口径",
                        "reason": "现有材料口径不一致",
                        "criticality": "critical",
                        "resolution_owner": "background",
                    }
                ],
            }
        }
        contract = seed_builder(intake)
        self.assertEqual(["行业规模", "竞争格局"], contract["intake_seed"]["topics"])
        self.assertEqual("缺少可比口径", contract["intake_seed"]["gaps"][0]["gap"])

        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "analysis").mkdir()
            (project / "analysis/context_contract.json").write_text(
                json.dumps(contract), encoding="utf-8"
            )
            schema = CONTEXT_AUTHORITY.context_plan_completion_schema(project)
            serialized = json.dumps(schema, ensure_ascii=False)
            self.assertIn("intake_topic_index", serialized)
            self.assertIn("intake_gap_index", serialized)
            self.assertNotIn('"topic": {"type": "string"', serialized)
            gap_items = schema["properties"]["gap_refinements"]["items"]
            conditional_required = {
                field
                for condition in gap_items.get("allOf", [])
                for field in condition["then"]["required"]
            }
            self.assertIn("gap_type", conditional_required)
            self.assertIn("objective", conditional_required)
            completion = {
                "topic_refinements": [
                    {"intake_topic_index": 1, "criticality": "critical"},
                    {"intake_topic_index": 2, "criticality": "supporting"},
                ],
                "gap_refinements": [
                    {
                        "intake_gap_index": 1,
                        "intake_topic_index": 1,
                        "gap_type": "market_research",
                        "objective": "统一行业规模可比口径",
                    }
                ],
                "additional_topics": [],
            }
            canonical = CONTEXT_AUTHORITY.canonical_context_plan_completion(project, completion)
            self.assertEqual("行业规模", canonical["topics"][0]["topic"])
            self.assertEqual("缺少可比口径", canonical["topics"][0]["gaps"][0]["intake_gap"])

            invalid_completions = (
                {
                    **completion,
                    "topic_refinements": [
                        {"intake_topic_index": True, "criticality": "critical"},
                        {"intake_topic_index": 2, "criticality": "supporting"},
                    ],
                },
                {
                    **completion,
                    "topic_refinements": [
                        {"intake_topic_index": 1, "criticality": "critical"},
                        {"intake_topic_index": 1, "criticality": "supporting"},
                    ],
                },
                {
                    **completion,
                    "gap_refinements": [
                        {
                            "intake_gap_index": True,
                            "intake_topic_index": 1,
                            "gap_type": "market_research",
                            "objective": "统一行业规模可比口径",
                        }
                    ],
                },
            )
            for invalid in invalid_completions:
                with self.subTest(invalid=invalid):
                    with self.assertRaisesRegex(ValueError, "index|cover"):
                        CONTEXT_AUTHORITY.canonical_context_plan_completion(
                            project, invalid
                        )

            for collection, indexes in (
                ("topic_refinements", (1, 2)),
                ("gap_refinements", (1,)),
            ):
                clauses = schema["properties"][collection]["allOf"]
                self.assertEqual(len(indexes), len(clauses))
                self.assertTrue(
                    all(
                        clause["minContains"] == 1
                        and clause["maxContains"] == 1
                        for clause in clauses
                    )
                )

    def test_intake_normalizer_rejects_a_gap_without_any_topic_owner(self) -> None:
        with self.assertRaisesRegex(
            ValueError,
            "recognized_topics requires at least one topic when gaps are present",
        ):
            PROJECT_MANAGER.normalize_preliminary_context(
                {
                    "material_richness": "partial",
                    "audience": None,
                    "decision_or_action": None,
                    "recognized_topics": [],
                    "gaps": [
                        {
                            "gap": "缺少可比口径",
                            "reason": "现有材料没有统一口径",
                            "criticality": "critical",
                            "resolution_owner": "background",
                        }
                    ],
                }
            )

    def test_context_inherits_existing_intake_gap_semantics_without_retyping(self) -> None:
        intake = {
            "preliminary_context": {
                "recognized_topics": ["行业规模"],
                "gaps": [
                    {
                        "gap": "缺少可比口径",
                        "reason": "现有材料口径不一致",
                        "criticality": "critical",
                        "resolution_owner": "background",
                        "gap_type": "market_research",
                        "source_scope": "public-research",
                        "objective": "统一行业规模可比口径",
                        "question": "行业规模应按什么口径比较？",
                    }
                ],
            }
        }
        contract = CONTEXT_AUTHORITY.initial_context_plan_contract(intake)
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "analysis").mkdir()
            (project / "analysis/context_contract.json").write_text(
                json.dumps(contract), encoding="utf-8"
            )

            schema = CONTEXT_AUTHORITY.context_plan_completion_schema(project)
            gap_items = schema["properties"]["gap_refinements"]["items"]
            self.assertNotIn("gap_type", gap_items["required"])
            self.assertNotIn("objective", gap_items["required"])
            self.assertNotIn("allOf", gap_items)

            completion = {
                "topic_refinements": [
                    {"intake_topic_index": 1, "criticality": "critical"}
                ],
                "gap_refinements": [
                    {"intake_gap_index": 1, "intake_topic_index": 1}
                ],
                "additional_topics": [],
            }
            canonical = CONTEXT_AUTHORITY.canonical_context_plan_completion(
                project, completion
            )
            inherited = canonical["topics"][0]["gaps"][0]
            self.assertEqual("market_research", inherited["gap_type"])
            self.assertEqual("public-research", inherited["source_scope"])
            self.assertEqual("统一行业规模可比口径", inherited["objective"])
            self.assertEqual("行业规模应按什么口径比较？", inherited["question"])

            refined = {
                **completion,
                "gap_refinements": [
                    {
                        "intake_gap_index": 1,
                        "intake_topic_index": 1,
                        "gap_type": "market_size",
                        "objective": "补充统一币种后的市场规模",
                    }
                ],
            }
            compiled_refinement = CONTEXT_AUTHORITY.canonical_context_plan_completion(
                project, refined
            )["topics"][0]["gaps"][0]
            self.assertEqual("market_size", compiled_refinement["gap_type"])
            self.assertEqual(
                "补充统一币种后的市场规模",
                compiled_refinement["objective"],
            )

    def test_create_contract_and_context_package_drop_unused_model_prose(self) -> None:
        create = create_contract_template("direct-create", 2, "disabled")
        self.assertNotIn("recommendation_rationales", create)
        self.assertNotIn(
            "recommendation_rationale_keys",
            create["field_contract"],
        )
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [{"topic_id": "T01"}],
                        "gaps": [],
                    }
                ),
                encoding="utf-8",
            )
            schema = CONTEXT_AUTHORITY.context_package_completion_schema(project)
            self.assertEqual(
                set(CONTEXT_AUTHORITY.CONTEXT_PACKAGE_COMPLETION_FIELDS),
                set(schema["properties"]),
            )
            self.assertNotIn("research_manuscript", schema["required"])
            self.assertNotIn("research_manuscript", schema["properties"])
            completion = {
                "sources": [
                    {"source_key": "S1", "title": "来源", "url_or_file": "https://example.com"}
                ],
                "facts": [
                    {
                        "fact_key": "F1",
                        "claim": "已核验事实",
                        "status": "verified",
                        "fact_type": "researched",
                        "evidence": [
                            {"source_key": "S1", "locator": "正文", "supports": "支持事实"}
                        ],
                    }
                ],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_keys": ["F1"],
                        "resolved_gap_ids": [],
                    }
                ],
            }
            manuscript, contract = CONTEXT_AUTHORITY.canonical_context_package_completion(completion)
            self.assertIn("Context audit summary", manuscript)
            self.assertNotIn("research_manuscript", contract)
            self.assertEqual(
                manuscript,
                CONTEXT_AUTHORITY.canonical_context_package_completion(completion)[0],
            )
            with self.assertRaisesRegex(ValueError, "unexpected.*semantic_equivalence"):
                CONTEXT_AUTHORITY.canonical_context_package_completion(
                    {**completion, "semantic_equivalence": "USD equals bananas"}
                )
            with self.assertRaisesRegex(ValueError, "facts: expected an array"):
                CONTEXT_AUTHORITY.canonical_context_package_completion(
                    {**completion, "facts": {"fact_key": "F1"}}
                )

    def test_context_package_schema_closes_lineage_floor_topics_and_scalars(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "information_density": "finance-dense",
                        "length": {"mode": "fixed", "slides": 12},
                    }
                ),
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [
                            {"topic_id": "T01", "criticality": "critical"},
                            {"topic_id": "T02", "criticality": "supporting"},
                        ],
                        "gaps": [],
                    }
                ),
                encoding="utf-8",
            )

            schema = CONTEXT_AUTHORITY.context_package_completion_schema(project)

        facts = schema["properties"]["facts"]
        fact = facts["items"]
        self.assertEqual(["string", "number"], fact["properties"]["period"]["type"])
        self.assertEqual("string", fact["properties"]["unit"]["type"])
        self.assertEqual(["string", "number"], fact["properties"]["value"]["type"])
        self.assertEqual(1, fact["properties"]["derivation"]["minProperties"])
        self.assertNotIn("minItems", facts)
        self.assertNotIn("minItems", schema["properties"]["sources"])
        covered_rule = schema["allOf"][0]
        self.assertEqual(
            1,
            covered_rule["then"]["properties"]["sources"]["minItems"],
        )
        self.assertEqual(
            1,
            covered_rule["then"]["properties"]["facts"]["minItems"],
        )
        self.assertNotIn("minContains", facts)
        direct_rule, derived_rule, _conversion_rule = fact["allOf"]
        self.assertEqual(["evidence"], direct_rule["then"]["required"])
        self.assertEqual(
            ["input_fact_keys", "derivation"],
            derived_rule["then"]["required"],
        )
        topic_clauses = schema["properties"]["topics"]["allOf"]
        self.assertEqual(2, len(topic_clauses))
        self.assertTrue(
            all(
                clause["minContains"] == 1 and clause["maxContains"] == 1
                for clause in topic_clauses
            )
        )
        critical_rule = schema["properties"]["topics"]["items"]["allOf"][0]
        self.assertEqual(
            ["covered", "blocked"],
            critical_rule["then"]["properties"]["status"]["enum"],
        )

    def test_context_direct_numeric_facts_require_visible_value_unit_and_period(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "analysis").mkdir()
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [{"topic_id": "T01"}],
                        "gaps": [],
                    }
                ),
                encoding="utf-8",
            )
            contract_path = project / "analysis/context_package_contract.json"
            base_fact = {
                "fact_key": "metric",
                "claim": "2024年收入增长10%",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p1",
                        "supports": "2024 revenue grew 10%",
                    }
                ],
            }

            def issues_for(fact: dict) -> list[str]:
                contract_path.write_text(
                    json.dumps(
                        {
                            "schema": "catalyst.ppt-context-package-contract.v1",
                            "sources": [
                                {
                                    "source_key": "official",
                                    "title": "Official",
                                    "url_or_file": "https://example.com",
                                }
                            ],
                            "facts": [fact],
                            "topics": [
                                {
                                    "topic_id": "T01",
                                    "status": "covered",
                                    "supporting_fact_keys": ["metric"],
                                    "resolved_gap_ids": [],
                                }
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                return CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)

            missing = issues_for(base_fact)
            self.assertTrue(any("facts[0].value" in item for item in missing), missing)
            self.assertTrue(any("facts[0].unit" in item for item in missing), missing)
            self.assertTrue(any("facts[0].period" in item for item in missing), missing)

            valid = issues_for(
                {
                    **base_fact,
                    "claim": "2024年客户数9.7m，采用率78%",
                    "value": "9.7m / 78%",
                    "unit": "m / %",
                    "period": "2024",
                }
            )
            self.assertFalse(any("direct numeric" in item for item in valid), valid)

            unbound = issues_for(
                {
                    **base_fact,
                    "value": 20,
                    "unit": "%",
                    "period": "2024",
                }
            )
            self.assertTrue(
                any("facts[0].value" in item and "claim" in item for item in unbound),
                unbound,
            )

            period_only = issues_for(
                {
                    **base_fact,
                    "claim": "报告期为2024年",
                    "value": 2024,
                    "unit": "year",
                    "period": "2024",
                }
            )
            self.assertFalse(
                any("direct numeric" in item for item in period_only), period_only
            )

    def test_context_normalizer_fills_only_unique_missing_value_and_unit(self) -> None:
        payload = {
            "sources": [],
            "topics": [],
            "facts": [
                {
                    "fact_key": "growth",
                    "claim": "2024年收入增长10%。",
                    "status": "verified",
                    "fact_type": "researched",
                    "period": "2024",
                    "evidence": [
                        {
                            "source_key": "official",
                            "locator": "p1",
                            "supports": "2024年收入增长10%。",
                        }
                    ],
                },
                {
                    "fact_key": "investment",
                    "claim": "2024年全球投资达到339亿美元。",
                    "status": "verified",
                    "fact_type": "researched",
                    "period": "2024",
                    "unit": "亿美元",
                    "value": 339,
                    "evidence": [
                        {
                            "source_key": "official",
                            "locator": "p2",
                            "supports": "Investment reached $33.9 billion in 2024.",
                        }
                    ],
                },
            ],
        }
        before = json.loads(json.dumps(payload))

        normalized = CONTEXT_AUTHORITY.normalize_context_package_completion(payload)

        self.assertEqual(before, payload)
        self.assertEqual("2024", normalized["facts"][0]["period"])
        self.assertEqual(
            {"value": 10, "unit": "%"},
            {key: normalized["facts"][0][key] for key in ("value", "unit")},
        )
        self.assertNotIn("unit_conversions", normalized["facts"][1])
        self.assertEqual(
            normalized,
            CONTEXT_AUTHORITY.normalize_context_package_completion(normalized),
        )

    def test_context_normalizer_does_not_treat_cjk_prose_as_a_unit(self) -> None:
        payload = {
            "sources": [],
            "topics": [],
            "facts": [
                {
                    "fact_key": "revenue",
                    "claim": "2024年收入达到339亿元同比增长",
                    "status": "verified",
                    "fact_type": "researched",
                    "period": "2024",
                    "evidence": [
                        {
                            "source_key": "official",
                            "locator": "p1",
                            "supports": "2024年收入达到339亿元同比增长",
                        }
                    ],
                }
            ],
        }

        normalized = CONTEXT_AUTHORITY.normalize_context_package_completion(payload)

        self.assertEqual(339, normalized["facts"][0]["value"])
        self.assertNotIn("unit", normalized["facts"][0])

    def test_context_normalizer_does_not_select_one_metric_from_a_multi_metric_fact(self) -> None:
        fact = {
            "fact_key": "revenue-and-growth",
            "claim": "2024年收入100亿元，同比增长10%。",
            "status": "verified",
            "fact_type": "researched",
            "period": "2024",
            "evidence": [
                {
                    "source_key": "official",
                    "locator": "p1",
                    "supports": "2024年收入100亿元，同比增长10%。",
                }
            ],
        }

        normalized = CONTEXT_AUTHORITY.normalize_context_package_completion(
            {"sources": [], "topics": [], "facts": [fact]}
        )

        self.assertNotIn("value", normalized["facts"][0])
        self.assertNotIn("unit", normalized["facts"][0])
        self.assertTrue(
            any(
                "value" in issue
                for issue in CONTEXT_AUTHORITY.direct_numeric_fact_issues(
                    normalized["facts"][0],
                    base="facts[0]",
                )
            )
        )

    def test_context_normalizer_does_not_guess_or_overwrite_model_values(self) -> None:
        facts = [
            {
                "fact_key": "ambiguous",
                "claim": "2024年客户数增长10%，收入增长20%。",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p1",
                        "supports": "2024年客户数增长10%，收入增长20%。",
                    }
                ],
            },
            {
                "fact_key": "quarter",
                "claim": "供应商在2026年第二季度继续配置产能。",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p2",
                        "supports": "Suppliers continued allocating capacity in 2Q26.",
                    }
                ],
            },
            {
                "fact_key": "wrong-existing",
                "claim": "2024年全球投资达到339亿美元。",
                "status": "verified",
                "fact_type": "researched",
                "period": "2024",
                "unit": "十亿美元",
                "value": 33.9,
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p3",
                        "supports": "Investment reached $33.9 billion in 2024.",
                    }
                ],
            },
            {
                "fact_key": "fy-qualified",
                "claim": "FY2024收入增长10%。",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p4",
                        "supports": "FY2024收入增长10%。",
                    }
                ],
            },
            {
                "fact_key": "cn-fiscal-qualified",
                "claim": "2024财年收入增长10%。",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p5",
                        "supports": "2024财年收入增长10%。",
                    }
                ],
            },
            {
                "fact_key": "qualitative-year",
                "claim": "公司于2024年完成转型。",
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p6",
                        "supports": "公司于2024年完成转型。",
                    }
                ],
            },
            {
                "fact_key": "cross-dimension-coincidence",
                "claim": "2024年收入为0.1百万元。",
                "status": "verified",
                "fact_type": "researched",
                "period": "2024",
                "unit": "百万元",
                "value": 0.1,
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": "p7",
                        "supports": "2024年员工人数为100人。",
                    }
                ],
            },
        ]

        normalized = CONTEXT_AUTHORITY.normalize_context_package_completion(
            {"sources": [], "topics": [], "facts": facts}
        )["facts"]

        self.assertNotIn("period", normalized[0])
        self.assertNotIn("value", normalized[0])
        self.assertNotIn("unit", normalized[0])
        self.assertNotIn("period", normalized[1])
        self.assertEqual(33.9, normalized[2]["value"])
        self.assertEqual("十亿美元", normalized[2]["unit"])
        self.assertNotIn("unit_conversions", normalized[2])
        self.assertNotIn("period", normalized[3])
        self.assertNotIn("period", normalized[4])
        self.assertNotIn("period", normalized[5])
        self.assertNotIn("value", normalized[5])
        self.assertNotIn("unit", normalized[5])
        self.assertEqual(
            [],
            CONTEXT_AUTHORITY.direct_numeric_fact_issues(
                normalized[5],
                base="facts[5]",
            ),
        )
        self.assertNotIn("unit_conversions", normalized[6])

    def test_metric_tokens_exclude_standalone_calendar_years_but_keep_year_sized_values(self) -> None:
        calendar_examples = (
            "2024 Q1 revenue grew 10%",
            "Q1 2024 revenue grew 10%",
            "May 2024 revenue grew 10%",
            "2024 revenue grew 10%",
        )
        for text in calendar_examples:
            with self.subTest(text=text):
                self.assertEqual(
                    {"10"},
                    {str(value) for value in CONTEXT_AUTHORITY._metric_decimal_tokens(text)},
                )
        self.assertEqual(
            {"2024"},
            {
                str(value)
                for value in CONTEXT_AUTHORITY._metric_decimal_tokens("合同金额为2024万元")
            },
        )

    def test_context_repair_projection_suppresses_only_invalid_fact_cascades(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            self.write_context_conversion_fixture(
                project,
                claim="2024年全球生成式AI私人投资达到3390亿美元。",
                supports="Generative AI attracted $33.9 billion globally in 2024.",
            )

            full = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)
            repair = CONTEXT_AUTHORITY.context_package_repair_input_issues(project)

            self.assertTrue(any(item.startswith("topics[0]") for item in full), full)
            self.assertFalse(any(item.startswith("topics[0]") for item in repair), repair)
            self.assertTrue(any("not equivalent" in item for item in repair), repair)
            self.assertEqual(
                full,
                CONTEXT_AUTHORITY.context_package_semantic_input_issues(project),
            )

            contract = json.loads(
                (project / "analysis/context_package_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            in_memory = CONTEXT_AUTHORITY.context_package_semantic_input_issues(
                project,
                contract_payload=contract,
                manuscript_text="# Context audit\n",
            )
            projected = CONTEXT_AUTHORITY.project_context_package_repair_issues(
                in_memory,
                contract,
            )
            self.assertFalse(any(item.startswith("topics[0]") for item in projected))

    def test_context_numeric_parser_ignores_product_identifiers_and_splits_metrics(self) -> None:
        for text in (
            "321层QLC",
            "321层QLC闪存",
            "286层 NAND",
            "PCIe 5.0",
            "3D NAND",
            "3D闪存",
        ):
            with self.subTest(text=text):
                self.assertEqual(set(), CONTEXT_AUTHORITY._metric_decimal_tokens(text))
                self.assertEqual(set(), planning_normalized_numbers(text))
        for text, expected in (
            ("容量10GB", "10"),
            ("容量3.2TB", "3.2"),
            ("收入$33.9bn", "33.9"),
            ("利差100bps", "100"),
            ("制程14nm", "14"),
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    {CONTEXT_AUTHORITY.Decimal(expected)},
                    CONTEXT_AUTHORITY._metric_decimal_tokens(text),
                )
                self.assertEqual({expected}, planning_normalized_numbers(text))
        self.assertEqual(
            {CONTEXT_AUTHORITY.Decimal("23.8")},
            CONTEXT_AUTHORITY._metric_decimal_tokens("市场增长23.8%"),
        )
        self.assertEqual(
            {CONTEXT_AUTHORITY.Decimal("100")},
            CONTEXT_AUTHORITY._metric_decimal_tokens("办公楼共100层"),
        )
        self.assertEqual({"100"}, planning_normalized_numbers("办公楼共100层"))
        issues = CONTEXT_AUTHORITY.direct_numeric_fact_issues(
            {
                "fact_type": "researched",
                "claim": "收入增长23.8%，毛利率达到41%。",
                "value": "23.8%",
                "unit": "%",
                "period": "2025",
            },
            base="facts[0]",
        )
        self.assertTrue(any("split independent metrics" in item for item in issues))

    def test_planning_number_comparison_preserves_commas_and_precision(self) -> None:
        facts = {
            "F001": {
                "status": "verified",
                "fact_type": "researched",
                "claim": "Revenue was $1,234m in 2025",
                "value": 1234,
                "unit": "USD million",
                "period": "2025",
            },
            "F002": {
                "status": "verified",
                "fact_type": "researched",
                "claim": "Revenue was $1234567890123m in 2025",
                "value": 1234567890123,
                "unit": "USD million",
                "period": "2025",
            },
        }

        def issues_for(label: str, fact_id: str) -> list[str]:
            return slide_evidence_binding_issues(
                {
                    "evidence": {
                        "blocks": [],
                        "numeric_anchors": [
                            {"label": label, "fact_ids": [fact_id]}
                        ],
                    }
                },
                prefix="slides[0]",
                fact_by_id=facts,
            )

        for label in ("$1,234m", "$1234m"):
            with self.subTest(label=label):
                self.assertFalse(
                    any("not supported" in item for item in issues_for(label, "F001"))
                )
        for label in ("$1m", "$234m"):
            with self.subTest(label=label):
                self.assertTrue(
                    any("not supported" in item for item in issues_for(label, "F001"))
                )
        self.assertTrue(
            any(
                "not supported" in item
                for item in issues_for("$1234567890124m", "F002")
            )
        )
        range_issues = CONTEXT_AUTHORITY.direct_numeric_fact_issues(
            {
                "fact_type": "researched",
                "claim": "预计增长区间为20%-25%。",
                "value": "20%-25%",
                "unit": "%",
                "period": "2026",
            },
            base="facts[0]",
        )
        self.assertEqual([], range_issues)

    def test_context_normalizer_never_infers_periods_from_claim_text(self) -> None:
        claims = (
            "2024 Q1 revenue grew 10%.",
            "Q1 2024 revenue grew 10%.",
            "May 2024 revenue grew 10%.",
            "2024-05 revenue grew 10%.",
            "2024年1-6月收入增长10%。",
        )
        facts = [
            {
                "fact_key": f"period-{index}",
                "claim": claim,
                "status": "verified",
                "fact_type": "researched",
                "evidence": [
                    {
                        "source_key": "official",
                        "locator": f"p{index}",
                        "supports": claim,
                    }
                ],
            }
            for index, claim in enumerate(claims, start=1)
        ]

        normalized = CONTEXT_AUTHORITY.normalize_context_package_completion(
            {"sources": [], "topics": [], "facts": facts}
        )["facts"]

        self.assertTrue(all("period" not in fact for fact in normalized), normalized)

    def test_context_floor_and_topic_coverage_count_only_valid_unique_items(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "analysis").mkdir()
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "information_density": "finance-dense",
                        "length": {"mode": "fixed", "slides": 12},
                    }
                ),
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                json.dumps(
                    {
                        "required_topics": [
                            {"topic_id": "T01"},
                            {"topic_id": "T02"},
                        ],
                        "gaps": [],
                    }
                ),
                encoding="utf-8",
            )
            facts = [
                {
                    "fact_key": f"F{index:02d}",
                    "claim": "独立可引用事实",
                    "status": "verified",
                    "fact_type": "researched",
                    "evidence": [
                        {
                            "source_key": "official",
                            "locator": f"p{index}",
                            "supports": "独立可引用事实",
                        }
                    ],
                }
                for index in range(1, 21)
            ]
            facts[-1].pop("evidence")
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [
                            {
                                "source_key": "official",
                                "title": "Official",
                                "url_or_file": "https://example.com",
                            }
                        ],
                        "facts": facts,
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_keys": ["F01"],
                                "resolved_gap_ids": [],
                            },
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_keys": ["F02"],
                                "resolved_gap_ids": [],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            issues = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)

            self.assertFalse(any("usable canonical facts" in item for item in issues), issues)
            self.assertTrue(any("duplicate topic_id" in item for item in issues), issues)
            self.assertTrue(any("missing required topic_id" in item and "T02" in item for item in issues), issues)

    @staticmethod
    def write_planning_fact_fixture(project: Path) -> None:
        (project / "analysis").mkdir(exist_ok=True)
        facts = [
            {
                "id": "F003",
                "claim": "2024年约78%的组织报告使用AI。",
                "status": "verified",
                "fact_type": "researched",
                "value": 78,
                "unit": "组织占比",
                "period": "2024",
            },
            {
                "id": "F004",
                "claim": "2022年11月至2024年10月推理成本下降超过280倍。",
                "status": "verified",
                "fact_type": "researched",
                "value": 280,
                "unit": "倍",
                "period": "2022-11至2024-10",
            },
            {
                "id": "F006",
                "claim": "2024年开放权重模型差距收窄至1.7%。",
                "status": "verified",
                "fact_type": "researched",
                "value": 1.7,
                "unit": "百分点",
                "period": "2024",
            },
            {
                "id": "F013",
                "claim": "美国与中国在不同产业环节各有优势。",
                "status": "qualified",
                "fact_type": "derived",
            },
            {
                "id": "F015",
                "claim": "持续回报需要工作流入口与单位经济。",
                "status": "qualified",
                "fact_type": "derived",
            },
        ]
        (project / "facts.json").write_text(
            json.dumps({"facts": facts}), encoding="utf-8"
        )
        (project / "evidence_map.json").write_text(
            json.dumps(
                {
                    "mappings": [
                        {"fact_id": item["id"], "source_id": "S001"}
                        for item in facts
                    ]
                }
            ),
            encoding="utf-8",
        )

    def test_planning_rejects_duplicate_or_unavailable_selected_facts(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.write_planning_fact_fixture(project)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 1},
                        "information_density": "standard",
                        "template_adherence": "not-applicable",
                    }
                ),
                encoding="utf-8",
            )
            payload = {
                "slides": [
                    {
                        "title": "单位经济决定价值",
                        "key_message": "成本、采用率与生态共同支持判断",
                        "fact_ids": ["F003", "F004", "F015", "F015"],
                        "visual_intent": "用三组证据形成单向阅读路径",
                    }
                ]
            }

            failures = "\n".join(planning_semantic_input_issues(project, payload))

            self.assertIn("duplicate Fact IDs", failures)
            payload["slides"][0]["fact_ids"] = ["F003", "F004", "F015", "F999"]
            failures = "\n".join(planning_semantic_input_issues(project, payload))
            self.assertIn("F999", failures)
            self.assertIn("does not exist", failures)

            payload["slides"][0]["fact_ids"] = ["F003", "F004", "F013", "F015"]
            self.assertEqual(
                [],
                planning_semantic_input_issues(project, payload),
            )

    def test_full_create_requires_cover_body_and_pure_signoff_closing(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            self.write_planning_fact_fixture(project)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "length": {"mode": "fixed", "slides": 3},
                        "information_density": "standard",
                        "template_adherence": "not-applicable",
                    }
                ),
                encoding="utf-8",
            )
            cover = {
                "role": "cover",
                "title": "行业研究",
                "key_message": "建立研究主题",
                "page_necessity": "作为封面建立主题",
                "visual_or_data_plan": "主题视觉",
                "page_rhythm": "anchor",
                "transition_to_next": "进入正文",
            }
            closing = {
                "role": "closing",
                "title": "投资框架：先找控制点，再看单位经济",
                "key_message": "新的投资结论不应藏在封底",
                "page_necessity": "复盘投资框架",
                "visual_or_data_plan": "复杂投资矩阵",
                "page_rhythm": "breathing",
                "transition_to_next": "给出280倍回报判断",
            }
            payload = {
                "deck_title": "行业研究",
                "deck_purpose": "形成投资判断",
                "audience": "投资团队",
                "communication_intent": "解释行业变化",
                "audience_outcome": "形成证据支持的判断",
                "core_message": "单位经济决定价值",
                "visual_style": "专业研究",
                "slides": [cover, self.planning_content_slide(), closing],
                "strategist": {
                    "selection_rationale": "统一方向",
                    "section_rhythm": "封面正文封底",
                    "page_logic": "从主题到证据再致谢",
                    "visual_language": "专业克制",
                },
            }

            failures = "\n".join(planning_semantic_input_issues(project, payload))

            self.assertIn("pure sign-off", failures)
            closing.update(
                {
                    "title": "谢谢",
                    "key_message": "感谢观看，欢迎交流",
                }
            )
            self.assertEqual([], planning_semantic_input_issues(project, payload))

    def test_equivalent_display_numbers_periods_and_counterexamples(self) -> None:
        for display, source, unit in (
            ("432.84亿元人民币", "RMB43,284 million", ""),
            ("339亿美元", "33.9 billion USD", ""),
            ("２５％", "0.25", "ratio"),
            ("25%", ".25 ratio", ""),
            ("43.28亿元", "4328.4百万元", ""),
            ("2026年9月4日", "2026-09-04", ""),
            ("截至2026年9月4日收入100元", "截至2026-09-04收入100元", ""),
            ("2026年3月", "2026-03", ""),
            ("20%-25%", "20%–25%", ""),
            ("2026年第一季度", "2026 Q1", ""),
            ("2026年上半年", "2026H1", ""),
            ("0%", "0", "ratio"),
        ):
            with self.subTest(display=display, source=source):
                self.assertEqual(([], []), CONTEXT_AUTHORITY.numeric_display_issues(display, [(source, unit)]))
        for display, source in (
            ("4328.4亿元人民币", "RMB43,284 million"),
            ("339亿元人民币", "33.9 billion USD; headcount 100"),
            ("25个百分点", "25%"),
            ("43.29亿元", "4328.4百万元"),
            ("2026年9月5日", "2026-09-04"),
            ("2026年", "FY2026"),
            ("2026Q1", "2026Q2"),
            ("18%", "118%"),
        ):
            with self.subTest(display=display, source=source):
                self.assertTrue(CONTEXT_AUTHORITY.numeric_display_issues(display, [(source, "")])[0])
        self.assertEqual(([], ["25"]), CONTEXT_AUTHORITY.numeric_display_issues("25%", [("0.25 custom-units", "")]))

    def test_context_display_rounding_unknown_and_optional_record_do_not_bypass_source(self) -> None:
        rounded = {"fact_type": "researched", "claim": "2025年收入43.28亿元", "value": 4328.4, "unit": "百万元", "period": "2025"}
        self.assertEqual([], CONTEXT_AUTHORITY.direct_numeric_fact_issues(rounded, base="facts[0]"))
        self.assertTrue(CONTEXT_AUTHORITY.metric_fact_numbers(rounded))
        year_sized_amount = {**rounded, "claim": "2025年收入20.24亿元", "value": 2024, "unit": "百万元"}
        self.assertEqual([], CONTEXT_AUTHORITY.direct_numeric_fact_issues(year_sized_amount, base="facts[0]"))
        self.assertTrue(CONTEXT_AUTHORITY.metric_fact_numbers(year_sized_amount))
        bound = {"content_surface": {"numeric_anchors": [{"fact_ids": ["F001"], "label": "2024年收入20.24亿元"}]}}
        self.assertTrue(slide_evidence_binding_issues(bound, prefix="P02", fact_by_id={"F001": {**year_sized_amount, "status": "verified"}}))
        unknown = {**rounded, "claim": "2025年销量25 gadgets", "value": 25, "unit": "widgets"}
        self.assertEqual([], CONTEXT_AUTHORITY.direct_numeric_fact_issues(unknown, base="facts[0]"))
        self.assertTrue(CONTEXT_AUTHORITY.metric_fact_numbers(unknown))  # eligibility, not unit verification
        self.assertEqual("unknown", CONTEXT_AUTHORITY.display_quantities(2024, "custom-units")[0].dimension)
        self.assertEqual([], CONTEXT_AUTHORITY.display_periods(2024, "custom-units"))
        unknown_year_amount = {**unknown, "claim": "2025年收入2024 custom-units", "value": 2024, "unit": "custom-units"}
        self.assertTrue(CONTEXT_AUTHORITY.metric_fact_numbers(unknown_year_amount))
        self.assertEqual([], CONTEXT_AUTHORITY.direct_numeric_fact_issues(unknown_year_amount, base="facts[0]"))
        widgets = {**unknown_year_amount, "unit": "widgets", "claim": "2025年销量2024 widgets", "status": "verified"}
        bad_period = {"content_surface": {"numeric_anchors": [{"fact_ids": ["F001"], "label": "2024年销量2024 widgets"}]}}
        self.assertTrue(slide_evidence_binding_issues(bad_period, prefix="P02", fact_by_id={"F001": widgets}))
        good_period = {"content_surface": {"numeric_anchors": [{"fact_ids": ["F001"], "label": "2025年销量2024 widgets"}]}}
        self.assertEqual([], slide_evidence_binding_issues(good_period, prefix="P02", fact_by_id={"F001": widgets}))
        sources = [("2025年销量2024 widgets", "widgets"), ("2025年销量2023 gadgets", "gadgets")]
        self.assertEqual(([], ["2024", "2023"]), CONTEXT_AUTHORITY.numeric_display_issues("2025年：2024 widgets、2023 gadgets", sources))
        self.assertEqual(["2024年"], CONTEXT_AUTHORITY.numeric_display_issues("2024年：2024 widgets、2023 gadgets", sources)[0])
        conversion = {"source_value": 10, "source_unit": "十亿元", "operation": "multiply", "factor": 10, "result_value": 100, "result_unit": "亿元"}
        cases = (
            ("2024年收入100亿元、利润999亿元", "2024年收入10十亿元、利润9亿元", "亿元", [conversion]),
            ("2024年收入100亿美元", "2024年收入10亿元", "亿美元", [{**conversion, "source_unit": "亿元", "result_unit": "亿美元"}]),
            ("2026年收入100亿元", "2025年收入100亿元", "亿元", None),
            ("2025年收入100亿元", "2025年收入100亿元", "亿元", None),  # canonical period in fixture is 2024
            ("2024年销量100 gadgets", "2024年销量10 widgets", "widgets", [{**conversion, "source_unit": "widgets", "result_unit": "gadgets"}]),
        )
        for claim, supports, unit, records in cases:
            with self.subTest(claim=claim), tempfile.TemporaryDirectory() as raw:
                project = Path(raw)
                self.write_context_conversion_fixture(project, claim=claim, supports=supports, unit=unit, unit_conversions=records)
                self.assertTrue(any(issue.startswith("facts[0]") for issue in CONTEXT_AUTHORITY.context_package_semantic_input_issues(project)))
        for canonical_value in (1.1, 1.4):
            with self.subTest(canonical_value=canonical_value), tempfile.TemporaryDirectory() as raw:
                project = Path(raw)
                self.write_context_conversion_fixture(project, claim="2024年收入1元", supports="2024年收入1.1元", unit="元")
                path = project / "analysis/context_package_contract.json"
                contract = json.loads(path.read_text())
                contract["facts"][0]["value"] = canonical_value
                issues = CONTEXT_AUTHORITY.context_package_semantic_input_issues(project, contract_payload=contract)
                self.assertEqual(canonical_value == 1.1, not issues, issues)

    def test_structured_planning_schema_does_not_expose_compiler_owned_prototypes(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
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

            schema = planning_completion_schema(project)

        properties = planning_slide_schema(schema, "P01")["properties"]
        self.assertIn("visual_intent", properties)
        self.assertNotIn("prototype_choice", properties)

    def test_layout_definition_prototype_remains_compiler_owned(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "template_source").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 1},
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )
            (project / "template_source/template_manifest.json").write_text(
                json.dumps(
                    {
                        "prototypes": [
                            {
                                "id": "layout_layout-1",
                                "kind": "layout-definition",
                                "layout": "layout-1",
                                "master": "master-1",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )

            schema = planning_completion_schema(project)

        properties = planning_slide_schema(schema, "P01")["properties"]
        self.assertEqual(
            {"title", "key_message", "fact_ids", "visual_intent"},
            set(properties),
        )

    def test_context_gap_shorthand_normalizes_only_when_semantically_identical(self) -> None:
        redundant = {
            "gap_type": "company-profile",
            "objective": "核验公司定位",
            "question": "公司的定位是什么？",
            "gaps": [
                {
                    "gap_type": "company_profile",
                    "objective": "核验公司定位",
                    "question": "公司的定位是什么？",
                }
            ],
        }
        self.assertEqual(redundant["gaps"], semantic_topic_gaps(redundant, 0))

        conflicting = {
            **redundant,
            "objective": "核验产品矩阵",
        }
        with self.assertRaisesRegex(ValueError, "conflicting gap_type and gaps"):
            semantic_topic_gaps(conflicting, 0)

    def test_planning_compiler_does_not_choose_role_or_evidence_hierarchy(self) -> None:
        facts = {"F001", "F002", "F003"}
        base = {
            "title": "Conclusion",
            "key_message": "Decision message",
            "page_necessity": "Explain the evidence and implication",
            "visual_or_data_plan": "Model-authored evidence composition",
            "page_rhythm": "dense",
            "transition_to_next": "Carry the decision implication into the next page",
            "fact_ids": ["F001", "F002", "F003"],
            "content_surface": {
                "logic_line": "Claim to evidence to implication",
                "claim": "Decision message",
                "evidence_blocks": [
                    {"label": "Primary", "fact_ids": ["F001"]},
                    {"label": "Support A", "fact_ids": ["F002"]},
                    {"label": "Support B", "fact_ids": ["F003"]},
                ],
                "numeric_anchors": [
                    {"label": "Metric", "fact_ids": ["F001"]}
                ],
                "so_what": "The evidence changes the decision",
                "takeaway": "Retain the decision message",
                "layout_rationale": "The hierarchy matches the reasoning",
                "composition_signature": "hero-metric-plus-two-supports",
            },
        }
        with self.assertRaisesRegex(ValueError, "needs model-authored role"):
            compile_semantic_slide(
                base,
                index=1,
                density="standard",
                usable_fact_ids=facts,
            )
        with self.assertRaisesRegex(ValueError, "primary_evidence"):
            compile_semantic_slide(
                {**base, "role": "content"},
                index=1,
                density="standard",
                usable_fact_ids=facts,
            )

        slide, structural = compile_semantic_slide(
            {
                **base,
                "role": "content",
                "primary_evidence": {
                    "carrier": "hero metric with annotated comparison",
                    "fact_ids": ["F001"],
                },
                "supporting_evidence": [
                    {"fact_ids": ["F002"]},
                    {"fact_ids": ["F003"]},
                ],
            },
            index=1,
            density="standard",
            usable_fact_ids=facts,
        )

        self.assertFalse(structural)
        self.assertEqual(
            "hero metric with annotated comparison",
            slide["primary_evidence"]["carrier"],
        )
        self.assertEqual(
            [["F002"], ["F003"]],
            [item["fact_ids"] for item in slide["supporting_evidence"]],
        )
        _, projected_primary, projected_supporting, projection_issues = (
            effective_evidence_projection(
                [
                    {
                        "role": "primary",
                        "carrier": "hero metric with annotated comparison",
                        "fact_ids": ["F001"],
                    },
                    {"role": "supporting", "fact_ids": ["F001", "F002"]},
                    {"role": "supporting", "fact_ids": ["F002", "F003"]},
                ],
                prefix="slides[0].evidence.blocks",
            )
        )
        self.assertEqual([], projection_issues)
        assert projected_primary is not None
        deduplicated, _ = compile_semantic_slide(
            {
                **base,
                "role": "content",
                "primary_evidence": projected_primary,
                "supporting_evidence": projected_supporting,
            },
            index=1,
            density="standard",
            usable_fact_ids=facts,
        )
        self.assertEqual(
            [["F002"], ["F003"]],
            [item["fact_ids"] for item in deduplicated["supporting_evidence"]],
        )
        self.assertEqual(
            ["F001", "F002", "F003"], deduplicated["supporting_fact_ids"]
        )

        _, _, effective_supports, projection_issues = effective_evidence_projection(
            [
                {"role": "primary", "carrier": "Primary", "fact_ids": ["F001"]},
                {"role": "supporting", "carrier": "Duplicate", "fact_ids": ["F001"]},
                {"role": "supporting", "carrier": "Distinct", "fact_ids": ["F002"]},
            ],
            prefix="slides[0].evidence.blocks",
        )
        self.assertEqual(1, len(effective_supports))
        self.assertEqual(1, len(projection_issues))
        self.assertIn("slides[0].evidence.blocks[1].fact_ids", projection_issues[0])

    def test_planning_compiler_canonicalizes_only_finite_chinese_role_aliases(self) -> None:
        base = {
            "title": "结构页",
            "key_message": "结构页核心观点",
            "page_necessity": "建立叙事结构",
            "visual_or_data_plan": "按结构页角色构图",
            "page_rhythm": "breathing",
            "transition_to_next": "进入下一页",
            "fact_ids": ["F001"],
            "primary_evidence": {"carrier": "structural-message", "fact_ids": ["F001"]},
            "supporting_evidence": [],
            "content_surface": {
                "logic_line": "结构页信息",
                "claim": "结构页核心观点",
                "evidence_blocks": [
                    {"label": "核心事实", "fact_ids": ["F001"]},
                ],
                "numeric_anchors": [],
                "so_what": "建立叙事结构",
                "takeaway": "进入下一页",
                "layout_rationale": "结构角色决定构图",
                "composition_signature": "structural-page",
            },
        }
        aliases = {
            "封面": "cover",
            "目录": "agenda",
            "章节过渡页": "section-divider",
            "封底": "closing",
        }

        for raw_role, canonical_role in aliases.items():
            with self.subTest(raw_role=raw_role):
                slide, structural = compile_semantic_slide(
                    {**base, "role": raw_role},
                    index=1,
                    density="light",
                    usable_fact_ids={"F001"},
                )
                self.assertEqual(canonical_role, slide["role"])
                self.assertTrue(structural)

        custom, structural = compile_semantic_slide(
            {**base, "role": "自定义结构页"},
            index=1,
            density="light",
            usable_fact_ids={"F001"},
        )
        self.assertEqual("自定义结构页", custom["role"])
        self.assertFalse(structural)
        with tempfile.TemporaryDirectory() as raw:
            project = Path(raw)
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "not-applicable",
                    }
                ),
                encoding="utf-8",
            )
            schema = planning_completion_schema(project)
        slide_schema = planning_slide_schema(schema, "P01")
        self.assertNotIn("schema", schema["properties"])
        self.assertNotIn("slides_expected", schema["properties"])
        self.assertNotIn("prototype_mapping", schema["properties"])
        self.assertEqual(
            ["title", "key_message", "fact_ids", "visual_intent"],
            slide_schema["required"],
        )
        self.assertNotIn("role", slide_schema["properties"])
        self.assertNotIn("evidence", slide_schema["properties"])
        self.assertNotIn("slide_number", slide_schema["properties"])
        self.assertNotIn("supporting_fact_ids", slide_schema["properties"])

    @classmethod
    def setUpClass(cls) -> None:
        cls.gate = load_gate_module()
        cls.selector = load_selector_module()
        cls.catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
        cls.contract = CONTRACT_PATH.read_text(encoding="utf-8")
        cls.blocks = json_blocks_after_heading(
            cls.contract,
            "#### 确定性字段与最小合法结构",
        )

    def test_documented_coverage_enums_match_gate_constants(self) -> None:
        documented = self.blocks[0]
        self.assertEqual(sorted(self.gate.ROUTES), sorted(documented["route"]))
        self.assertEqual(
            sorted(self.gate.TOPIC_STATUS),
            sorted(documented["required_topics[].status"]),
        )
        self.assertEqual(["pass"], documented["gate_status"])

    def test_professional_route_catalog_has_exact_supported_roster(self) -> None:
        self.assertEqual(
            [
                "company-research-report",
                "market-research-report",
                "competitive-analysis",
                "map-industry-chain",
                "finding-market-comparable-cases",
                "find-ma-comparable-transactions",
                "comps-analysis",
            ],
            [route["skill_id"] for route in self.catalog["routes"]],
        )
        removed_gap_types = {
            "china_entity_identity",
            "equity_structure",
            "company_personnel",
            "commercial_registry_risk",
            "investment_terms",
            "shareholder_agreement_terms",
            "term_sheet_terms",
            "due_diligence_findings",
            "red_flags",
            "open_diligence_items",
        }
        self.assertTrue(removed_gap_types.isdisjoint(context_gap_types()))

    def test_context_package_template_fact_status_matches_compiler(self) -> None:
        template = context_package_contract_template()
        fact_contract = template["field_contract"]["fact_item"]
        self.assertEqual(
            ["verified", "qualified", "unverified", "conflicted"],
            fact_contract["status"],
        )
        self.assertIn("required non-empty", fact_contract["evidence_requirement"])

    def test_create_contract_template_exposes_complete_semantic_shape(self) -> None:
        template = create_contract_template("direct-create", 2, "disabled")
        contract = template["field_contract"]

        self.assertNotIn("recommendation_rationale_keys", contract)
        self.assertIn("template_adherence", contract["compiler_owned"])
        self.assertNotIn(
            "recommendation_rationales.template_adherence",
            contract["compiler_owned"],
        )
        self.assertNotIn("template_adherence", contract)
        self.assertEqual("not-applicable", template["template_adherence"])
        self.assertEqual("general", template["presentation_profile"])
        self.assertEqual("standard", template["information_density"])
        self.assertEqual(
            ["finance-dense", "standard", "roadshow-lean", "custom"],
            contract["information_density"],
        )
        self.assertIn(
            "investment-bank-pitch defaults to finance-dense",
            contract["template_invariants"]["information_density"],
        )
        self.assertIn(
            "native template constraints remain authoritative",
            contract["template_invariants"]["information_density"],
        )
        self.assertEqual(
            ["gap", "reason"],
            contract["preliminary_gap_item"]["required_text"],
        )
        self.assertNotIn("confirmation", contract)
        self.assertNotIn("confirmation", template)
        self.assertNotIn("recommendation_rationales", template)

    def test_minimal_coverage_example_uses_gate_shape(self) -> None:
        example = self.blocks[1]
        self.assertIn(example["route"], self.gate.ROUTES)
        self.assertEqual("pass", example["gate_status"])
        self.assertEqual([], example["blocking_gaps"])
        topic = example["required_topics"][0]
        self.assertTrue(topic["topic_id"])
        self.assertIn(topic["status"], self.gate.TOPIC_STATUS)
        self.assertTrue(topic["supporting_fact_ids"])
        self.assertIsInstance(topic["resolved_gap_ids"], list)

    def test_ambiguous_combined_status_is_not_allowed(self) -> None:
        self.assertNotIn("covered-with-limitation", self.gate.TOPIC_STATUS)
        self.assertIn("covered-with-limitation", self.contract)
        self.assertIn("`critical` 主题不能使用该状态", self.contract)

    def test_research_fact_and_evidence_examples_have_canonical_roots(self) -> None:
        blocks = json_blocks_after_heading(
            self.contract,
            "#### 研究、事实与证据文件的完整根结构",
        )
        self.assertEqual(3, len(blocks))
        research_plan, facts, evidence_map = blocks
        self.assertIsInstance(research_plan["questions"], list)
        self.assertEqual("Q01", research_plan["questions"][0]["question_id"])
        self.assertIsInstance(facts["facts"], list)
        self.assertEqual("verified", facts["facts"][0]["status"])
        self.assertIsInstance(evidence_map["sources"], list)
        self.assertIsInstance(evidence_map["mappings"], list)
        self.assertEqual(
            evidence_map["sources"][0]["source_id"],
            evidence_map["mappings"][0]["source_id"],
        )

    def select_route(
        self,
        workflow_route: str,
        gap_types: list[str],
        user_request: str = "生成演示文稿",
    ) -> dict:
        spec, assessment, research_plan = route_inputs(workflow_route, gap_types)
        return self.selector.build_route_plan(
            spec,
            assessment,
            research_plan,
            self.catalog,
            {},
            user_request,
        )

    def test_direct_create_uses_bounded_research_for_page_scoped_company_gaps(self) -> None:
        result = self.select_route(
            "direct-create",
            ["company_profile", "business_model", "company_risk"],
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])
        self.assertEqual([], result["selected_tasks"])

    def test_direct_create_keeps_ordinary_market_size_bounded(self) -> None:
        result = self.select_route(
            "direct-create",
            ["market_size", "market_trend", "market_driver", "market_risk"],
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])
        self.assertEqual([], result["selected_tasks"])

    def test_direct_create_rejects_unrequested_market_methodology_skill(self) -> None:
        result = self.select_route(
            "direct-create",
            ["market_research_methodology"],
        )
        self.assertEqual("failed", result["status"])
        self.assertEqual("research-build", result["route"])
        self.assertEqual([], result["selected_tasks"])
        self.assertIn(
            "professional Skill market-research-report requires an exact mention",
            "\n".join(result["failures"]),
        )

    def test_exact_market_research_skill_id_is_the_only_professional_trigger(self) -> None:
        result = self.select_route(
            "full-create",
            ["market_trend", "competitive_landscape", "industry_chain"],
            "请使用 market-research-report 这个 skill 做研究，再生成 PPT。",
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("research-build", result["route"])
        self.assertEqual(["market-research-report"], result["explicit_professional_skill_ids"])
        self.assertEqual(["G02", "G03"], result["bounded_gap_ids"])
        self.assertEqual(1, len(result["selected_tasks"]))
        self.assertEqual(
            ["G01"],
            result["selected_tasks"][0]["gap_ids"],
        )
        self.assertEqual(
            ["market-research-report"],
            [task["skill_id"] for task in result["selected_tasks"]],
        )

    def test_ordinary_competitor_benchmark_does_not_spawn_professional_research(self) -> None:
        result = self.select_route(
            "full-create",
            ["market_size", "competitive_landscape", "competitor_benchmark"],
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])
        self.assertEqual(["G01", "G02", "G03"], result["bounded_gap_ids"])
        self.assertEqual([], result["selected_tasks"])

    def test_exact_competitive_skill_id_routes_only_its_compatible_gaps(self) -> None:
        result = self.select_route(
            "full-create",
            ["market_trend", "competitor_benchmark"],
            "请使用 competitive-analysis 做同业对比。",
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("research-build", result["route"])
        self.assertEqual(["competitive-analysis"], result["explicit_professional_skill_ids"])
        self.assertEqual(["G01"], result["bounded_gap_ids"])
        self.assertEqual(
            ["competitive-analysis"],
            [task["skill_id"] for task in result["selected_tasks"]],
        )
        self.assertEqual(["G02"], result["selected_tasks"][0]["gap_ids"])

    def test_natural_language_market_research_request_does_not_trigger_professional_skill(self) -> None:
        result = self.select_route(
            "full-create",
            ["market_size", "market_trend"],
            "请做一份行业深度研究，分析市场规模和未来趋势。",
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])
        self.assertEqual([], result["explicit_professional_skill_ids"])
        self.assertEqual(["G01", "G02"], result["bounded_gap_ids"])
        self.assertEqual([], result["selected_tasks"])

    def test_semantic_context_contract_compiles_ids_questions_and_route(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "material_policy": {"external_research": "required"},
                    }
                ),
                encoding="utf-8",
            )
            (project / "intake_assessment.json").write_text(
                json.dumps(
                    {
                        "user_request": "生成两页公司介绍",
                        "material_inventory": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            (project / "analysis/context_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "criticality": "critical",
                                "gaps": [
                                    {
                                        "gap_type": "company_profile",
                                        "objective": "核验公司定位与产品",
                                        "question": "公司定位和核心产品是什么？",
                                    }
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            result = ProjectManager().compile_context_plan(project)

            assessment = json.loads(
                (project / "context_assessment.json").read_text(encoding="utf-8")
            )
            research = json.loads(
                (project / "research_plan.json").read_text(encoding="utf-8")
            )
            self.assertEqual("T01", assessment["required_topics"][0]["topic_id"])
            self.assertEqual("G01", assessment["gaps"][0]["gap_id"])
            self.assertEqual("Q01", research["questions"][0]["question_id"])
            self.assertEqual("bounded-research", result["route"])

    def test_full_create_context_compiler_normalizes_shorthand_and_dispatches_once(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "material_policy": {"external_research": "required"},
                    }
                ),
                encoding="utf-8",
            )
            (project / "intake_assessment.json").write_text(
                json.dumps(
                    {
                        "user_request": (
                            "请使用 market-research-report 这个 skill 做研究，"
                            "再生成完整演示文稿。"
                        ),
                        "material_inventory": [],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            topic_specs = [
                ("公司", "company-profile"),
                ("市场", "market-research"),
                ("竞争", "competitive-landscape"),
                ("产业链", "industry-chain"),
            ]
            (project / "analysis/context_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": topic,
                                "criticality": "critical",
                                "gap_type": gap_type,
                                "objective": f"核验{topic}事实",
                                "source_scope": "public_research",
                            }
                            for topic, gap_type in topic_specs
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )

            result = ProjectManager().compile_context_plan(project)

            self.assertEqual("research-build", result["route"])
            self.assertEqual("run-research-wave", result["next_action"])
            self.assertEqual(["G01", "G03", "G04"], result["bounded_gap_ids"])
            self.assertEqual(["market-research-report"], [
                item["skill_id"] for item in result["selected_tasks"]
            ])
            self.assertEqual(1, len(result["dispatches"]))
            self.assertEqual(["main"], [
                item["work_mode"] for item in result["dispatches"]
            ])
            self.assertEqual(
                1,
                result["dispatches"][0]["research_budget"]["deck"]["question_count"],
            )
            assessment = json.loads(
                (project / "context_assessment.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                ["company_profile", "market_research", "competitive_landscape", "industry_chain"],
                [item["gap_type"] for item in assessment["gaps"]],
            )
            self.assertTrue(
                all(item["source_scope"] == "public-research" for item in assessment["gaps"])
            )
            research = json.loads(
                (project / "research_plan.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                [f"核验{topic}事实" for topic, _ in topic_specs],
                [item["question"] for item in research["questions"]],
            )
            dispatched_task_ids = [
                task_id
                for dispatch in result["dispatches"]
                for task_id in dispatch["task_ids"]
            ]
            selected_task_ids = [item["task_id"] for item in result["selected_tasks"]]
            self.assertCountEqual(selected_task_ids, dispatched_task_ids)
            self.assertEqual(len(dispatched_task_ids), len(set(dispatched_task_ids)))
            for dispatch in result["dispatches"]:
                payload = json.loads(
                    Path(dispatch["dispatch_path"]).read_text(encoding="utf-8")
                )
                self.assertEqual(1, payload["research_budget"]["deck"]["question_count"])
                self.assertEqual(3, payload["research_budget"]["deck"]["max_work_items"])
                self.assertEqual(3, payload["research_budget"]["agent"]["default_web_batch_size"])
                absolute_limits = {
                    "target_seconds",
                    "hard_seconds",
                    "single_critical_extension_seconds",
                    "max_external_operations",
                    "max_sources",
                    "max_facts",
                    "stop_on_first_reached_limit",
                }
                self.assertFalse(absolute_limits & set(payload["research_budget"]["deck"]))
                self.assertFalse(absolute_limits & set(payload["research_budget"]["agent"]))
                self.assertEqual(dispatch["work_mode"], payload["work_mode"])
                self.assertIn(
                    "directly to its declared absolute required_output",
                    payload["work_instruction"],
                )
                self.assertIn("valid JSON literals", payload["work_instruction"])
                self.assertEqual(
                    {
                        "schema",
                        "dispatch_id",
                        "work_mode",
                        "work_instruction",
                        "tasks",
                        "research_budget",
                    },
                    set(payload),
                )
                for task in payload["tasks"]:
                    self.assertTrue(task["output_root"].endswith(task["task_id"]))
                    self.assertTrue(task["questions"])
                    self.assertEqual(
                        {"research", "facts", "sources"},
                        set(task["required_outputs"]),
                    )
                    self.assertEqual(
                        "catalyst.ppt-context-member-facts.v1",
                        task["output_contract"]["facts.json"]["schema"],
                    )
                    self.assertTrue(Path(task["output_root"]).is_dir())

    def test_context_plan_route_failure_restores_prior_canonical_inputs(self) -> None:
        for prior_exists in (False, True):
            with self.subTest(prior_exists=prior_exists):
                with tempfile.TemporaryDirectory() as directory:
                    project = Path(directory)
                    (project / "analysis").mkdir()
                    (project / "presentation_spec.json").write_text(
                        json.dumps(
                            {
                                "workflow_route": "full-create",
                                "material_policy": {
                                    "external_research": "prohibited"
                                },
                            }
                        ),
                        encoding="utf-8",
                    )
                    (project / "intake_assessment.json").write_text(
                        json.dumps(
                            {
                                "user_request": "生成市场分析演示文稿",
                                "material_inventory": [],
                            },
                            ensure_ascii=False,
                        ),
                        encoding="utf-8",
                    )
                    (project / "analysis/context_contract.json").write_text(
                        json.dumps(
                            {
                                "schema": "catalyst.ppt-context-contract.v1",
                                "topics": [
                                    {
                                        "topic": "市场",
                                        "gap_type": "market_research",
                                        "objective": "核验市场事实",
                                    }
                                ],
                            },
                            ensure_ascii=False,
                        ),
                        encoding="utf-8",
                    )
                    assessment_path = project / "context_assessment.json"
                    research_path = project / "research_plan.json"
                    prior_assessment = b'{"prior":"assessment"}\n'
                    prior_research = b'{"prior":"research"}\n'
                    if prior_exists:
                        assessment_path.write_bytes(prior_assessment)
                        research_path.write_bytes(prior_research)

                    with self.assertRaisesRegex(
                        RuntimeError,
                        "external research is prohibited",
                    ):
                        ProjectManager().compile_context_plan(project)

                    self.assertEqual(prior_exists, assessment_path.exists())
                    self.assertEqual(prior_exists, research_path.exists())
                    if prior_exists:
                        self.assertEqual(prior_assessment, assessment_path.read_bytes())
                        self.assertEqual(prior_research, research_path.read_bytes())

    def test_context_plan_publish_rolls_back_partial_dispatch_and_can_retry(self) -> None:
        for failure_target in ("dispatch", "route"):
            for prior_exists in (False, True):
                with self.subTest(
                    failure_target=failure_target,
                    prior_exists=prior_exists,
                ), tempfile.TemporaryDirectory() as directory:
                    project = Path(directory)
                    (project / "analysis").mkdir()
                    (project / "presentation_spec.json").write_text(
                        json.dumps(
                            {
                                "workflow_route": "full-create",
                                "material_policy": {"external_research": "required"},
                                "length": {"mode": "fixed", "slides": 10},
                            }
                        ),
                        encoding="utf-8",
                    )
                    (project / "intake_assessment.json").write_text(
                        json.dumps(
                            {
                                "user_request": (
                                    "请使用 market-research-report 这个 skill 核验市场事实"
                                ),
                                "material_inventory": [],
                            },
                            ensure_ascii=False,
                        ),
                        encoding="utf-8",
                    )
                    (project / "analysis/context_contract.json").write_text(
                        json.dumps(
                            {
                                "schema": "catalyst.ppt-context-contract.v1",
                                "topics": [
                                    {
                                        "topic": "市场",
                                        "gap_type": "market_research",
                                        "objective": "核验市场事实",
                                    },
                                ],
                            },
                            ensure_ascii=False,
                        ),
                        encoding="utf-8",
                    )
                    assessment_path = project / "context_assessment.json"
                    research_path = project / "research_plan.json"
                    prior_assessment = b'{"prior":"assessment"}\n'
                    prior_research = b'{"prior":"research"}\n'
                    if prior_exists:
                        assessment_path.write_bytes(prior_assessment)
                        research_path.write_bytes(prior_research)
                    route_path = (
                        project
                        / "analysis/context-orchestration/context_route_plan.json"
                    )
                    dispatch_dir = project / "analysis/context-orchestration/dispatches"
                    dispatch_path = dispatch_dir / "research-01.dispatch.json"
                    prior_route = b'{"prior":"route"}\n'
                    prior_dispatch = b'{"prior":"dispatch"}\n'
                    if prior_exists:
                        dispatch_dir.mkdir(parents=True)
                        route_path.write_bytes(prior_route)
                        dispatch_path.write_bytes(prior_dispatch)
                    real_write_json_atomic = PROJECT_MANAGER.write_json_atomic

                    def fail_after_publish(path: Path, payload: object) -> None:
                        real_write_json_atomic(path, payload)
                        should_fail = (
                            failure_target == "dispatch"
                            and path.name == "research-01.dispatch.json"
                        ) or (
                            failure_target == "route"
                            and path.name == "context_route_plan.json"
                        )
                        if should_fail:
                            self.assertEqual(
                                prior_exists or failure_target == "route",
                                route_path.exists(),
                            )
                            self.assertTrue(dispatch_path.is_file())
                            raise OSError(
                                f"injected {failure_target} publish failure"
                            )

                    with mock.patch.object(
                        PROJECT_MANAGER,
                        "write_json_atomic",
                        side_effect=fail_after_publish,
                    ):
                        with self.assertRaisesRegex(
                            OSError,
                            f"injected {failure_target} publish failure",
                        ):
                            ProjectManager().compile_context_plan(project)

                    self.assertEqual(prior_exists, assessment_path.exists())
                    self.assertEqual(prior_exists, research_path.exists())
                    if prior_exists:
                        self.assertEqual(prior_assessment, assessment_path.read_bytes())
                        self.assertEqual(prior_research, research_path.read_bytes())
                        self.assertEqual(prior_route, route_path.read_bytes())
                        self.assertEqual(prior_dispatch, dispatch_path.read_bytes())
                    else:
                        self.assertFalse(route_path.exists())
                        self.assertEqual(
                            [], list(dispatch_dir.glob("research-*.dispatch.json"))
                        )

                    result = ProjectManager().compile_context_plan(project)

                    self.assertEqual("research-build", result["route"])
                    self.assertEqual(1, len(result["dispatches"]))
                    self.assertTrue(route_path.is_file())
                    self.assertEqual(
                        ["research-01.dispatch.json"],
                        sorted(
                            path.name
                            for path in dispatch_dir.glob("research-*.dispatch.json")
                        ),
                    )

    def test_research_build_budget_uses_questions_not_page_count(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            route_path = project / "analysis/context-orchestration/context_route_plan.json"
            route_path.parent.mkdir(parents=True)
            route_path.write_text("{}\n", encoding="utf-8")
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "length": {"mode": "fixed", "slides": 2},
                        "information_density": "finance-dense",
                        "template_adherence": "brand-recompose",
                    }
                ),
                encoding="utf-8",
            )
            route_plan = {
                "route": "research-build",
                "selected_tasks": [
                    {
                        "task_id": "CTX-01",
                        "skill_id": "company-research-report",
                        "question_ids": ["Q01"],
                    }
                ],
            }
            research_plan = {
                "questions": [
                    {
                        "question_id": "Q01",
                        "question": "核验公司收入",
                        "completion_criteria": ["获得可追溯事实"],
                    }
                ]
            }

            receipts = PROJECT_MANAGER.build_context_dispatches(
                project,
                route_path,
                route_plan,
                research_plan,
            )

            budget = receipts[0]["research_budget"]["deck"]
            self.assertEqual(2, budget["slide_count"])
            self.assertEqual(1, budget["question_count"])
            self.assertEqual(
                "canonical-questions-only-no-absolute-ceiling",
                budget["scope_semantics"],
            )
            self.assertEqual(
                3,
                receipts[0]["research_budget"]["agent"]["default_web_batch_size"],
            )
            self.assertEqual("finance-dense", json.loads(
                (project / "presentation_spec.json").read_text(encoding="utf-8")
            )["information_density"])

    def test_one_page_with_four_questions_keeps_question_bounded_scope(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            route_path = project / "analysis/context-orchestration/context_route_plan.json"
            route_path.parent.mkdir(parents=True)
            route_path.write_text("{}\n", encoding="utf-8")
            (project / "presentation_spec.json").write_text(
                json.dumps({"length": {"mode": "fixed", "slides": 1}}),
                encoding="utf-8",
            )
            question_ids = [f"Q{index:02d}" for index in range(1, 5)]
            route_plan = {
                "route": "research-build",
                "selected_tasks": [
                    {
                        "task_id": "CTX-01",
                        "skill_id": "market-research-report",
                        "question_ids": question_ids,
                    }
                ],
            }
            research_plan = {
                "questions": [
                    {
                        "question_id": question_id,
                        "question": f"核验问题 {question_id}",
                        "completion_criteria": ["获得可追溯事实"],
                    }
                    for question_id in question_ids
                ]
            }

            receipts = PROJECT_MANAGER.build_context_dispatches(
                project,
                route_path,
                route_plan,
                research_plan,
            )

            budget = receipts[0]["research_budget"]["deck"]
            self.assertEqual(1, budget["slide_count"])
            self.assertEqual(4, budget["question_count"])
            self.assertEqual(
                "canonical-questions-only-no-absolute-ceiling",
                budget["scope_semantics"],
            )
            self.assertNotIn("target_seconds", budget)
            self.assertNotIn("fact_range", budget)

    def test_member_receipts_are_compiled_from_route_and_actual_outputs(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            orchestration = project / "analysis/context-orchestration"
            work = orchestration / "member-work/CTX-01"
            work.mkdir(parents=True)
            route = {
                "route": "research-build",
                "selected_tasks": [
                    {
                        "task_id": "CTX-01",
                        "skill_id": "market-research-report",
                        "required_capability": "skill.market-research-report",
                        "gap_ids": ["G01"],
                        "question_ids": ["Q01"],
                    }
                ],
            }
            (orchestration / "context_route_plan.json").write_text(
                json.dumps(route),
                encoding="utf-8",
            )
            (work / "research.md").write_text(
                "# Research\n\nQ01：公司定位已核验。[SRC-01]\n",
                encoding="utf-8",
            )
            (work / "sources.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-sources.v1",
                        "task_id": "CTX-01",
                        "sources": [
                            {
                                "source_key": "SRC-01",
                                "title": "Official profile",
                                "url_or_file": "https://example.com/about",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (work / "facts.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-facts.v1",
                        "task_id": "CTX-01",
                        "facts": [
                            {
                                "fact_key": "F-01",
                                "claim": "Company profile verified",
                                "question_ids": ["Q01"],
                                "source_keys": ["SRC-01"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            result = ProjectManager().compile_context_receipts(project)

            receipt = json.loads(
                (orchestration / "member-receipts/CTX-01.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("completed", result["status"])
            self.assertEqual(["G01"], receipt["resolved_gap_ids"])
            self.assertEqual(3, len(receipt["outputs"]))
            normalized = json.loads(
                Path(result["normalized_members"]).read_text(encoding="utf-8")
            )
            self.assertEqual("catalyst.ppt-context-member-normalized.v1", normalized["schema"])
            self.assertEqual(1, len(normalized["sources"]))
            self.assertEqual(1, len(normalized["facts"]))

    def test_member_receipts_close_with_supporting_budget_gap_but_not_critical_gap(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            orchestration = project / "analysis/context-orchestration"
            work = orchestration / "member-work/CTX-01"
            work.mkdir(parents=True)
            (orchestration / "context_route_plan.json").write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [
                            {
                                "task_id": "CTX-01",
                                "skill_id": "market-research-report",
                                "required_capability": "skill.market-research-report",
                                "gap_ids": ["G01", "G02"],
                                "question_ids": ["Q01", "Q02"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                json.dumps(
                    {
                        "questions": [
                            {"question_id": "Q01", "gap_id": "G01", "criticality": "critical"},
                            {"question_id": "Q02", "gap_id": "G02", "criticality": "supporting"},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (work / "research.md").write_text(
                "Q01 is answered by SRC-01. Q02 remains a supporting limitation after the bounded scope is complete.\n",
                encoding="utf-8",
            )
            (work / "sources.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-sources.v1",
                        "task_id": "CTX-01",
                        "sources": [
                            {"source_key": "SRC-01", "title": "Official", "url_or_file": "https://example.com"}
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (work / "facts.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-facts.v1",
                        "task_id": "CTX-01",
                        "facts": [
                            {
                                "fact_key": "F-01",
                                "claim": "Critical fact",
                                "question_ids": ["Q01"],
                                "source_keys": ["SRC-01"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            ProjectManager().compile_context_receipts(project)
            receipt = json.loads(
                (orchestration / "member-receipts/CTX-01.json").read_text(encoding="utf-8")
            )
            self.assertEqual(["G01"], receipt["resolved_gap_ids"])
            self.assertEqual(["G02"], receipt["unresolved_gap_ids"])
            self.assertEqual(["Q02"], receipt["budget_exhausted_supporting_question_ids"])

            route_plan = json.loads(
                (orchestration / "context_route_plan.json").read_text(encoding="utf-8")
            )
            failures: list[str] = []
            self.gate.validate_receipts(project.resolve(), route_plan, failures)
            self.assertEqual([], failures)

            research_plan = json.loads(
                (project / "research_plan.json").read_text(encoding="utf-8")
            )
            research_plan["questions"][1]["criticality"] = "critical"
            (project / "research_plan.json").write_text(
                json.dumps(research_plan),
                encoding="utf-8",
            )
            failures = []
            self.gate.validate_receipts(project.resolve(), route_plan, failures)
            self.assertTrue(
                any("cannot budget-exhaust critical question Q02" in item for item in failures)
            )

    def test_supporting_only_member_can_close_with_empty_budget_exhausted_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            orchestration = project / "analysis/context-orchestration"
            work = orchestration / "member-work/CTX-01"
            work.mkdir(parents=True)
            route_plan = {
                "route": "research-build",
                "selected_tasks": [
                    {
                        "task_id": "CTX-01",
                        "skill_id": "market-research-report",
                        "required_capability": "skill.market-research-report",
                        "gap_ids": ["G01"],
                        "question_ids": ["Q01"],
                    }
                ],
            }
            (orchestration / "context_route_plan.json").write_text(
                json.dumps(route_plan),
                encoding="utf-8",
            )
            (project / "research_plan.json").write_text(
                json.dumps(
                    {
                        "questions": [
                            {
                                "question_id": "Q01",
                                "gap_id": "G01",
                                "criticality": "supporting",
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (work / "research.md").write_text(
                "Q01 has no reliable evidence within the research budget; accepted as a supporting limitation.\n",
                encoding="utf-8",
            )
            (work / "sources.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-sources.v1",
                        "task_id": "CTX-01",
                        "sources": [],
                    }
                ),
                encoding="utf-8",
            )
            (work / "facts.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-facts.v1",
                        "task_id": "CTX-01",
                        "facts": [],
                    }
                ),
                encoding="utf-8",
            )

            result = ProjectManager().compile_context_receipts(project)
            receipt = json.loads(
                (orchestration / "member-receipts/CTX-01.json").read_text(encoding="utf-8")
            )
            self.assertEqual("completed", result["status"])
            self.assertEqual([], receipt["resolved_gap_ids"])
            self.assertEqual(["G01"], receipt["unresolved_gap_ids"])
            failures: list[str] = []
            self.gate.validate_receipts(project.resolve(), route_plan, failures)
            self.assertEqual([], failures)

    def test_member_receipts_reject_raw_arrays_missing_questions_and_bad_sources(self) -> None:
        def prepare(root: Path) -> tuple[Path, Path]:
            project = root / "project"
            orchestration = project / "analysis/context-orchestration"
            work = orchestration / "member-work/CTX-01"
            work.mkdir(parents=True)
            (orchestration / "context_route_plan.json").write_text(
                json.dumps(
                    {
                        "route": "research-build",
                        "selected_tasks": [
                            {
                                "task_id": "CTX-01",
                                "skill_id": "market-research-report",
                                "required_capability": "skill.market-research-report",
                                "gap_ids": ["G01"],
                                "question_ids": ["Q01"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (work / "research.md").write_text(
                "Q01 conclusion [SRC-01]\n", encoding="utf-8"
            )
            (work / "facts.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-facts.v1",
                        "task_id": "CTX-01",
                        "facts": [
                            {
                                "fact_key": "F-01",
                                "claim": "Claim",
                                "question_ids": ["Q01"],
                                "source_keys": ["SRC-01"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (work / "sources.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-member-sources.v1",
                        "task_id": "CTX-01",
                        "sources": [
                            {
                                "source_key": "SRC-01",
                                "title": "Source",
                                "url_or_file": "https://example.com",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            return project, work

        with self.subTest("raw-array"), tempfile.TemporaryDirectory() as directory:
            project, work = prepare(Path(directory))
            (work / "sources.json").write_text("[]\n", encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "root contract"):
                ProjectManager().compile_context_receipts(project)

        with self.subTest("missing-question"), tempfile.TemporaryDirectory() as directory:
            project, work = prepare(Path(directory))
            facts = json.loads((work / "facts.json").read_text(encoding="utf-8"))
            facts["facts"][0]["question_ids"] = []
            (work / "facts.json").write_text(json.dumps(facts), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "question references"):
                ProjectManager().compile_context_receipts(project)

        with self.subTest("bad-source"), tempfile.TemporaryDirectory() as directory:
            project, work = prepare(Path(directory))
            facts = json.loads((work / "facts.json").read_text(encoding="utf-8"))
            facts["facts"][0]["source_keys"] = ["SRC-404"]
            (work / "facts.json").write_text(json.dumps(facts), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "source references"):
                ProjectManager().compile_context_receipts(project)

    def test_semantic_context_package_compiles_fact_ids_evidence_and_coverage(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            spec_path = project / "presentation_spec.json"
            spec_path.write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "material_policy": {"external_research": "required"},
                    }
                ),
                encoding="utf-8",
            )
            (project / "intake_assessment.json").write_text(
                json.dumps({"material_inventory": []}),
                encoding="utf-8",
            )
            (project / "analysis/preference_confirmation_report.json").write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "presentation_spec_sha256": sha256_file(spec_path),
                    }
                ),
                encoding="utf-8",
            )
            (project / "analysis/context_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "gaps": [
                                    {
                                        "gap_type": "company_profile",
                                        "objective": "核验公司定位",
                                        "question": "公司定位是什么？",
                                    }
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            ProjectManager().compile_context_plan(project)
            (project / "research_manuscript.md").write_text(
                "# Research\n\nCompany profile verified.\n",
                encoding="utf-8",
            )
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "semantic_completion_sha256": "a" * 64,
                        "sources": [
                            {
                                "source_key": "official",
                                "title": "Official",
                                "url_or_file": "https://example.com",
                            }
                        ],
                        "facts": [
                            {
                                "fact_key": "company",
                                "claim": "Company investment reached 339 hundred-million USD in 2024",
                                "status": "verified",
                                "fact_type": "researched",
                                "period": "2024",
                                "unit": "hundred-million USD",
                                "value": 339,
                                "unit_conversions": [
                                    {
                                        "source_value": 33.9,
                                        "source_unit": "USD billion",
                                        "operation": "multiply",
                                        "factor": 10,
                                        "result_value": 339,
                                        "result_unit": "hundred-million USD",
                                    }
                                ],
                                "evidence": [
                                    {
                                        "source_key": "official",
                                        "locator": "about",
                                        "supports": "Company investment reached USD 33.9 billion in 2024",
                                    }
                                ],
                            },
                            {
                                "fact_key": "company_derived",
                                "claim": "Company profile is decision-relevant",
                                "status": "qualified",
                                "fact_type": "derived",
                                "input_fact_keys": ["company"],
                                "derivation": {
                                    "method": "qualitative classification from the verified profile"
                                },
                            },
                        ],
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_keys": ["company_derived"],
                            }
                        ],
                        "contradictions": [],
                        "stale_items": [],
                        "accepted_limitations": [],
                    }
                ),
                encoding="utf-8",
            )

            contract_path = project / "analysis/context_package_contract.json"
            valid_contract = json.loads(contract_path.read_text(encoding="utf-8"))
            closed_nodes = (
                ("root", ("semantic_equivalence",)),
                ("fact", ("facts", 0, "semantic_equivalence")),
                (
                    "evidence",
                    ("facts", 0, "evidence", 0, "semantic_equivalence"),
                ),
                (
                    "conversion",
                    ("facts", 0, "unit_conversions", 0, "semantic_equivalence"),
                ),
                ("topic", ("topics", 0, "semantic_equivalence")),
            )
            for node, key_path in closed_nodes:
                with self.subTest(closed_node=node):
                    for output_name in (
                        "facts.json",
                        "evidence_map.json",
                        "coverage_report.json",
                    ):
                        output_path = project / output_name
                        if output_path.exists():
                            output_path.unlink()
                    invalid_contract = json.loads(json.dumps(valid_contract))
                    target = invalid_contract
                    for key in key_path[:-1]:
                        target = target[key]
                    target[key_path[-1]] = "invented"
                    contract_path.write_text(
                        json.dumps(invalid_contract), encoding="utf-8"
                    )
                    with self.assertRaisesRegex(ValueError, "unexpected field"):
                        ProjectManager().compile_context_package(project)
                    self.assertFalse((project / "facts.json").exists())
                    self.assertFalse((project / "evidence_map.json").exists())

            contract_path.write_text(json.dumps(valid_contract), encoding="utf-8")

            result = ProjectManager().compile_context_package(project)

            facts = json.loads((project / "facts.json").read_text(encoding="utf-8"))
            evidence = json.loads(
                (project / "evidence_map.json").read_text(encoding="utf-8")
            )
            self.assertEqual("ready-for-planning", result["status"])
            self.assertEqual("F001", facts["facts"][0]["id"])
            self.assertEqual(
                10,
                facts["facts"][0]["unit_conversions"][0]["factor"],
            )
            self.assertEqual(
                ["F001"],
                facts["facts"][1]["derivation"]["input_fact_ids"],
            )
            self.assertEqual("S001", evidence["sources"][0]["source_id"])
            coverage = json.loads(
                (project / "coverage_report.json").read_text(encoding="utf-8")
            )
            self.assertEqual(
                ["G01"], coverage["required_topics"][0]["resolved_gap_ids"]
            )
            self.assertEqual([], coverage["blocking_gaps"])
            derived_mappings = [
                item
                for item in evidence["mappings"]
                if item.get("fact_id") == "F002"
            ]
            self.assertEqual(1, len(derived_mappings))
            self.assertEqual("derived-lineage", derived_mappings[0]["evidence_kind"])
            self.assertEqual("S001", derived_mappings[0]["source_id"])
            fact_by_id, mapped = planning_fact_index(project)
            self.assertIn("F002", fact_by_id)
            self.assertIn("F002", mapped)
            self.assertEqual("passed", json.loads(
                (project / "analysis/context_package_report.json").read_text(
                    encoding="utf-8"
                )
            )["status"])

            completion_schema = CONTEXT_AUTHORITY.context_package_completion_schema(project)
            examples = completion_schema["properties"]["facts"]["examples"]
            self.assertEqual(2, len(examples))
            fully_registered = [{
                **examples[0][0], "fact_key": "size-and-growth",
                "claim": "2025年市场规模100亿元，同比增长10%。",
                "value": "100亿元 / 10%", "unit": "亿元 / %",
            }]
            equivalent = [{
                **examples[0][0], "fact_key": "converted-size",
                "claim": "2025年市场规模432.84亿元人民币。",
                "value": "approximately 43284", "unit": "million CNY", "period": "2025",
                "evidence": [{
                    **examples[0][0]["evidence"][0],
                    "supports": "2025 revenue: RMB43,284 million.",
                }],
            }]
            for example in [*examples, fully_registered, equivalent]:
                with self.subTest(fact_keys=[fact["fact_key"] for fact in example]):
                    completion = {
                        "sources": [{
                            "source_key": "official", "title": "示例来源",
                            "url_or_file": "https://example.com/outlook",
                        }],
                        "facts": example,
                        "topics": [{
                            "topic_id": "T01", "status": "covered",
                            "supporting_fact_keys": [fact["fact_key"] for fact in example],
                        }],
                    }
                    Draft202012Validator(completion_schema).validate(completion)
                    manuscript, contract = CONTEXT_AUTHORITY.canonical_context_package_completion(
                        completion
                    )
                    self.assertEqual([], CONTEXT_AUTHORITY.context_package_semantic_input_issues(
                        project, contract_payload=contract, manuscript_text=manuscript
                    ))
                    (project / "research_manuscript.md").write_text(manuscript, encoding="utf-8")
                    contract_path.write_text(json.dumps(contract), encoding="utf-8")
                    self.assertEqual(
                        "ready-for-planning", ProjectManager().compile_context_package(project)["status"]
                    )
                    rows = compact_planning_fact_index(project)["facts"]
                    self.assertEqual(len(example), len(rows))
                    for fact, row in zip(example, rows):
                        for field in ("claim", "value", "unit", "period"):
                            self.assertEqual(fact[field], row[field])
                    mappings = json.loads((project / "evidence_map.json").read_text())["mappings"]
                    self.assertEqual({"S001"}, {item["source_id"] for item in mappings})
                    if example is equivalent:
                        self.assertEqual("2025 revenue: RMB43,284 million.", mappings[0]["supports"])
                        self.assertNotIn("unit_conversions", rows[0])
                        canonical, _ = planning_fact_index(project)
                        for label, passes in (("2025年规模432.84亿元人民币", True),
                                              ("2025年规模4328.4亿元人民币", False),
                                              ("2026年规模432.84亿元人民币", False)):
                            bound = {"content_surface": {"numeric_anchors": [{"fact_ids": ["F001"], "label": label}]}}
                            issues = slide_evidence_binding_issues(bound, prefix="P02", fact_by_id=canonical)
                            self.assertEqual(passes, not issues, issues)
                    self.assertEqual(
                        {row["id"] for row in rows}, {item["fact_id"] for item in mappings}
                    )

    def test_context_compiler_canonicalizes_limited_and_gate_rejects_critical_limitations(self) -> None:
        def prepare(project: Path, criticality: str) -> None:
            (project / "analysis").mkdir(parents=True)
            spec_path = project / "presentation_spec.json"
            spec_path.write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "material_policy": {"external_research": "allowed"},
                    }
                ),
                encoding="utf-8",
            )
            (project / "intake_assessment.json").write_text(
                json.dumps({"material_inventory": []}),
                encoding="utf-8",
            )
            (project / "analysis/preference_confirmation_report.json").write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "presentation_spec_sha256": sha256_file(spec_path),
                    }
                ),
                encoding="utf-8",
            )
            (project / "analysis/context_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司定位",
                                "criticality": criticality,
                                "gaps": [
                                    {
                                        "gap_type": "company_profile",
                                        "objective": "核验公司定位",
                                        "source_scope": "public-research",
                                    }
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            ProjectManager().compile_context_plan(project)
            (project / "research_manuscript.md").write_text(
                "# Context audit\n", encoding="utf-8"
            )
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "semantic_completion_sha256": "a" * 64,
                        "sources": [
                            {
                                "source_key": "official",
                                "title": "公司官网",
                                "url_or_file": "https://example.com",
                            }
                        ],
                        "facts": [
                            {
                                "fact_key": "positioning",
                                "claim": "公司定位已由官网说明。",
                                "status": "verified",
                                "fact_type": "researched",
                                "evidence": [
                                    {
                                        "source_key": "official",
                                        "locator": "首页",
                                        "supports": "公司定位说明",
                                    }
                                ],
                            }
                        ],
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "limited",
                                "supporting_fact_keys": ["positioning"],
                                "gap": "公开证据不足",
                            }
                        ],
                        "contradictions": [],
                        "stale_items": [],
                        "accepted_limitations": ["公开证据不足"],
                    }
                ),
                encoding="utf-8",
            )

        with self.subTest("supporting"), tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            prepare(project, "supporting")
            result = ProjectManager().compile_context_package(project)
            coverage = json.loads(
                (project / "coverage_report.json").read_text(encoding="utf-8")
            )
            self.assertEqual("ready-for-planning", result["status"])
            self.assertEqual(
                "accepted-limitation",
                coverage["required_topics"][0]["status"],
            )
            self.assertEqual(
                ["G01"], coverage["required_topics"][0]["resolved_gap_ids"]
            )
            self.assertEqual([], coverage["blocking_gaps"])

        with self.subTest("critical"), tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            prepare(project, "critical")
            with self.assertRaisesRegex(
                ValueError,
                "critical topic 'T01' must be covered or blocked",
            ):
                ProjectManager().compile_context_package(project)

    def test_derived_fact_without_method_metadata_fails_before_context_compile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "research_manuscript.md").write_text(
                "# Research\n\nVerified inputs.\n", encoding="utf-8"
            )
            (project / "context_assessment.json").write_text(
                json.dumps({"required_topics": [], "gaps": []}), encoding="utf-8"
            )
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [
                            {
                                "source_key": "official",
                                "title": "Official",
                                "url_or_file": "https://example.com",
                            }
                        ],
                        "facts": [
                            {
                                "fact_key": "input",
                                "claim": "Verified input",
                                "status": "verified",
                                "fact_type": "researched",
                                "evidence": [
                                    {
                                        "source_key": "official",
                                        "locator": "p1",
                                        "supports": "input",
                                    }
                                ],
                            },
                            {
                                "fact_key": "derived",
                                "claim": "Derived conclusion",
                                "status": "qualified",
                                "fact_type": "derived",
                                "input_fact_keys": ["input"],
                            },
                        ],
                        "topics": [],
                    }
                ),
                encoding="utf-8",
            )

            issues = PROJECT_MANAGER.context_package_semantic_input_issues(project)

            self.assertTrue(any("derivation" in item for item in issues))

    def test_context_package_rejects_compiled_fact_ids_in_semantic_input(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis/context-orchestration").mkdir(parents=True)
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [],
                        "facts": [],
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_ids": ["F001"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            (project / "context_assessment.json").write_text(
                json.dumps({"required_topics": [{"topic_id": "T01", "topic": "Company"}]}),
                encoding="utf-8",
            )
            (project / "analysis/context-orchestration/context_route_plan.json").write_text(
                json.dumps({"route": "bounded-research"}),
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text("# Research\n", encoding="utf-8")

            with self.assertRaisesRegex(
                ValueError,
                "semantic contract must use supporting_fact_keys",
            ):
                ProjectManager().compile_context_package(project)

    def test_semantic_planning_contract_compiles_and_passes_direct_scale_gate(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            spec_path = project / "presentation_spec.json"
            spec_path.write_text(
                json.dumps(
                    {
                        "workflow_route": "direct-create",
                        "material_policy": {"external_research": "required"},
                        "information_density": "finance-dense",
                        "length": {"mode": "fixed", "slides": 2},
                        "template_adherence": "not-applicable",
                        "consumption_mode": "balanced",
                        "speaker_notes": "disabled",
                    }
                ),
                encoding="utf-8",
            )
            (project / "intake_assessment.json").write_text(
                json.dumps({"material_inventory": []}),
                encoding="utf-8",
            )
            (project / "analysis/preference_confirmation_report.json").write_text(
                json.dumps(
                    {
                        "status": "passed",
                        "presentation_spec_sha256": sha256_file(spec_path),
                    }
                ),
                encoding="utf-8",
            )
            (project / "analysis/context_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-contract.v1",
                        "topics": [
                            {
                                "topic": "公司研究",
                                "gaps": [
                                    {
                                        "gap_type": "company_profile",
                                        "objective": "核验公司研究事实",
                                        "question": "公司事实是什么？",
                                    }
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            ProjectManager().compile_context_plan(project)
            (project / "research_manuscript.md").write_text(
                "# Research\n\nSix verified facts.\n",
                encoding="utf-8",
            )
            package_contract = {
                "schema": "catalyst.ppt-context-package-contract.v1",
                "sources": [
                    {
                        "source_key": "official",
                        "title": "Official",
                        "url_or_file": "https://example.com",
                    }
                ],
                "facts": [
                    {
                        "fact_key": f"f{index}",
                        "claim": f"Fact {index}",
                        "value": index,
                        "unit": "count",
                        "period": "current",
                        "status": "verified",
                        "fact_type": "researched",
                        "evidence": [
                            {
                                "source_key": "official",
                                "locator": f"section-{index}",
                                "supports": f"fact {index}",
                            }
                        ],
                    }
                    for index in range(1, 9)
                ],
                "topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_keys": [f"f{index}" for index in range(1, 9)],
                    }
                ],
                "contradictions": [],
                "stale_items": [],
                "accepted_limitations": [],
            }
            (project / "analysis/context_package_contract.json").write_text(
                json.dumps(package_contract),
                encoding="utf-8",
            )
            ProjectManager().compile_context_package(project)

            def slide(number: int, fact_ids: list[str]) -> dict:
                return {
                    "title": f"Conclusion {number}",
                    "key_message": f"Key message {number}",
                    "fact_ids": fact_ids,
                    "visual_intent": "Model-authored evidence composition",
                }

            planning = {
                "slides": [
                    slide(1, ["F001", "F002", "F003", "F004"]),
                    slide(2, ["F005", "F006", "F007", "F008"]),
                ],
            }
            (project / "analysis/planning_semantic_input.json").write_text(
                json.dumps(planning),
                encoding="utf-8",
            )

            result = ProjectManager().compile_planning_contract(project)

            self.assertEqual("ready-for-authoring", result["status"])
            self.assertEqual("passed", result["planning_gate"])
            spec_lock = (project / "spec_lock.md").read_text(encoding="utf-8")
            self.assertIn(
                '- font_family: Arial, "Kaiti SC", STKaiti, KaiTi',
                spec_lock,
            )
            self.assertIn("- latin_family: Arial", spec_lock)
            self.assertIn(
                f"- east_asian_family: {default_east_asian_font()}",
                spec_lock,
            )
            self.assertIn("## content_header", spec_lock)
            self.assertIn("- variant: main-title-only", spec_lock)
            self.assertIn("- title_font_family: Arial, \"Kaiti SC\", STKaiti, KaiTi", spec_lock)
            self.assertIn("- rule_shape: rect", spec_lock)
            self.assertIn("- rule_id_prefix: pptx-title-rule-", spec_lock)
            self.assertIn("- title_area: 64,40,1152,104", spec_lock)
            self.assertIn("- title_anchor: 64,76", spec_lock)
            self.assertIn("- rule_geometry: 64,112,1152,2", spec_lock)
            self.assertIn("- annotation: 13", spec_lock)
            self.assertIn("- small_label: 12", spec_lock)
            self.assertIn("- source: 10", spec_lock)
            for role in ("border", "muted_text"):
                self.assertRegex(spec_lock, rf"(?m)^- {role}: #[0-9A-F]{{6}}$")
            for role in ("surface_soft", "surface_accent"):
                self.assertNotRegex(spec_lock, rf"(?m)^- {role}:")
            title_color = re.search(
                r"(?m)^- title_color: (#[0-9A-Fa-f]{6})$", spec_lock
            )
            rule_color = re.search(
                r"(?m)^- rule_color: (#[0-9A-Fa-f]{6})$", spec_lock
            )
            self.assertIsNotNone(title_color)
            self.assertIsNotNone(rule_color)
            self.assertEqual(title_color.group(1), rule_color.group(1))
            self.assertIn("- subtitle: forbidden", spec_lock)
            self.assertNotIn("- title_latin_family:", spec_lock)
            formal_contract = json.loads(
                (project / "analysis/planning_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual("catalyst.ppt-planning-contract.v1", formal_contract["schema"])
            self.assertEqual(2, formal_contract["slides_expected"])
            self.assertEqual("#FFFFFF", formal_contract["colors"]["bg"])
            self.assertNotIn("background", formal_contract["colors"])
            deck_plan = json.loads(
                (project / "deck_plan.json").read_text(encoding="utf-8")
            )
            self.assertEqual(2, deck_plan["slide_count"])
            first = deck_plan["slides"][0]
            self.assertEqual(1, first["slide_number"])
            self.assertEqual("content", first["role"])
            self.assertEqual("Fact 1", first["primary_evidence"]["carrier"])
            self.assertEqual(
                "Model-authored evidence composition",
                first["content_surface"]["layout_rationale"],
            )
            self.assertEqual(3, len(first["supporting_evidence"]))
            self.assertEqual(
                ["F001", "F002", "F003", "F004"],
                first["supporting_fact_ids"],
            )
            self.assertEqual(4, len(first["content_surface"]["evidence_blocks"]))
            self.assertNotIn("quantitative_fact_ids", first["density_budget"])
            self.assertNotIn("quantitative_facts_min", first["density_budget"])

            deck_plan["slides"][0]["content_surface"]["evidence_blocks"][0][
                "visible_content"
            ] = "Unsupported visible metric 999"
            (project / "deck_plan.json").write_text(
                json.dumps(deck_plan), encoding="utf-8"
            )
            recomputed = load_scale_gate_module().validate_project(project)
            self.assertEqual("failed", recomputed["status"])
            self.assertTrue(
                any("999" in failure for failure in recomputed["failures"]),
                recomputed["failures"],
            )

    def test_full_create_planning_compiles_one_readable_storyboard(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / "analysis").mkdir()
            (project / "templates").mkdir()
            (project / "template_source").mkdir()
            with zipfile.ZipFile(project / "template_source/source.pptx", "w") as archive:
                archive.writestr(
                    "ppt/theme/theme1.xml",
                    """<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Source">
<a:themeElements><a:fontScheme name="Source">
<a:majorFont><a:latin typeface="Times New Roman"/><a:ea typeface="楷体"/><a:cs typeface=""/></a:majorFont>
<a:minorFont><a:latin typeface="Arial"/><a:ea typeface="等线"/><a:cs typeface="Arial"/></a:minorFont>
</a:fontScheme></a:themeElements></a:theme>""",
                )
            for name in (
                "layout_layout-1.svg",
                "001_content.svg",
                "002_content.svg",
                "003_content.svg",
                "004_content.svg",
                "005_content.svg",
            ):
                (project / "templates" / name).write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"/>\n',
                    encoding="utf-8",
                )
            (project / "template_source/template_manifest.json").write_text(
                json.dumps(
                    {
                        "prototypes": [
                            {
                                "id": f"prototype-{index}",
                                "kind": "layout-definition",
                                "master": "master-1",
                                "layout": "layout-1",
                            }
                            for index in range(1, 6)
                        ]
                    }
                ),
                encoding="utf-8",
            )
            (project / "presentation_spec.json").write_text(
                json.dumps(
                    {
                        "workflow_route": "full-create",
                        "length": {"mode": "fixed", "slides": 5},
                        "information_density": "standard",
                        "template_adherence": "brand-recompose",
                        "consumption_mode": "balanced",
                    }
                ),
                encoding="utf-8",
            )
            planning_facts = [
                {
                    "id": f"F{index:03d}",
                    "claim": f"Verified metric {index} is {index}",
                    "value": index,
                    "unit": "count",
                    "period": "current",
                    "status": "verified",
                    "fact_type": "researched",
                }
                for index in range(1, 10)
            ]
            for path, payload in (
                (project / "analysis/context_package_report.json", {"status": "passed"}),
                (project / "facts.json", {"facts": planning_facts}),
                (
                    project / "evidence_map.json",
                    {
                        "sources": [],
                        "mappings": [
                            {"fact_id": item["id"], "source_id": "S001"}
                            for item in planning_facts
                        ],
                    },
                ),
            ):
                path.write_text(json.dumps(payload), encoding="utf-8")

            cover = {
                "role": "cover",
                "title": "Five-page industry study",
                "key_message": "Establish the research question",
                "page_necessity": "Open the presentation and establish its subject",
                "visual_or_data_plan": "Brand-led cover composition",
                "page_rhythm": "anchor",
                "transition_to_next": "Move into the evidence",
                "prototype_choice": "prototype-1",
            }
            body_slides = []
            for index in range(2, 5):
                fact_ids = [
                    f"F{fact_index:03d}"
                    for fact_index in range((index - 2) * 3 + 1, (index - 2) * 3 + 4)
                ]
                body = self.planning_content_slide()
                body.update(
                    {
                        "title": f"Evidence conclusion {index - 1}",
                        "key_message": f"Verified evidence supports conclusion {index - 1}",
                        "prototype_choice": f"prototype-{index}",
                        "evidence": {
                            "primary": {
                                "carrier": "editable evidence matrix",
                                "fact_ids": [fact_ids[0]],
                            },
                            "supporting": [
                                {"fact_ids": [fact_ids[1]]},
                                {"fact_ids": [fact_ids[2]]},
                            ],
                        },
                    }
                )
                body["content_surface"]["evidence_blocks"] = [
                    {"label": "Primary", "fact_ids": [fact_ids[0]]},
                    {"label": "Support A", "fact_ids": [fact_ids[1]]},
                    {"label": "Support B", "fact_ids": [fact_ids[2]]},
                ]
                body["content_surface"]["numeric_anchors"] = [
                    {"label": "Verified metric", "fact_ids": [fact_ids[0]]},
                ]
                body_slides.append(body)
            closing = {
                "role": "closing",
                "title": "Thank you",
                "key_message": "Questions and discussion are welcome",
                "page_necessity": "Close the presentation with a pure sign-off",
                "visual_or_data_plan": "Minimal brand-led closing composition",
                "page_rhythm": "breathing",
                "transition_to_next": "End",
                "prototype_choice": "prototype-5",
            }
            slides = [cover, *body_slides, closing]
            planning = {
                "deck_title": "Five-page industry study",
                "deck_purpose": "Support an evidence-backed industry decision",
                "audience": "Investment team",
                "communication_intent": "Explain the market and decision implications",
                "audience_outcome": "Reach a clear view on the opportunity",
                "core_message": "The opportunity is attractive under explicit conditions",
                "mode": "pyramid",
                "visual_style": "professional-finance",
                "colors": {},
                "slides": slides,
                "strategist": {
                    "selection_rationale": "One coherent direction best fits the decision.",
                    "section_rhythm": "Alternate anchor and evidence-heavy pages.",
                    "page_logic": "Move from conclusion to evidence and implications.",
                    "visual_language": "Use evidence-led diagrams and restrained typography.",
                },
            }
            (project / "analysis/planning_semantic_input.json").write_text(
                json.dumps(planning),
                encoding="utf-8",
            )

            inheritance_plan = {
                "schema": "catalyst.template-inheritance-plan.v1",
                "status": "passed",
                "application": {
                    "template_reuse_scope": "layout",
                    "exporter_template_adherence": "adaptive",
                    "template_graph_policy": "selected-layouts",
                    "theme_policy": "preserve-source",
                },
                "source": {"pptx": "template_source/source.pptx"},
                "masters": [{"key": "master-1", "name": "Brand Master"}],
                "layouts": [
                    {
                        "key": "layout-1",
                        "name": "Brand Content",
                        "master_key": "master-1",
                        "definition": "layout_layout-1.svg",
                    }
                ],
                "pages": [
                    {
                        "page": f"P{index:02d}",
                        "layout_key": "layout-1",
                        "materialized_prototype": f"{index:03d}_content",
                    }
                    for index in range(1, 6)
                ],
                "failures": [],
            }
            inheritance_module = mock.Mock()
            inheritance_module.build_plan.return_value = inheritance_plan
            real_process_run = PROJECT_MANAGER.PROCESS.run

            def run_planning_gate(command, **kwargs):
                if "--storyboard-draft-only" in command:
                    report = {
                        "status": "passed",
                        "failures": [],
                        "source_fingerprints": {
                            "planning_semantic_input": sha256_file(
                                project / "analysis/planning_semantic_input.json"
                            ),
                        },
                    }
                    output = Path(command[command.index("--output") + 1])
                    output.write_text(json.dumps(report), encoding="utf-8")
                    return PROJECT_MANAGER.subprocess.CompletedProcess(
                        command,
                        0,
                        json.dumps(report),
                        "",
                    )
                return real_process_run(command, **kwargs)

            with (
                mock.patch(
                    "project_manager.validate_project_artifacts",
                    return_value=([], []),
                ),
                mock.patch(
                    "project_manager.load_local_module",
                    return_value=inheritance_module,
                ),
                mock.patch.object(
                    PROJECT_MANAGER.PROCESS,
                    "run",
                    side_effect=run_planning_gate,
                ),
            ):
                result = ProjectManager().compile_planning_contract(project)

            storyboard = (project / "deck_storyboard.md").read_text(encoding="utf-8")
            design_spec = (project / "design_spec.md").read_text(encoding="utf-8")
            spec_lock = (project / "spec_lock.md").read_text(encoding="utf-8")
            self.assertEqual("ready-for-storyboard-confirmation", result["status"])
            self.assertEqual("passed", result["planning_gate"])
            self.assertIn("# 逐页内容方案", storyboard)
            self.assertNotIn("## 汇报概览", storyboard)
            self.assertEqual(5, len(re.findall(r"^## P\d{2}｜", storyboard, re.MULTILINE)))
            self.assertEqual(5, storyboard.count("**核心观点**："))
            for label in ("页面任务", "证据与图表", "本页结论", "请确认", "主要内容"):
                self.assertNotIn(f"**{label}**：", storyboard)
            self.assertNotIn("#### Slide", design_spec)
            self.assertIn("## IX. Content Outline", design_spec)
            self.assertIn("live exclusively in deck_plan.json", design_spec)
            self.assertNotIn("Evidence conclusion 1", design_spec)
            self.assertIn("- mode: structured", spec_lock)
            self.assertIn("- template_reuse_scope: layout", spec_lock)
            self.assertIn("- template_adherence: adaptive", spec_lock)
            self.assertIn("- title_latin_family: Times New Roman", spec_lock)
            self.assertIn("- title_east_asian_family: 楷体", spec_lock)
            self.assertIn("- title_cs_family:", spec_lock)
            self.assertIn("- body_latin_family: Arial", spec_lock)
            self.assertIn("- body_east_asian_family: 等线", spec_lock)
            self.assertIn("- body_cs_family: Arial", spec_lock)
            self.assertNotIn("- mode: flat", spec_lock)
            self.assertIn("## page_pptx_layouts", spec_lock)
            self.assertIn("- P05: 005_content", spec_lock)
            self.assertEqual(
                "structured",
                json.loads(
                    (project / "analysis/strategist_decision.json").read_text(
                        encoding="utf-8"
                    )
                )["template_mode"],
            )
            formal = json.loads(
                (project / "analysis/planning_contract.json").read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(
                {
                    "page": "P05",
                    "prototype_id": "prototype-5",
                    "master": "master-1",
                    "layout": "layout-1",
                },
                formal["strategist"]["prototype_mapping"][-1],
            )
            self.assertNotIn("prototype_choice", formal["slides"][-1])
            self.assertTrue(
                all(
                    slide["layout_prototype"] == "free-design"
                    for slide in formal["slides"]
                )
            )
            self.assertEqual(
                "prototype-5",
                formal["slides"][-1]["template_layout_binding"],
            )
            self.assertTrue(
                (project / "analysis/template_inheritance_plan.json").is_file()
            )
            schema_dir = (
                SKILL_ROOT
                / "assets/presentation-engine/templates/schemas"
            )
            with mock.patch.object(project_specs, "SCHEMA_DIR", schema_dir):
                artifact_errors, _ = validate_project_artifacts(project)
            self.assertEqual([], artifact_errors)

    def test_direct_research_budget_and_host_call_limit_are_explicit(self) -> None:
        self.assertIn("只建立当前 Agent 执行的单一研究 work item", self.contract)
        self.assertIn("页数不决定研究量", self.contract)
        self.assertIn("普通市场规模", self.contract)
        self.assertIn("不得仅因 `market_size`", self.contract)
        self.assertIn("不设置总时长、来源数、事实数或外部操作数硬上限", self.contract)
        self.assertIn("每次 `catalyst_web.run` 最多包含 3 个", self.contract)
        self.assertIn("禁止通过 Python `requests`", self.contract)

    def test_company_research_route_requires_an_explicit_target_company(self) -> None:
        template = PROJECT_MANAGER.context_contract_template()
        guard = template["field_contract"]["gap_type_guard"]
        self.assertIn("explicitly names one target company", guard)
        self.assertIn("Industry-wide business-model", guard)
        self.assertIn("不得把行业名称伪装成公司目标", self.contract)

    def test_context_workers_are_released_after_validated_completion(self) -> None:
        self.assertIn(
            "不得让已完成的 Context worker 占用后续 Authoring 槽位",
            self.contract,
        )

    def test_direct_create_rejects_unrequested_company_financials_skill(self) -> None:
        result = self.select_route("direct-create", ["company_financials"])
        self.assertEqual("failed", result["status"])
        self.assertEqual("research-build", result["route"])
        self.assertEqual([], result["selected_tasks"])
        self.assertIn(
            "professional Skill company-research-report requires an exact mention",
            "\n".join(result["failures"]),
        )

    def test_direct_create_routes_explicit_company_financials_skill(self) -> None:
        result = self.select_route(
            "direct-create",
            ["company_financials"],
            "使用 company-research-report 补充目标公司财务。",
        )
        self.assertEqual("passed", result["status"])
        self.assertEqual("research-build", result["route"])
        self.assertEqual([], result["bounded_gap_ids"])
        self.assertEqual(
            ["company-research-report"],
            [task["skill_id"] for task in result["selected_tasks"]],
        )

    def test_full_create_keeps_company_profile_bounded_without_exact_skill_id(self) -> None:
        result = self.select_route("full-create", ["company_profile"])
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])
        self.assertEqual([], result["selected_tasks"])

    def test_bounded_research_rejects_member_receipts(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            orchestration = project / "analysis" / "context-orchestration"
            receipts = orchestration / "member-receipts"
            receipts.mkdir(parents=True)
            (orchestration / "context_route_plan.json").write_text("{}\n", encoding="utf-8")
            (receipts / "CTX-01.json").write_text("{}\n", encoding="utf-8")
            failures: list[str] = []
            self.gate.validate_receipts(
                project,
                {"route": "bounded-research", "selected_tasks": []},
                failures,
            )
        self.assertIn("bounded-research route cannot contain member receipts", failures)

    def test_bounded_research_context_package_passes_without_member_skill(self) -> None:
        spec, assessment, research_plan = route_inputs("direct-create", ["company_profile"])
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            orchestration = project / "analysis" / "context-orchestration"
            orchestration.mkdir(parents=True)
            paths = {
                "intake": project / "intake_assessment.json",
                "spec": project / "presentation_spec.json",
                "assessment": project / "context_assessment.json",
                "research_plan": project / "research_plan.json",
            }
            for key, payload in (
                ("intake", {"user_request": "生成公司介绍"}),
                ("spec", spec),
                ("assessment", assessment),
                ("research_plan", research_plan),
            ):
                paths[key].write_text(
                    json.dumps(payload, ensure_ascii=False) + "\n",
                    encoding="utf-8",
                )
            fingerprints = {
                "intake_assessment_sha256": self.gate.sha256(paths["intake"]),
                "presentation_spec_sha256": self.gate.sha256(paths["spec"]),
                "context_assessment_sha256": self.gate.sha256(paths["assessment"]),
                "research_plan_sha256": self.gate.sha256(paths["research_plan"]),
                "route_catalog_sha256": self.gate.sha256(CATALOG_PATH),
            }
            route_plan = self.selector.build_route_plan(
                spec,
                assessment,
                research_plan,
                self.catalog,
                fingerprints,
                "生成公司介绍",
            )
            (orchestration / "context_route_plan.json").write_text(
                json.dumps(route_plan, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            preference = {
                "status": "passed",
                "presentation_spec_sha256": fingerprints["presentation_spec_sha256"],
            }
            (project / "analysis" / "preference_confirmation_report.json").write_text(
                json.dumps(preference) + "\n",
                encoding="utf-8",
            )
            (project / "research_manuscript.md").write_text(
                "# Bounded research\n\nVerified company profile.\n",
                encoding="utf-8",
            )
            (project / "facts.json").write_text(
                json.dumps(
                    {"facts": [{"id": "F01", "status": "verified", "fact_type": "reported"}]}
                )
                + "\n",
                encoding="utf-8",
            )
            (project / "evidence_map.json").write_text(
                json.dumps(
                    {
                        "sources": [{"source_id": "S01"}],
                        "mappings": [{"fact_id": "F01", "source_id": "S01"}],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            (project / "analysis" / "context_package_contract.json").write_text(
                json.dumps(
                    {
                        "schema": "catalyst.ppt-context-package-contract.v1",
                        "sources": [
                            {
                                "source_key": "S01",
                                "title": "Verified company source",
                                "url_or_file": "https://example.com/company",
                            }
                        ],
                        "facts": [
                            {
                                "fact_key": "F01",
                                "claim": "Verified company profile",
                                "status": "verified",
                                "fact_type": "reported",
                                "evidence": [
                                    {
                                        "source_key": "S01",
                                        "locator": "company profile",
                                        "supports": "Verified company profile",
                                    }
                                ],
                            }
                        ],
                        "topics": [
                            {
                                "topic_id": "T01",
                                "status": "covered",
                                "supporting_fact_keys": ["F01"],
                            }
                        ],
                    }
                )
                + "\n",
                encoding="utf-8",
            )
            coverage = {
                "route": "bounded-research",
                "required_topics": [
                    {
                        "topic_id": "T01",
                        "status": "covered",
                        "supporting_fact_ids": ["F01"],
                        "resolved_gap_ids": ["G01"],
                    }
                ],
                "contradictions": [],
                "stale_items": [],
                "accepted_limitations": [],
                "blocking_gaps": [],
                "gate_status": "pass",
            }
            (project / "coverage_report.json").write_text(
                json.dumps(coverage) + "\n",
                encoding="utf-8",
            )
            result = self.gate.validate_package(project)
        self.assertEqual([], result["failures"])
        self.assertEqual("passed", result["status"])
        self.assertEqual("bounded-research", result["route"])


if __name__ == "__main__":
    unittest.main()
