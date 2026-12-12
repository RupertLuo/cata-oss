# Report formatting and full-output inspection

Use this procedure only for Academic Paper's `FORMAT` action after the current
Semantic source has either passed professional review or reached a saved
professional end after the permitted repair work. The fixed document Preflight and
the final report use the same selected tools, citation resource, template, and
font routes; the fixed sample proves capability only, not report quality.
Formatter receives the actual Paper assessment, Reviewer synthesis or upstream
stop, unresolved findings, and the professional end basis without changing them.

## Preserve one complete source

Copy the readable Markdown and every workspace-relative linked material into the
delivery without shortening or substituting content. Preserve the one integrated
summary, body, data, TeX math, editable formulas, actual figures and captions,
source notes, citations and references, information-box text, long tables,
method/data/company-profile appendices, and navigation or cross-references that
apply. The three formats may paginate and decorate differently, but they must
carry the same claims, values, qualifications, and meaning.

Represent every reader-essential evidence or supporting-material entry as an
actual relative Markdown link. A filename shown only in inline or fenced code is
not an attachment. Do not copy unrelated workspace files or overwrite historical
source materials. Verify the links after moving the delivery directory; a missing,
non-file, aliased, or out-of-workspace target remains a reported limitation and
prevents a complete result.

Keep the existing title, subtitle, date, and scope as one title block before
the contents, and include those visible values in content comparison. Preserve
handwritten Markdown chapter numbers; the PDF template must not add another
numbering layer.

Use the visible figure caption paragraph and the native table caption as the only
caption sources. Their numbers,
list entries and `Figure`/`图`/`圖` or `Table`/`表` references follow actual object
order; preserve existing appendix letters. Remove only an exactly duplicated
renderer label, never source notes, units, conditions or interpretation.
Do not infer a table caption from ordinary prose or a chapter heading. Emit a
figure or table list only when that object type exists, and apply the same rule
when checking navigation.

Do not create a new conclusion-bearing figure after review. Do not remove a
table field, source, appendix item, box, risk word, star, or trend label because
it is difficult to lay out. Market decoration may be omitted when it would add
material conversion complexity; record that reason and retain the content and
information function in clear professional text.

## Use the Preflight-selected routes

Use the actual document Preflight result from this run. Preserve its selected
routes, selected Python interpreter, supply records, and host capability history,
including failed calls and corrections; the
history explains the selection but does not reopen it after the fixed sample has
passed:

1. Run Pandoc with its built-in citeproc and the selected formal CSL and
   bibliography when citation data is supplied. The Markdown remains readable.
2. For Word production, use the verified harness producer first. When absent,
   use Pandoc and apply the same editable OOXML formatting exercised by
   Preflight; use python-docx or targeted OOXML only for necessary native
   structure. The Pandoc route embeds Source Han TC static Regular/Bold; selected
   SimSun/KaiTi remain renderer-visible system fonts with explicit synthetic
   bold. A harness producer must ensure actual renderer visibility and verify the
   effective weights. Never make a page screenshot
   the DOCX.
3. Produce the internal TeX with the Preflight template and compile the LaTeX
   formal PDF with the selected XeLaTeX or Tectonic engine. Pass the reported
   shared Tectonic cache directory and cached-only policy unchanged; run
   Python-based formatting checks with the selected interpreter. An absent or
   incomplete required cache stops FORMAT with the reported continuation.
   A Word-rendered PDF is only a pagination copy and is never the formal PDF.
4. Paginate the exact final DOCX through the verified harness renderer. Use
   LibreOffice only when Preflight established that the harness pagination
   capability was unavailable. Consume the exact verified executable path from
   that Preflight result, including a shared administrative expansion when one
   was supplied. FORMAT must not rediscover, reinstall, redownload, or alter the
   route.

The default delivery contains `.md`, `.docx`, and `.pdf`. Keep `.tex` and the
Word pagination PDF as internal FORMAT materials.

## Page and font rules

Both editable DOCX and LaTeX formal PDF use A4 paper, 12 pt body text, 2.54 cm
margins on every side, and double spacing. English body text uses Times New
Roman; actual English monospace uses Courier New. Word and LaTeX CJK text reuse
the exact Preflight selection: on Windows, Source Han Serif TC static Regular/Bold,
SimSun, or KaiTi; on macOS, Source Han Serif TC static Regular/Bold, because
SimSun and KaiTi are Windows system fonts. Preserve the source's simplified or traditional Chinese text.
Verify that every used CJK weight uses the selected family and native or
synthetic bold mode in actual Word and TeX output; the fixed Preflight sample
verifies both Regular and Bold.
A family
name in DOCX or a readable fallback is insufficient. Do not use DengXian or
silently substitute a missing required font. Formatter consumes
`font_selection` and never reselects default Source Han.

Retain useful source column proportions for long tables, allow rows to split
only when readable, repeat header rows on continuation pages, and keep every
DOCX table cell vertical alignment set to center. Keep the native table caption
with the first row, but allow the table to continue across pages. A figure and a table may both
remain when the figure explains relationships and the table preserves exact
values.

## Inspect the complete products

Reopen the DOCX package and confirm native text, headings, tables, formulas,
drawings, links, page settings, styles, repeated headers, column widths, and
vertical cell alignment. Compare extracted DOCX and formal-PDF content against
an independent inventory of the Markdown's headings, table rows and columns,
values, formula text, content-bearing image alt and native caption/source markers, citations, information-box
text, references, and appendix endings. Semantic comparison may normalize
formatting whitespace; it must not accept missing or changed content.

Render every page of the exact final DOCX pagination copy and every page of the
LaTeX formal PDF. Inspect every page image at readable size for missing glyphs,
clipping, overlap, overflow, blank pages, unreadable tables, detached captions,
missing figures, broken long-table continuation, and bad page transitions. If a
host page or timeout limit applies, record the actual limit and inspect exhaustive
page ranges from the same complete product. The ranges must cover `1..N` once
combined; inspecting only the first pages is incomplete.

## Completion and recovery

Keep these states separate:

- professional result: the actual `PASS`, `REPAIR`, `BLOCKED`, or upstream ended
  result and its unresolved effects;
- technical status: all requested conversions and reopen/render operations ran;
- format status: all content and every page check passed.

FORMAT ready does not require professional PASS. Technical and format completion
plus the actual Markdown, editable DOCX, and LaTeX formal PDF permit FORMAT
`ready`; the professional result remains unchanged. Return the FORMAT decision to
Runner in lowercase, as `--decision ready`, `--decision incomplete` or
`--decision repair`; uppercase `PASS`, `REPAIR` and `BLOCKED` name professional
results only. A pure display or compilation failure resumes
the Paper Formatter at the affected output, retaining the source, other outputs,
page images, and active professional-round totals. If a shared template, font,
CSL, or conversion path changes, rerun the affected fixed Preflight sample and
the affected final outputs.

Formatter follows the two source-issue exits in
[the Formatter role](../agents/formatter_agent.md). Conversion-created
semantic distortion remains a format defect and must be fixed to match the source.
Do not count an unchanged compile retry as professional review. When full conversion or inspection remains
impossible, preserve the available files and exact resume location and report
format incomplete; do not shorten the report or claim delivery.
