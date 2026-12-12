# Task: Insert and maintain a native Table of Contents (TOC)

## Contract

- Build Word navigation from real `Heading 1`, `Heading 2`, and `Heading 3`, or product styles with matching `w:outlineLvl`.
- Use a complex `TOC \o "1-3" \h \z \u` field with separate begin, instruction, separate, cached-text, and end runs.
- Mark the begin field `w:dirty="true"`; keep exactly one `w:updateFields w:val="true"` in schema order.
- Materialize and format `TOC1`, `TOC2`, and `TOC3` styles.
- Treat cached TOC text as stale until Word updates it; do not claim final pagination from a headless build.
- For Google Docs import, use headings and link-only internal navigation without Word page numbers.
- Preserve an existing native TOC in a user template and mark it dirty.
- Add or update the native TOC from the task's original builder. Do not create a later TOC-only repair script.

## Workflow

1. Add one paragraph containing `[[TOC]]` where the directory belongs.
2. Use real heading styles or product styles with matching outline levels.
3. During the first build, invoke the packaged helper from the original builder. For an existing-document edit where the helper is the requested operation, run:

   ```bash
   python scripts/insert_toc.py /mnt/data/input.docx --out /mnt/data/with_toc.docx
   ```

4. Run `scripts/heading_audit.py` and `scripts/fields_report.py` as deterministic checks. The document opens in Word with its native TOC marked for automatic refresh.

Do not build a static page-number directory, count rendered pages, inspect `page_count`, fill in page numbers manually, or create `fix_toc*.py`. Use `scripts/internal_nav.py` only when the requested destination needs link-only navigation, especially Google Docs.
