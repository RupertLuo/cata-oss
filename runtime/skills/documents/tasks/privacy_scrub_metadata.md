# Privacy Scrub (Remove Personal Metadata)

## Goal
Produce a `.docx` suitable for external sharing by removing common personal /
machine metadata:
- Core properties: creator, lastModifiedBy
- Custom properties: docProps/custom.xml (if present)
- Word revision session IDs (rsid* attributes) in story parts

This does **not** remove semantic content (text/images) and does not redact PII in the content. For content redaction, use `redact_docx.py`.

## Scrub a doc
```bash
python scripts/privacy_scrub.py input.docx --out scrubbed.docx
```

## Verify

Inspect `docProps/core.xml`, `docProps/app.xml`, custom properties, all story
parts, comments, tracked-change author attributes, and `rsid*` attributes. Run
text extraction to confirm semantic content was not removed.

## Pitfalls
- Some viewers may cache author info outside the file; check the resulting `docProps/core.xml` and reopen a fresh copy when this is high-stakes.
- If you need to keep custom properties (e.g., templates), do not run this.
- Only when the user explicitly requests visual inspection, render once as a diagnostic; it does not block the privacy result.
