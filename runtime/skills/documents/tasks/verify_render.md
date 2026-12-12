# Optional visual diagnostic

## Invocation boundary

Run this task only when the user explicitly requests a visual preview or visual
verification. It is diagnostic-only and does not replace deterministic DOCX
validation.

## Workflow

1. Run `python scripts/validate_docx.py --input <docx>` and record the file's
   SHA-256.
2. Open that exact file in the host document editor. If the host explicitly
   exposes a page renderer, it may be used instead.
3. Inspect only the requested pages or issue: clipping, overlap, object
   placement, table wrapping, font substitution, headers, footers, blank pages,
   or section breaks.
4. Confirm the inspected file still has the recorded SHA-256.

Comments, relationships, fields, accessibility, and tracked-change structure
must use their deterministic audits; a preview cannot prove them. If the host
editor or renderer is unavailable, retain the structurally validated DOCX and
report that visual inspection was unavailable.

Do not return screenshots unless the user requested them.
