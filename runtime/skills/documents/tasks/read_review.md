# Task: Read / review an existing DOCX

## Deterministic review surface

- Extract complete text and tables, including headers, footers, notes, comments, and tracked text where relevant.
- Use `python-docx`, direct OOXML inspection, and the task-specific audits for headings, fields, images, sections, comments, revisions, and relationships.
- Answer the user's review question without editing or re-exporting the source.

## Default method

Use deterministic inspection first:

Run `python scripts/validate_docx.py --input /mnt/data/input.docx` before relying on extracted content. Use `scripts/heading_audit.py`, `scripts/fields_report.py`, and the other feature-specific audits only when the review question requires them.

Run only the audits relevant to the question and cite the original DOCX. Do not create a replacement document for a read-only review.

## Notes on redlines vs comments

- Verify tracked changes and comments structurally with their OOXML guides; screenshots are not proof of either feature.

## Optional visual diagnostics

Only when the user explicitly requests visual review, use `tasks/verify_render.md` once for the requested pages or issue. This is diagnostic-only, does not block the content review, and does not authorize edits.
