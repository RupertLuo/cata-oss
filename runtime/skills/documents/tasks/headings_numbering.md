# Task: Heading hierarchy + multilevel numbering (H1/H2/H3)

## Goal
Produce structured documents that are consistent, readable, and TOC-friendly.

## Native TOC boundary

- Build Word navigation from real `Heading 1`, `Heading 2`, and `Heading 3`, or product styles with matching `w:outlineLvl`.
- Use a complex `TOC \o "1-3" \h \z \u` field with separate begin, instruction, separate, cached-text, and end runs.
- Mark the begin field `w:dirty="true"`; keep exactly one `w:updateFields w:val="true"` in schema order.
- Materialize and format `TOC1`, `TOC2`, and `TOC3` styles.
- Treat cached TOC text as stale until Word updates it; do not claim final pagination from a headless build.
- For Google Docs import, use headings and link-only internal navigation without Word page numbers.
- Preserve an existing native TOC in a user template and mark it dirty.

## Rules of thumb
1. **Use paragraph styles**, not direct formatting.
   - Good: `p.style = doc.styles["Heading 1"]`
   - Bad: make text 16pt bold in a Normal paragraph and hope it behaves like a heading.
2. Keep heading hierarchy consistent: don’t jump from Heading 1 → Heading 3 unless the document truly skips a level.
3. Numbered headings are *not* the same thing as bullet lists. If you need Word’s multilevel numbering, use a template where the numbering definitions already exist (DOTX), or accept that it’s brittle to generate from scratch.

## Minimal python-docx patterns

### Set heading styles
```python
from docx import Document

doc = Document()
doc.add_paragraph("Executive Summary", style="Heading 1")
doc.add_paragraph("Background", style="Heading 2")
doc.add_paragraph("Prior Work", style="Heading 3")
doc.save("out.docx")
```

### Avoid direct formatting
If you must adjust typography, do it by editing the style definitions (template) rather than changing every paragraph.

## Validate structure quickly
```bash
python scripts/heading_audit.py /mnt/data/input.docx
```

## Deterministic checks

- Run `scripts/heading_audit.py` to reject fake headings and hierarchy jumps.
- Inspect style IDs and `w:outlineLvl` when a product uses custom heading styles.
- Confirm a native TOC is dirty and update-on-open is unique; do not infer page numbers from a headless export.

## Common pitfalls
- Mixing manual numbering (“1. ” typed in text) with TOC-generated numbering
- Using Normal paragraphs with bold/size changes instead of Heading styles
- Having different documents disagree on what Heading 1/2/3 look like (solve with templates)
