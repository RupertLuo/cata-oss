# True Footnotes / Endnotes (OOXML parts, numbering, refs)

## Goal
Add or audit **true** footnotes/endnotes in a `.docx` and verify their package structure.

## What footnotes/endnotes are (OOXML)
Footnotes and endnotes are **not** "text in the footer." They live in separate parts:
- `word/footnotes.xml`
- `word/endnotes.xml`

And the body refers to them using references:
- `w:footnoteReference w:id="N"`
- `w:endnoteReference w:id="N"`

The note parts also contain required separators (`w:id=-1` and `w:id=0`).

## Audit
Use the reporter to see what a doc contains:
```bash
python scripts/footnotes_report.py input.docx
```

## Insert a note (minimal helper)
This repo includes `insert_note.py` which patches OOXML to insert a note.

1. Add a marker into the document where you want the reference:
- `[[FN]]` for a footnote
- `[[EN]]` for an endnote

2. Insert the note:
```bash
python scripts/insert_note.py input.docx --kind footnote --marker "[[FN]]" --text "Footnote text" --out with_fn.docx
python scripts/insert_note.py input.docx --kind endnote  --marker "[[EN]]" --text "Endnote text"  --out with_en.docx
```

3. Run `scripts/footnotes_report.py` and confirm the note part, separator entries, unique reference IDs, matching note IDs, document relationship, and content-type override.

## Pitfalls
- Some consumers are strict about separator entries in footnotes.xml/endnotes.xml.
- If the marker appears but note text doesn't, run `footnotes_report.py` to confirm:
  - reference IDs exist in `document.xml`
  - note IDs exist in `footnotes.xml`/`endnotes.xml`
- Only when the user explicitly requests a visual note-position check, render once as a diagnostic; it does not block structural delivery.
