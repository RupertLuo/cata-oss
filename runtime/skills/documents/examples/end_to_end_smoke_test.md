# End-to-end smoke test (optional)

This is a quick deterministic checklist for the builder and helper scripts.

## 1) Validate structure
```bash
python scripts/validate_docx.py --input /mnt/data/some.docx
```

## 2) Add header date, page numbers, hyperlink
```bash
python scripts/docx_ooxml_patch.py /mnt/data/some.docx \
  --header-date "Date: 01/05/2026" \
  --add-page-numbers \
  --hyperlink-first "https://example.com"
```

## 3) Add comment (structural)
```bash
python scripts/docx_ooxml_patch.py /mnt/data/some.docx \
  --add-comment --comment-text "Hello comment"  # optionally add --contains "..." to anchor elsewhere
```

## 4) Tracked replace
If you already have a `<w:ins w:id="102">` in the doc:
```bash
python scripts/docx_ooxml_patch.py /mnt/data/some.docx \
  --enable-track --tracked-replace-ins-id 102 --new-text " HELLO"
```

## 5) Finish deterministically

Re-run `scripts/validate_docx.py`, run the feature-specific reports for fields,
comments, tracked changes, and relationships, then record the final DOCX
SHA-256.

Only when the user explicitly requests a visual smoke check, open the final
file in the host document editor or a renderer explicitly supplied by the host.
That check is diagnostic-only and does not block the smoke test.
