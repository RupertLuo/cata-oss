# Task: Internal navigation links (Top/Bottom/TOC + jump links)

## Goal
Create deterministic **internal hyperlinks** inside a DOCX so readers can quickly jump:
- TOC entry → section
- section header → back to TOC
- quick links → Top / Bottom
- quick links → Figure/Table caption numbers (when bookmarks exist)

This is especially useful for long reports, specs, or demo/QA artifacts.

## Key idea
Word internal links are `w:hyperlink w:anchor="<bookmarkName>"`.

This bundle provides `scripts/internal_nav.py` to add link-only navigation for destinations that do not preserve Word field behavior:
- `TOC` bookmark + a link-only section without page numbers
- `Top` / `Bottom` bookmarks
- bookmarks on headings (either `Heading 1/2/3` styles **or** `w:outlineLvl`)
- "Back to TOC" links on each heading
- a quick-links bar (Top/Bottom/TOC + figN/tblN if present)

## Workflow

### Option A: Deterministic link-only navigation

1) Ensure your document has "headings".

Prefer real heading styles (`Heading 1/2/3`). If the document doesn't use heading styles, a practical alternative is setting `w:outlineLvl` on the heading paragraphs (outline level 0 == top-level). This can be done via OOXML patching.

2) (Optional) Add figure/table caption bookmarks first

If you want jump links for figures/tables, run:

```bash
python scripts/captions_and_crossrefs.py /mnt/data/in.docx /mnt/data/with_caps.docx --figures --tables --bookmarks
```

3) Add navigation

```bash
python scripts/internal_nav.py /mnt/data/with_caps.docx --out /mnt/data/with_nav.docx
```

4) Run the deterministic hyperlink and bookmark checks; confirm every anchor has a matching bookmark and every generated relationship is valid.

### Option B: Word-native TOC field (requires a field update)

If you need a true Word TOC with page numbers, use `tasks/toc_workflow.md`.

The native boundary is shared across both navigation tasks:

- Build Word navigation from real `Heading 1`, `Heading 2`, and `Heading 3`, or product styles with matching `w:outlineLvl`.
- Use a complex `TOC \o "1-3" \h \z \u` field with separate begin, instruction, separate, cached-text, and end runs.
- Mark the begin field `w:dirty="true"`; keep exactly one `w:updateFields w:val="true"` in schema order.
- Materialize and format `TOC1`, `TOC2`, and `TOC3` styles.
- Treat cached TOC text as stale until Word updates it; do not claim final pagination from a headless build.
- For Google Docs import, use headings and link-only internal navigation without Word page numbers.
- Preserve an existing native TOC in a user template and mark it dirty.

## Deliverables
- Internal navigation is part of the final DOCX.
- Rendered PNGs are **internal QA only** unless the user explicitly asks for them.
