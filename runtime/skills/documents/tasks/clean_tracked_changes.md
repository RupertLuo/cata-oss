# Accept / Reject Tracked Changes (produce a clean DOCX)

## Goal
Given a `.docx` with tracked changes (redlines), produce a **final clean** copy with changes accepted or rejected and verify the revision structure.

## What tracked changes are (OOXML)
Tracked changes are usually wrappers in `word/document.xml`:
- `w:ins` — inserted content
- `w:del` — deleted content
- sometimes: `w:moveTo` / `w:moveFrom` for moved text

Leaving revision wrappers or tracking settings in place is the common structural failure.

## Steps
1. **Inspect** how many revisions exist:
   ```bash
   python scripts/accept_tracked_changes.py input.docx --mode report
   ```
2. **Accept** all tracked changes into a clean copy:
   ```bash
   python scripts/accept_tracked_changes.py input.docx --mode accept --out accepted.docx
   ```
   (Or reject):
   ```bash
   python scripts/accept_tracked_changes.py input.docx --mode reject --out rejected.docx
   ```
3. Run `--mode report` on the output and require zero targeted revision wrappers. Compare extracted text before/after according to accept/reject semantics, confirm `w:trackRevisions` is absent unless retained intentionally, and validate the package.

## Pitfalls
- This is a pragmatic helper, not a perfect Word revision engine.
- Re-run `--mode report` on the output; it should be zero.
- If Word-specific revision constructs remain, report the unsupported constructs instead of claiming a clean copy.
- Only when the user explicitly requests a visual redline check, render once as a diagnostic; it does not block structural completion.
