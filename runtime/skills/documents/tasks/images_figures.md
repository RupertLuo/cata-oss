# Task: Images/figures placement + anchoring pitfalls

## Goal
Keep image parts, relationships, geometry, anchors, alt text, and captions coherent in Word.

## Key reality
Image placement is a common automated-renderer-vs-Word mismatch.

## Inline vs floating
- **Inline** (`wp:inline`): behaves like a big character in the text flow. Most reliable for automation.
- **Floating/anchored** (`wp:anchor`): supports text wrapping, precise positioning, and "keep with paragraph" effects — also most likely to render differently between apps.

## Recommendations
1. Prefer **inline** images for automation unless you truly need wrap-around.
2. Use high-resolution sources and let Word scale down (avoid scaling up low-DPI images).
3. Keep a caption in a separate paragraph immediately after the image.

## Audit
```bash
python scripts/images_audit.py /mnt/data/input.docx
```

If you see `anchor` rows, audit their extents, position, wrap rules, source relationship, and containing paragraph.

## Deterministic checks

- Every `r:embed` resolves to an existing media part and compatible content type.
- Extents are positive and within the intended section content box.
- Alt text and caption/bookmark relationships meet the task contract.
- Only when the user explicitly requests visual image placement, render once as a diagnostic; it does not block delivery.

## Common pitfalls
- Floating images shifting pages after small text edits
- Wrap modes causing overlap in automated renders
- Copy/pasted images with huge DPI metadata leading to surprising sizes
