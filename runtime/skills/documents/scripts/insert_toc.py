#!/usr/bin/env python3
"""Insert a Table of Contents (TOC) field at a placeholder paragraph.

Default behavior
----------------
- Finds a paragraph whose full text equals the placeholder token (default: "[[TOC]]").
- Replaces it with a Word TOC field code (complex field with fldChar begin/separate/end).
- Sets the document setting "updateFields on open" so Word refreshes TOC/page/refs when opened.

Why this exists
---------------
TOCs are extremely common in reports, and a stale TOC is often because:
- headings aren't using Heading 1/2/3 styles, or
- the cached field result has not yet been refreshed by Word.

This script creates a schema-ordered native TOC and marks it for automatic refresh.
It does not claim final pagination from the headless build.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

from docx import Document
from docx.enum.style import WD_STYLE_TYPE
from docx.enum.text import WD_TAB_ALIGNMENT, WD_TAB_LEADER
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt

UPDATE_FIELDS_SUCCESSORS = (
    "w:hdrShapeDefaults",
    "w:footnotePr",
    "w:endnotePr",
    "w:compat",
    "w:docVars",
    "w:rsids",
    "m:mathPr",
    "w:attachedSchema",
    "w:themeFontLang",
    "w:clrSchemeMapping",
    "w:doNotIncludeSubdocsInStats",
    "w:doNotAutoCompressPictures",
    "w:forceUpgrade",
    "w:captions",
    "w:readModeInkLockDown",
    "w:smartTagType",
    "sl:schemaLibrary",
    "w:shapeDefaults",
    "w:doNotEmbedSmartTags",
    "w:decimalSymbol",
    "w:listSeparator",
)


def _ensure_toc_styles(document) -> None:
    """Materialize native TOC 1/2/3 styles with deterministic tab geometry."""

    section = document.sections[0]
    right_tab = section.page_width - section.left_margin - section.right_margin
    for level in (1, 2, 3):
        name = f"TOC {level}"
        try:
            style = document.styles[name]
        except KeyError:
            style = document.styles.add_style(
                name, WD_STYLE_TYPE.PARAGRAPH, builtin=True
            )
        style.base_style = document.styles["Normal"]
        style.paragraph_format.left_indent = Pt(12 * (level - 1))
        style.paragraph_format.first_line_indent = Pt(0)
        style.paragraph_format.space_before = Pt(0)
        style.paragraph_format.space_after = Pt(0)
        tabs = style.paragraph_format.tab_stops
        tabs.clear_all()
        tabs.add_tab_stop(
            right_tab, WD_TAB_ALIGNMENT.RIGHT, WD_TAB_LEADER.DOTS
        )


def _set_update_fields_on_open(document) -> None:
    """Keep exactly one schema-ordered updateFields=true setting."""

    settings = document.settings.element
    matches = settings.findall(qn("w:updateFields"))
    update_fields = matches[0] if matches else OxmlElement("w:updateFields")
    for duplicate in matches[1:]:
        settings.remove(duplicate)
    if not matches:
        settings.insert_element_before(update_fields, *UPDATE_FIELDS_SUCCESSORS)
    update_fields.set(qn("w:val"), "true")


def _clear_paragraph(p) -> None:
    for r in list(p.runs)[::-1]:
        p._p.remove(r._r)


def _field_run(paragraph, element) -> None:
    paragraph.add_run()._r.append(element)


def _add_toc_field(paragraph, levels: str = "1-3") -> None:
    """Insert an ordered, dirty complex TOC field into a paragraph."""

    begin = OxmlElement("w:fldChar")
    begin.set(qn("w:fldCharType"), "begin")
    begin.set(qn("w:dirty"), "true")
    _field_run(paragraph, begin)

    instruction = OxmlElement("w:instrText")
    instruction.set(qn("xml:space"), "preserve")
    instruction.text = f' TOC \\o "{levels}" \\h \\z \\u '
    _field_run(paragraph, instruction)

    separate = OxmlElement("w:fldChar")
    separate.set(qn("w:fldCharType"), "separate")
    _field_run(paragraph, separate)

    cached = OxmlElement("w:t")
    cached.text = "目录将在 Word 打开时自动更新"
    _field_run(paragraph, cached)

    end = OxmlElement("w:fldChar")
    end.set(qn("w:fldCharType"), "end")
    _field_run(paragraph, end)


def main() -> None:
    ap = argparse.ArgumentParser(description="Insert a Word TOC field at a placeholder paragraph.")
    ap.add_argument("docx", type=Path)
    ap.add_argument("--out", type=Path, default=None, help="Output DOCX path (default: in-place)")
    ap.add_argument("--placeholder", default="[[TOC]]", help="Paragraph text token to replace")
    ap.add_argument("--levels", default="1-3", help='Heading levels range, e.g. "1-3"')
    args = ap.parse_args()

    in_path = args.docx
    if not in_path.exists():
        raise FileNotFoundError(in_path)
    out_path = args.out or in_path
    if out_path != in_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(in_path, out_path)

    doc = Document(str(out_path))
    target = None
    for p in doc.paragraphs:
        if (p.text or "").strip() == args.placeholder:
            target = p
            break
    if target is None:
        raise RuntimeError(
            f"Could not find a paragraph whose text == placeholder {args.placeholder!r}. "
            "Tip: add a single paragraph containing that token."
        )

    _clear_paragraph(target)
    _ensure_toc_styles(doc)
    _add_toc_field(target, levels=args.levels)
    _set_update_fields_on_open(doc)
    doc.save(str(out_path))

    print(f"[OK] Inserted TOC field at placeholder {args.placeholder!r} → {out_path}")
    print("The native TOC is marked dirty and will update automatically when opened in Word.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        if os.environ.get("DOCS_DEBUG") == "1":
            raise
        print(f"[ERROR] {e}", file=sys.stderr)
        raise SystemExit(2)
