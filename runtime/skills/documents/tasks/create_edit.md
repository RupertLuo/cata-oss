# Task: Create / edit a DOCX

## Default tool: python-docx
Use `python-docx` for:
- paragraphs/runs
- built-in heading styles (Heading 1 / Heading 2)
- tables (structure + cell text + basic formatting)
- simple headers/footers and margins

Exception: for Google Docs-targeted output, do not use the built-in Word
`Title` style. Build the title as a plain paragraph with explicit run and
paragraph formatting, then run `scripts/google_docs_title_sanitize.py` before
import.

## Single-builder lifecycle

Use one saved builder at one stable path for the entire task. Create it once with `apply_patch`; every later correction must first Read the existing builder and then make a minimal `apply_patch` to that same file.

- On continuation or after context compaction, inspect the existing builder, frozen source, DOCX, and latest validation result. Resume from the last reproducible hard failure instead of repeating setup or starting another builder.
- Do not overwrite the whole builder after its first run. Do not create `builder_v2.py`, `fix_*.py`, `audit_*.py`, or another task-local script that regenerates or audits the same document.
- Existing packaged helpers remain available. Call them from the original builder when they are part of construction, or run the documented helper directly when it is an independent deterministic check.
- Patch only for a reproducible hard failure: a builder execution error, structural-validation error, content-equivalence failure, missing table row/column/cell, required relationship or content type, required field, package defect, table-geometry defect, or explicit upstream Word-contract mismatch.
- A warning count, punctuation/style preference, `issues` result, `page_count`, page-number observation, or unrequested visual improvement is not a repair trigger. When the hard gates pass, stop immediately.

## Schema-safe first-write recipe

First-write target: `scripts/validate_docx.py` returns `status: ok`. Build the complete package correctly on the first pass instead of generating a disposable probe or inspecting the default template.

1. Create the complete document with `Document()` and the public `python-docx` API for paragraphs, runs, sections, tables, styles, headers, footers, page breaks, relationships, and supported properties before applying low-level patches. Use `get_or_add_*` helpers and typed setters when a property needs to be created.
2. Do not create duplicate singleton elements such as `w:pPr`, `w:rPr`, `w:tblPr`, `w:trPr`, `w:tcPr`, or `w:sectPr`. Reuse or update the existing singleton returned by the public API or a `get_or_add_*` helper.
3. For simple lists, use the pinned built-in styles `List Bullet`, `List Bullet 2`, `List Bullet 3`, `List Number`, `List Number 2`, and `List Number 3`. Do not hard-code the default template's `numId` values and do not inspect `numbering.xml` during an ordinary document task.
4. Use custom numbering OOXML only for a real multilevel-numbering request. Keep `w:abstractNum` before `w:num`; keep `w:nsid`, `w:multiLevelType`, `w:tmpl`, `w:name`, `w:styleLink`, `w:numStyleLink`, then `w:lvl` order inside `w:abstractNum`; keep `w:start`, `w:numFmt`, `w:lvlRestart`, `w:pStyle`, `w:isLgl`, `w:suff`, `w:lvlText`, `w:lvlPicBulletId`, `w:legacy`, `w:lvlJc`, `w:pPr`, then `w:rPr` order inside `w:lvl`; keep `w:ilvl` before `w:numId`; and keep `w:abstractNumId` before every `w:lvlOverride`.
5. Preserve schema order when direct OOXML is unavoidable: `w:pPr` before paragraph content; `w:rPr` before run content; `w:tblPr`, `w:tblGrid`, then `w:tr` inside a table; `w:trPr` before cells; and `w:tcPr` before paragraphs or nested tables.
6. Parse every table completely, create its full grid and cell formatting through `python-docx`, and only then run `scripts/table_geometry.py` once as the final table step in the same builder. The helper maps logical `start`/`end` margin tokens to schema-compatible `w:left`/`w:right` and inserts `tblInd`/`tcMar` in canonical order while setting coherent `tblW`, `tblInd`, `tblGrid`, and `tcW`; do not hand-append or later reorder those elements, and do not rebuild `w:tbl` for ordinary formatting. Pass the selected preset's complete margin map on this first call rather than accepting the shared default temporarily. Under `chinese_document_baseline_override`, use `cell_margins_dxa={"top": 0, "bottom": 0, "start": 108, "end": 108}`. Apply cell fills with `set_cell_shading(cell, fill)` from the same helper before the geometry call; never hand-append `w:shd`. For a semantic header row, call `set_repeat_table_header(table.rows[0])`; never write `w:val="1"` or hand-append `w:tblHeader`.
7. Omit decorative paragraph borders in ordinary output unless an explicit user/template/preset/upstream contract requires one. If required, call `set_paragraph_bottom_border` from `scripts/paragraph_borders.py`; never hand-append `w:pBdr` because the helper owns its canonical position inside `w:pPr`.
8. Keep exactly one final `w:sectPr` as the last child of `w:body`. Section changes belong in paragraph properties for preceding sections; never append a paragraph or table after it.
9. When adding fields, notes, images, hyperlinks, comments, headers, footers, or embedded parts, use the task-specific audited helper so relationships and content types are complete.
10. Before reporting success, make the builder assert source-to-output parity for failure-prone content. At minimum check heading/body presence and, when the source contains Markdown tables, table count plus every row, column, and cell. Check required captions, hyperlinks, fields, relationships, and content types when present.
11. Save once, run `python scripts/validate_docx.py --input <docx>`, and continue when the result has `status: ok`. Repair an actual hard failure only through the Single-builder lifecycle.

After saving, run `python scripts/validate_docx.py --input <docx>`. If a hard gate fails, collect the concrete failures, make one minimal patch to the existing builder, rerun it, and repeat only the affected checks. Do not enter a speculative repair loop, chase warnings, or replace the builder.

## Ordinary Chinese DOCX builder skeleton

The skeleton below is the API authority for the ordinary first write. Do not read `scripts/table_geometry.py`, `scripts/paragraph_borders.py`, or another helper source merely to confirm these documented signatures; inspect implementation only after a concrete failure from the builder or validation command.

Create this saved builder once with `apply_patch`, keep that stable path for the
whole task, set `SKILL_ROOT` to the materialized Documents root, and pass the output path as the first argument. Replace the
sample content directly; do not run a probe document first.

```python
import os
import sys
from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.shared import Pt, Twips

sys.path.insert(0, os.environ["SKILL_ROOT"])
from scripts.table_geometry import (  # noqa: E402
    apply_table_geometry,
    column_widths_from_weights,
    section_content_width_dxa,
    set_cell_shading,
    set_repeat_table_header,
)


def set_chinese_font(style, size_pt):
    style.font.name = "Times New Roman"
    style.font.size = Pt(size_pt)
    fonts = style.element.get_or_add_rPr().get_or_add_rFonts()
    fonts.set(qn("w:ascii"), "Times New Roman")
    fonts.set(qn("w:hAnsi"), "Times New Roman")
    fonts.set(qn("w:eastAsia"), "KaiTi")


output = Path(sys.argv[1]).resolve()
output.parent.mkdir(parents=True, exist_ok=True)
document = Document()
section = document.sections[0]
section.page_width = Twips(11906)
section.page_height = Twips(16838)
section.top_margin = Twips(1440)
section.right_margin = Twips(1797)
section.bottom_margin = Twips(1440)
section.left_margin = Twips(1797)
section.header_distance = Twips(720)
section.footer_distance = Twips(720)

normal = document.styles["Normal"]
set_chinese_font(normal, 12)
normal.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
normal.paragraph_format.first_line_indent = Twips(480)
normal.paragraph_format.space_after = Pt(6)
normal.paragraph_format.line_spacing = 1.5
for name, size in (("Title", 18), ("Heading 1", 16), ("Heading 2", 14)):
    set_chinese_font(document.styles[name], size)

document.add_heading("示例标题", level=0)
document.add_paragraph("正文直接写入完整内容。")
document.add_paragraph("项目符号条目", style="List Bullet")
document.add_paragraph("编号条目", style="List Number")

table = document.add_table(rows=2, cols=2)
table.cell(0, 0).text = "项目"
table.cell(0, 1).text = "说明"
table.cell(1, 0).text = "结构"
table.cell(1, 1).text = "首写合法"
for cell in table.rows[0].cells:
    set_cell_shading(cell, "1F3A5F")
width = section_content_width_dxa(section)
columns = column_widths_from_weights((1, 2), width)
apply_table_geometry(
    table,
    columns,
    table_width_dxa=width,
    cell_margins_dxa={"top": 0, "bottom": 0, "start": 108, "end": 108},
)
set_repeat_table_header(table.rows[0])

section.header.paragraphs[0].text = "示例页眉"
section.footer.paragraphs[0].text = "示例页脚"
document.save(output)
```

## Windows-safe builder script authoring

Use `apply_patch` to create a saved `.py` builder and run the file with the bundled Python runtime. After the first run, use `apply_patch` only for localized changes to that file. Keep long prose in a separate UTF-8 Markdown, text, or JSON file; load it in Python with `Path(path).read_text(encoding="utf-8")`.

Only for initial creation when the native file editor is unavailable, a single-quoted PowerShell here-string is the literal fallback. Never use this fallback to replace an existing builder. It does not expand `$`, `$()`, backticks, or backslashes. Write it with an explicit UTF-8-without-BOM encoder:

```powershell
$script = @'
from pathlib import Path

content_path = Path(__file__).with_name("content.md")
content = content_path.read_text(encoding="utf-8")
'@
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($builderPath, $script, $utf8NoBom)
```

Keep the here-string terminator `'@` at the start of its own line. Do not use a double-quoted here-string or `Set-Content` for generated source: interpolation and version-dependent encoding defaults make non-ASCII content fragile. Do not put the builder or document prose in `python -c`.

## Practical python-docx gotchas

### 1) Header/footer tables require a width
When adding tables to headers/footers, `add_table` requires an explicit width:

```python
from docx.shared import Inches
from docx.enum.text import WD_ALIGN_PARAGRAPH

section = doc.sections[0]
footer = section.footer
table = footer.add_table(rows=1, cols=3, width=Inches(6.5))
# Align text inside each cell
table.rows[0].cells[0].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.LEFT
```

### 2) Fonts can require setting both `run.font.name` and `w:rFonts`
Some renderers/Word builds don’t respect only `run.font.name`:

```python
from docx.oxml.ns import qn

run.font.name = "Gill Sans"
run._element.rPr.rFonts.set(qn("w:ascii"), "Gill Sans")
run._element.rPr.rFonts.set(qn("w:hAnsi"), "Gill Sans")
run._element.rPr.rFonts.set(qn("w:eastAsia"), "KaiTi")
```

### 3) “Clear header paragraph” isn’t always one call
If you need to replace an existing header paragraph, remove runs (or replace the paragraph XML). Avoid assuming a `clear()` method exists.

### 4) Tracked changes and comments are not first-class
If the user requests *real* tracked changes or *real* Word comments, plan for OOXML patching (see `ooxml/`).

## Completion

Use the parent skill's deterministic completion contract. Rendering is optional and only when the user explicitly requests visual inspection; it is diagnostic-only and does not block delivery.

## Output hygiene
Keep `/mnt/data` clean: deliverables only unless the user asks for intermediate render artifacts.
