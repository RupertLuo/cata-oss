# Task: Fields and update behavior (TOC / page # / refs)

## Native-field contract

- Build Word navigation from real `Heading 1`, `Heading 2`, and `Heading 3`, or product styles with matching `w:outlineLvl`.
- Use a complex `TOC \o "1-3" \h \z \u` field with separate begin, instruction, separate, cached-text, and end runs.
- Mark the begin field `w:dirty="true"`; keep exactly one `w:updateFields w:val="true"` in schema order.
- Materialize and format `TOC1`, `TOC2`, and `TOC3` styles.
- Treat cached TOC text as stale until Word updates it; do not claim final pagination from a headless build.
- For Google Docs import, use headings and link-only internal navigation without Word page numbers.
- Preserve an existing native TOC in a user template and mark it dirty.

Common fields:
- `PAGE` — current page number
- `NUMPAGES` — total page count
- `TOC` — table of contents
- `REF` / `PAGEREF` — cross references (often "see page X")

## Deterministic workflow

Run a field inventory:

```bash
python scripts/fields_report.py /mnt/data/input.docx
```

If the document contains native fields, keep one schema-ordered update-on-open setting. Word is the reference implementation for materializing final page-dependent values; the headless build reports cached values as stale rather than guessing them.

## Deterministic rendering workaround (when you can't update fields)
If your goal is **stable PNG regression testing** (not perfect Word semantics), you can
*materialize* some field results into literal text so headless renders won't omit them:

```bash
# Replace REF/PAGEREF blocks with their currently cached visible text
python scripts/flatten_ref_fields.py input.docx --out ref_flattened.docx

# Materialize SEQ/REF results (e.g., caption numbers / cross-refs)
python scripts/fields_materialize.py ref_flattened.docx --out fields_materialized.docx
```

This does not refresh TOC/PAGE/NUMPAGES and must not be used to claim final pagination. Only when the user explicitly requests checking a concrete visible field result may the optional visual diagnostic task be used; it is diagnostic-only and does not block delivery.
