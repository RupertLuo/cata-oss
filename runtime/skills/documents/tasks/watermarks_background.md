# Watermarks + Background Elements

## Goal
Detect and carefully remove watermark-like background elements from a DOCX while preserving unrelated header/footer structures.

## What watermarks are in Word
Watermarks are often implemented as **VML shapes in headers**:
`w:hdr → w:p → w:r → w:pict → v:shape → v:textpath string="DRAFT"`

Other documents may use DrawingML shapes or background images.

## Steps
1. Audit the document:
   ```bash
   python scripts/watermark_audit_remove.py input.docx --mode report
   ```

2. Remove (heuristic) by matching a substring inside the watermark text:
   ```bash
   python scripts/watermark_audit_remove.py input.docx --mode remove --contains DRAFT --out cleaned.docx
   ```

3. Re-run report mode and require zero matching watermark hits. Compare header/footer part hashes, relationships, shapes, and text before/after so unrelated content remains unchanged.

Only when the user explicitly requests a visual watermark comparison, run `render_and_diff.py` once. It is diagnostic-only and does not block delivery or authorize another removal pass.

## Pitfalls
- Removal is heuristic: it can delete legitimate header graphics if they match the substring.
- Some VML watermarks may not show in document previews. When in doubt, validate in Word.
