from __future__ import annotations

import importlib.util
import tempfile
import re
import unittest
import zipfile
from pathlib import Path

import docx
from docx import Document
from lxml import etree


REPO_ROOT = Path(__file__).resolve().parents[3]
DOCS_ROOT = REPO_ROOT / "skills" / "documents"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W_NS}

SCOPED_FILES = (
    "skills/documents/SKILL.md",
    "skills/documents/template-create.md",
    "skills/documents/template-distill.md",
    "skills/documents/examples/end_to_end_smoke_test.md",
    "skills/documents/ooxml/tracked_changes.md",
    "skills/documents/references/design_presets.md",
    "skills/documents/scripts/accept_tracked_changes.py",
    "skills/documents/scripts/apply_template_styles.py",
    "skills/documents/scripts/fields_report.py",
    "skills/documents/scripts/heading_audit.py",
    "skills/documents/scripts/images_audit.py",
    "skills/documents/scripts/insert_note.py",
    "skills/documents/scripts/insert_toc.py",
    "skills/documents/scripts/paragraph_borders.py",
    "skills/documents/scripts/style_normalize.py",
    "skills/documents/scripts/watermark_audit_remove.py",
    "skills/documents/tasks/accessibility_a11y.md",
    "skills/documents/tasks/captions_crossrefs.md",
    "skills/documents/tasks/clean_tracked_changes.md",
    "skills/documents/tasks/comments_manage.md",
    "skills/documents/tasks/compare_diff.md",
    "skills/documents/tasks/create_edit.md",
    "skills/documents/tasks/fields_update.md",
    "skills/documents/tasks/fixtures_edge_cases.md",
    "skills/documents/tasks/footnotes_endnotes.md",
    "skills/documents/tasks/forms_content_controls.md",
    "skills/documents/tasks/headings_numbering.md",
    "skills/documents/tasks/images_figures.md",
    "skills/documents/tasks/multi_doc_merge.md",
    "skills/documents/tasks/navigation_internal_links.md",
    "skills/documents/tasks/privacy_scrub_metadata.md",
    "skills/documents/tasks/protection_restrict_editing.md",
    "skills/documents/tasks/read_review.md",
    "skills/documents/tasks/redaction_anonymization.md",
    "skills/documents/tasks/sections_layout.md",
    "skills/documents/tasks/style_lint_normalize.md",
    "skills/documents/tasks/tables_spreadsheets.md",
    "skills/documents/tasks/templates_style_packs.md",
    "skills/documents/tasks/toc_workflow.md",
    "skills/documents/tasks/verify_render.md",
    "skills/documents/tasks/watermarks_background.md",
    "skills/documents/tests/test_visual_qa_contract.py",
    "skills/due-diligence-report/SKILL.md",
    "skills/due-diligence-report/references/production_workflow.md",
    "skills/due-diligence-report/references/quality_gates.md",
    "skills/due-diligence-report/references/word_delivery_format.md",
    "skills/dd-meeting-prep/SKILL.md",
    "skills/dd-meeting-prep/references/source-status-and-failure.md",
    "skills/dd-meeting-prep/references/word_delivery_format.md",
    "skills/find-a-share-comps/SKILL.md",
    "skills/find-a-share-comps/references/word_delivery_format.md",
    "skills/find-ma-comparable-transactions/SKILL.md",
    "skills/find-ma-comparable-transactions/references/word_delivery_format.md",
    "skills/investment-agreement-review/SKILL.md",
    "skills/investment-agreement-review/assets/docx-profile.yaml",
    "skills/investment-agreement-review/references/content-trust-gate.md",
    "skills/investment-agreement-review/references/word_delivery_format.md",
    "skills/map-industry-chain/SKILL.md",
    "skills/map-industry-chain/agents/openai.yaml",
    "skills/map-industry-chain/references/word_delivery_format.md",
    "skills/market-research-report/SKILL.md",
    "skills/market-research-report/references/workflow.md",
    "skills/market-research-report/references/word_delivery_format.md",
    "skills/meeting-minute/SKILL.md",
    "skills/meeting-minute/references/output-format.md",
    "skills/professional-memo-writing/SKILL.md",
    "skills/professional-memo-writing/examples/format-fixture.md",
    "skills/professional-memo-writing/references/content_quality_rules.md",
    "skills/professional-memo-writing/references/memo_pattern_library.md",
    "skills/professional-memo-writing/references/workflow.md",
    "skills/professional-memo-writing/references/word_delivery_format.md",
    "skills/professional-memo-writing/references/word_technical_notes.md",
    "skills/company-research-report/SKILL.md",
    "skills/company-research-report/assets/delivery-profile.yaml",
    "skills/company-research-report/examples/format-fixture.md",
    "skills/company-research-report/references/content_approval_contract.md",
    "skills/company-research-report/references/word_delivery_format.md",
    "skills/company-research-report/references/workflow.md",
    "skills/company-research-report/scripts/artifact_evidence_validator.py",
    "skills/company-research-report/scripts/workflow.mjs",
    "skills/company-research-report/tests/content-approval-workflow.test.mjs",
)

EXCLUDED_PREFIXES = (
    "skills/catalyst-ppt-pro/",
    "skills/comps-analysis/",
    "skills/dd-checklist/",
    "skills/competitive-analysis/",
    "skills/finding-market-comparable-cases/",
    "skills/complex-structure-diagram/",
    "skills/deep-report/",
    "public-skills/",
)

OPTIONAL_VISUAL_ALLOWLIST = {
    "skills/documents/render_docx.py",
    "skills/documents/scripts/render_and_diff.py",
    "skills/documents/tests/test_rendering.py",
    "skills/documents/tasks/verify_render.md",
}

SCAN_SOURCE_ALLOWLIST = {
    "skills/documents/tests/test_visual_qa_contract.py",
}

MANDATORY_VISUAL_PATTERNS = (
    re.compile(
        r"(?:must|required|mandatory|non-negotiable|always)[^\n]{0,140}"
        r"(?:render|visual qa|screenshot|contact sheet)",
        re.I,
    ),
    re.compile(
        r"(?:render|visual qa|screenshot|contact sheet)[^\n]{0,140}"
        r"(?:before delivery|shipping gate|required|mandatory|must pass)",
        re.I,
    ),
    re.compile(
        r"(?:all[- ]page|full[- ]document|every page)[^\n]{0,100}"
        r"(?:render|visual)",
        re.I,
    ),
    re.compile(
        r"(?:render|re-render|rerender)[^\n]{0,160}"
        r"\b(?:edit|fix|revise|iterate|repeat|loop)\b",
        re.I,
    ),
    re.compile(r"(?:回填|填写)[^\n]{0,80}(?:目录|页码)[^\n]{0,80}(?:渲染|重新渲染)"),
    re.compile(r"(?:全页|逐页|所有页面)[^\n]{0,80}(?:渲染|视觉)[^\n]{0,80}(?:门禁|必须|通过)"),
)

OPTIONAL_LINE_MARKERS = (
    "only when the user explicitly requests",
    "only if the user explicitly requests",
    "user-requested visual",
    "optional visual",
    "diagnostic-only",
    "does not block delivery",
    "仅当用户明确要求",
    "可选视觉",
    "只用于诊断",
    "不阻塞交付",
)


def read_repo_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def iter_word_contract_files():
    for path in (REPO_ROOT / "skills").rglob("*"):
        if not path.is_file() or path.suffix.lower() not in {
            ".md",
            ".py",
            ".mjs",
            ".yaml",
            ".yml",
        }:
            continue
        relative = path.relative_to(REPO_ROOT).as_posix()
        if relative.startswith(EXCLUDED_PREFIXES):
            continue
        text = path.read_text(encoding="utf-8", errors="strict")
        if (
            "docx" in text.lower()
            or "word" in text.lower()
            or relative.startswith("skills/documents/")
        ):
            yield relative, text


def _load_script(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _build_representative_docx(output: Path) -> None:
    toc = _load_script(
        "documents_insert_toc_smoke", DOCS_ROOT / "scripts" / "insert_toc.py"
    )
    geometry = _load_script(
        "documents_table_geometry_smoke",
        DOCS_ROOT / "scripts" / "table_geometry.py",
    )

    document = Document()
    section = document.sections[0]
    section.header.paragraphs[0].text = "结构冒烟页眉"
    section.footer.paragraphs[0].text = "结构冒烟页脚"
    document.add_heading("Schema-safe Word 冒烟", level=0)
    document.add_paragraph("本文档用于验证普通新建路径的第一次输出结构。")

    toc_paragraph = document.add_paragraph("[[TOC]]")
    toc._clear_paragraph(toc_paragraph)
    toc._ensure_toc_styles(document)
    toc._add_toc_field(toc_paragraph, levels="1-3")
    toc._set_update_fields_on_open(document)

    document.add_heading("第一章", level=1)
    document.add_heading("第一节", level=2)
    document.add_heading("主题", level=3)
    document.add_paragraph("项目符号条目", style="List Bullet")
    document.add_paragraph("编号条目", style="List Number")

    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text = "指标"
    table.cell(0, 1).text = "结论"
    table.cell(1, 0).text = "结构"
    table.cell(1, 1).text = "通过"
    total_width = geometry.section_content_width_dxa(section)
    widths = geometry.column_widths_from_weights((1, 1), total_width)
    geometry.apply_table_geometry(
        table, widths, table_width_dxa=total_width
    )
    for cell in table.rows[0].cells:
        geometry.set_cell_shading(cell, "1F3A5F")
        geometry.set_cell_shading(cell, "1F3A5F")
    geometry.set_repeat_table_header(table.rows[0])
    geometry.set_repeat_table_header(table.rows[0])

    document.add_page_break()
    document.add_paragraph("分页后的正文。")
    document.save(output)


class WordDeliveryContractTest(unittest.TestCase):
    def test_scope_inventory_is_exact_and_exists(self) -> None:
        self.assertEqual(81, len(SCOPED_FILES))
        self.assertEqual(81, len(set(SCOPED_FILES)))
        missing = [path for path in SCOPED_FILES if not (REPO_ROOT / path).is_file()]
        self.assertEqual([], missing)

    def test_net_new_docx_fast_path_is_ordered_and_probe_free(self) -> None:
        skill = read_repo_text("skills/documents/SKILL.md").lower()
        fast_heading = "## net-new docx fast path"
        completion_heading = "## deterministic completion contract"
        visual_heading = "## optional visual diagnostics"
        for heading in (fast_heading, completion_heading, visual_heading):
            self.assertIn(heading, skill)

        fast_path = skill[
            skill.index(fast_heading) : skill.index(completion_heading)
        ]
        ordered_steps = (
            "materialize this private skill once",
            "load workspace dependencies once",
            "select only the required preset tokens",
            "immediately create the docx builder with `apply_patch`",
            "run the builder with the managed python",
            "run the deterministic completion contract",
        )
        for step in ordered_steps:
            self.assertIn(step, fast_path)
        positions = [fast_path.index(step) for step in ordered_steps]
        self.assertEqual(sorted(positions), positions)
        for forbidden in (
            "pip list",
            "pip show",
            "probe document",
            "lock file",
            "default-template",
            "get-childitem",
            "get-command",
            "environment-variable inventory",
        ):
            self.assertIn(forbidden, fast_path)
        self.assertIn("do not run", fast_path)
        for required in (
            "the first executable action after the required reads",
            "no necessary, reasonable, or minimal confirmation exception",
            "run the returned managed python and documented helper commands directly",
            "file-not-found, importerror, or command-not-found failure",
            "for a visibly net-new task, assume no builder exists",
            "do not list the workspace or test whether a builder exists",
            "catalyst powershell profile already resolves `python`",
        ):
            self.assertIn(required, fast_path)

        completion = skill[
            skill.index(completion_heading) : skill.index(visual_heading)
        ]
        self.assertIn("scripts/validate_docx.py", completion)
        self.assertIn("final docx sha-256", completion)
        self.assertLess(
            completion.index("scripts/validate_docx.py"),
            completion.index("final docx sha-256"),
        )

    def test_schema_safe_recipe_contains_first_write_invariants(self) -> None:
        recipe = read_repo_text("skills/documents/tasks/create_edit.md")
        for phrase in (
            "First-write target: `scripts/validate_docx.py` returns `status: ok`",
            "public `python-docx` API",
            "get_or_add_*",
            "List Bullet",
            "List Bullet 2",
            "List Bullet 3",
            "List Number",
            "List Number 2",
            "List Number 3",
            "Do not hard-code the default template's `numId` values",
            "`w:ilvl` before `w:numId`",
            "final `w:sectPr`",
            "last child of `w:body`",
            "`w:pPr` before paragraph content",
            "`w:rPr` before run content",
            "`w:tblPr`, `w:tblGrid`, then `w:tr`",
            "scripts/table_geometry.py",
            "set_repeat_table_header",
            "set_cell_shading",
            "never hand-append `w:shd`",
            "never write `w:val=\"1\"`",
            "The skeleton below is the API authority",
            "Do not read `scripts/table_geometry.py`",
            "cell_margins_dxa={\"top\": 0, \"bottom\": 0, \"start\": 108, \"end\": 108}",
            "set_paragraph_bottom_border",
            "Omit decorative paragraph borders",
            "relationships and content types",
            "Do not create duplicate singleton elements",
        ):
            self.assertIn(phrase, recipe)

    def test_single_builder_lifecycle_is_explicit_and_resumable(self) -> None:
        skill = read_repo_text("skills/documents/SKILL.md")
        recipe = read_repo_text("skills/documents/tasks/create_edit.md")
        joined = f"{skill}\n{recipe}"
        for phrase in (
            "Single-builder invariant",
            "one stable path",
            "Read the existing builder",
            "minimal `apply_patch`",
            "Do not overwrite the whole builder",
            "`builder_v2.py`",
            "`fix_*.py`",
            "`audit_*.py`",
            "context compaction",
            "table count",
            "row, column, and cell",
            "stop immediately",
        ):
            self.assertIn(phrase, joined)

    def test_single_builder_recipe_rejects_warning_driven_repair(self) -> None:
        recipe = read_repo_text("skills/documents/tasks/create_edit.md")
        for phrase in (
            "reproducible hard failure",
            "builder execution error",
            "content-equivalence failure",
            "required relationship or content type",
            "warning count",
            "page_count",
        ):
            self.assertIn(phrase, recipe)

    def test_final_docx_is_delivered_with_a_host_supported_file_link(self) -> None:
        skill = read_repo_text("skills/documents/SKILL.md")

        self.assertNotIn(":codex-file-citation", skill)
        self.assertIn("absolute-path Markdown link", skill)
        self.assertIn("[final.docx](<VERIFIED_ABSOLUTE_PATH>)", skill)
        self.assertIn("Preserve the current OS path format", skill)
        self.assertIn("never copy an example path, invent a path, or assume Windows", skill)
        self.assertNotRegex(skill, r"\]\(<?[A-Za-z]:[/\\]")
        self.assertIn("exactly once", skill)

    def test_pinned_python_docx_list_styles_have_real_num_pr(self) -> None:
        self.assertEqual("1.2.0", docx.__version__)
        document = Document()
        expected = (
            "List Bullet",
            "List Bullet 2",
            "List Bullet 3",
            "List Number",
            "List Number 2",
            "List Number 3",
        )
        for style_name in expected:
            style = document.styles[style_name]
            num_pr = style.element.find("w:pPr/w:numPr", namespaces=NS)
            self.assertIsNotNone(num_pr, style_name)
            self.assertIsNotNone(
                num_pr.find("w:numId", namespaces=NS), style_name
            )

    def test_paragraph_border_helper_is_ordered_idempotent_and_schema_safe(
        self,
    ) -> None:
        module = _load_script(
            "documents_paragraph_borders",
            DOCS_ROOT / "scripts" / "paragraph_borders.py",
        )

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
            output = Path(directory) / "paragraph-border.docx"
            document = Document()
            paragraph = document.add_paragraph("标题")
            paragraph.paragraph_format.space_after = docx.shared.Pt(6)
            paragraph.paragraph_format.left_indent = docx.shared.Twips(120)
            paragraph.alignment = docx.enum.text.WD_ALIGN_PARAGRAPH.CENTER

            module.set_paragraph_bottom_border(paragraph, color="1F3A5F")
            module.set_paragraph_bottom_border(paragraph, color="1F3A5F")
            document.save(output)

            with zipfile.ZipFile(output) as package:
                document_xml = etree.fromstring(package.read("word/document.xml"))
            p_pr = document_xml.find(".//w:p/w:pPr", namespaces=NS)
            names = [etree.QName(child).localname for child in p_pr]
            self.assertEqual(1, names.count("pBdr"))
            for follower in ("spacing", "ind", "jc"):
                self.assertLess(names.index("pBdr"), names.index(follower))

            validator = _load_script(
                "documents_validate_paragraph_border",
                DOCS_ROOT / "scripts" / "validate_docx.py",
            )
            self.assertEqual("ok", validator.validate(output)["status"])

    def test_insert_toc_builds_ordered_dirty_field_and_unique_update_setting(
        self,
    ) -> None:
        module_path = DOCS_ROOT / "scripts" / "insert_toc.py"
        spec = importlib.util.spec_from_file_location(
            "documents_insert_toc", module_path
        )
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "toc.docx"
            document = Document()
            document.add_heading("第一章", level=1)
            paragraph = document.add_paragraph("[[TOC]]")
            module._clear_paragraph(paragraph)
            module._ensure_toc_styles(document)
            module._add_toc_field(paragraph, levels="1-3")
            module._set_update_fields_on_open(document)
            module._set_update_fields_on_open(document)
            document.save(output)

            with zipfile.ZipFile(output) as package:
                document_xml = etree.fromstring(package.read("word/document.xml"))
                settings_xml = etree.fromstring(package.read("word/settings.xml"))
                styles_xml = etree.fromstring(package.read("word/styles.xml"))

            field_runs = paragraph._p.findall("w:r", namespaces=NS)
            self.assertEqual(5, len(field_runs))
            self.assertEqual(
                ["begin", None, "separate", None, "end"],
                [
                    run.find("w:fldChar", namespaces=NS).get(
                        f"{{{W_NS}}}fldCharType"
                    )
                    if run.find("w:fldChar", namespaces=NS) is not None
                    else None
                    for run in field_runs
                ],
            )
            begin = field_runs[0].find("w:fldChar", namespaces=NS)
            self.assertEqual("true", begin.get(f"{{{W_NS}}}dirty"))
            instruction = "".join(
                document_xml.xpath("//w:instrText/text()", namespaces=NS)
            )
            self.assertIn('TOC \\o "1-3" \\h \\z \\u', instruction)
            update_fields = settings_xml.findall("w:updateFields", namespaces=NS)
            self.assertEqual(1, len(update_fields))
            self.assertEqual(
                "true", update_fields[0].get(f"{{{W_NS}}}val")
            )
            style_ids = {
                style.get(f"{{{W_NS}}}styleId")
                for style in styles_xml.findall("w:style", namespaces=NS)
            }
            self.assertTrue({"TOC1", "TOC2", "TOC3"}.issubset(style_ids))

    def test_representative_docx_has_schema_safe_package_invariants(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "representative.docx"
            _build_representative_docx(output)
            with zipfile.ZipFile(output) as package:
                names = set(package.namelist())
                document_xml = etree.fromstring(package.read("word/document.xml"))
                settings_xml = etree.fromstring(package.read("word/settings.xml"))
                relationships_xml = etree.fromstring(
                    package.read("word/_rels/document.xml.rels")
                )

            self.assertIn("[Content_Types].xml", names)
            self.assertIn("word/styles.xml", names)
            self.assertTrue(
                any(name.startswith("word/header") for name in names)
            )
            self.assertTrue(
                any(name.startswith("word/footer") for name in names)
            )
            self.assertGreater(len(relationships_xml), 0)

            body = document_xml.find("w:body", namespaces=NS)
            self.assertIsNotNone(body)
            self.assertEqual(f"{{{W_NS}}}sectPr", body[-1].tag)
            self.assertEqual(1, len(body.findall("w:sectPr", namespaces=NS)))
            self.assertEqual(
                1, len(settings_xml.findall("w:updateFields", namespaces=NS))
            )
            self.assertFalse(
                any(
                    text == "[[TOC]]"
                    for text in document_xml.xpath(
                        "//w:t/text()", namespaces=NS
                    )
                )
            )

            for parent_xpath, singleton in (
                ("//w:p", "pPr"),
                ("//w:r", "rPr"),
                ("//w:tbl", "tblPr"),
                ("//w:tr", "trPr"),
                ("//w:tc", "tcPr"),
            ):
                for parent in document_xml.xpath(parent_xpath, namespaces=NS):
                    self.assertLessEqual(
                        len(parent.findall(f"w:{singleton}", namespaces=NS)), 1
                    )

            table = document_xml.xpath("//w:tbl", namespaces=NS)[0]
            table_header = table.find("w:tr/w:trPr/w:tblHeader", namespaces=NS)
            self.assertIsNotNone(table_header)
            self.assertIsNone(table_header.get(f"{{{W_NS}}}val"))
            self.assertEqual(
                1,
                len(table.findall("w:tr/w:trPr/w:tblHeader", namespaces=NS)),
            )
            tbl_pr = table.find("w:tblPr", namespaces=NS)
            tbl_pr_names = [etree.QName(child).localname for child in tbl_pr]
            self.assertLess(
                tbl_pr_names.index("tblInd"), tbl_pr_names.index("tblLayout")
            )
            for tc_pr in table.xpath(".//w:tcPr", namespaces=NS):
                tc_pr_names = [etree.QName(child).localname for child in tc_pr]
                if "vAlign" in tc_pr_names:
                    self.assertLess(
                        tc_pr_names.index("tcMar"), tc_pr_names.index("vAlign")
                    )
                if "shd" in tc_pr_names:
                    self.assertLess(
                        tc_pr_names.index("shd"), tc_pr_names.index("tcMar")
                    )
                    if "vAlign" in tc_pr_names:
                        self.assertLess(
                            tc_pr_names.index("shd"), tc_pr_names.index("vAlign")
                        )
                    self.assertEqual(1, tc_pr_names.count("shd"))
                tc_mar = tc_pr.find("w:tcMar", namespaces=NS)
                self.assertEqual(
                    ["top", "left", "bottom", "right"],
                    [etree.QName(child).localname for child in tc_mar],
                )

    def test_representative_docx_first_write_passes_structural_validation(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as directory:
            output = Path(directory) / "representative.docx"
            _build_representative_docx(output)
            validator = _load_script(
                "documents_validate_representative",
                DOCS_ROOT / "scripts" / "validate_docx.py",
            )
            result = validator.validate(output)
            self.assertEqual("ok", result["status"], result)

    def test_structural_validator_rejects_non_ooxml_bytes(self) -> None:
        validator = _load_script(
            "documents_validate_invalid",
            DOCS_ROOT / "scripts" / "validate_docx.py",
        )
        with tempfile.TemporaryDirectory() as directory:
            invalid = Path(directory) / "invalid.docx"
            invalid.write_bytes(b"not an OOXML package")
            result = validator.validate(invalid)
            self.assertEqual("error", result["status"])
            self.assertIn("file is not a valid OOXML ZIP package", result["errors"])

    def test_default_word_delivery_has_no_mandatory_visual_gate(self) -> None:
        violations: list[str] = []
        for relative, text in iter_word_contract_files():
            if relative in OPTIONAL_VISUAL_ALLOWLIST or relative in SCAN_SOURCE_ALLOWLIST:
                continue
            cursor = 0
            for block in re.split(r"\n\s*\n", text):
                position = text.find(block, cursor)
                cursor = position + len(block)
                line_number = text.count("\n", 0, position) + 1
                normalized = re.sub(r"\s+", " ", block).strip()
                lowered = normalized.lower()
                if any(marker in lowered for marker in OPTIONAL_LINE_MARKERS):
                    continue
                if any(pattern.search(normalized) for pattern in MANDATORY_VISUAL_PATTERNS):
                    violations.append(f"{relative}:{line_number}: {normalized}")
        self.assertEqual([], violations, "\n".join(violations))

    def test_native_toc_contract_replaces_static_page_number_workflow(self) -> None:
        paths = (
            "skills/documents/tasks/toc_workflow.md",
            "skills/documents/tasks/fields_update.md",
            "skills/documents/scripts/insert_toc.py",
        )
        joined = "\n".join(read_repo_text(path) for path in paths)
        for phrase in (
            'TOC \\o "1-3" \\h \\z \\u',
            'w:dirty="true"',
            'w:updateFields w:val="true"',
            "TOC1",
            "TOC2",
            "TOC3",
            "Heading 1",
            "Heading 2",
            "Heading 3",
        ):
            self.assertIn(phrase, joined)
        for forbidden in (
            "count the rendered pages",
            "fill in the page numbers",
            "re-render after updating the toc",
            "Ctrl+A → F9",
        ):
            self.assertNotIn(forbidden.lower(), joined.lower())


if __name__ == "__main__":
    unittest.main()
