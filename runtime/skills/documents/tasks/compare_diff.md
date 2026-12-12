# Compare / Diff Two DOCXs (structural by default)

## Goal

Given two `.docx` files, produce a deterministic comparison bundle:

- text and table-content differences
- styles, numbering, sections, relationships, fields, and package-part differences
- a machine-readable summary

## Steps

1. Extract text and package inventories, then compare the applicable XML parts and relationships.
2. Report semantic and structural changes separately so layout reflow is not mistaken for content loss.
3. Only when the user explicitly requests a visual comparison, run the retained helper once:

   ```bash
   python scripts/render_and_diff.py a.docx b.docx --outdir diff_out
   ```

4. For that optional visual diagnostic, inspect:

   - Optional visual artifact list (does not block delivery):
   - `diff_out/a_render/all-pages.png`
   - `diff_out/b_render/all-pages.png`
   - `diff_out/diff_pages/all-pages.png` when `visual_changed` is true
   - `diff_out/text_diff.txt`
   - `diff_out/summary.json`

## Deterministic review checklist

- Confirm text, tables, field codes, bookmarks, relationships, styles, numbering, and section properties changed only as intended.
- Confirm the summary hashes identify the exact two inputs.
- Treat any image diff as diagnostic-only; it does not block delivery and does not authorize editing either document.

## Pitfalls

- Word comparison and renderer output may differ from package semantics; the structural diff remains authoritative for this task.
- Page reflow and rasterization noise are not content changes.
