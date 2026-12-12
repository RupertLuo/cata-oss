# Design Presets

Use this reference for new DOCX creation and major rewrites. Existing-document edits should preserve the source document's style unless the user asks for a redesign.

## Required workflow

1. Pick exactly one preset or archetype alias before drafting. If the target surface is a net-new Google Doc, pick `google_docs_default` unless the user explicitly asks for a special or highly polished visual treatment.
2. Resolve it into a concrete token map with exact values for every preset-controlled property: page geometry, margins, header/footer distance, body spacing, heading spacing, line spacing, list marker alignment, list text indent, hanging indent, table widths, table indents, cell margins, colors, and fills.
3. Apply the tokens through Word styles, pinned list styles or purpose-built numbering definitions, explicit table geometry, callout styles, headers, and footers.
4. Treat any deviation as a named override and reuse that override consistently.
5. Before delivery, audit the DOCX against the selected token map with deterministic checks. Inspect styles, numbering definitions, section properties, or table XML only when the selected preset or a concrete validation failure makes that inspection necessary.

Do not combine presets in one document unless the user explicitly asks for a mixed style system. Do not rely on Word defaults, inherited built-in style values, or approximate visual matches. If a value appears in the selected preset, encode that exact value in the DOCX. Google Docs-targeted documents are not a reason to fall back to a Word-oriented preset by document archetype alone; use `google_docs_default` first, then treat any special styling as an explicit override.

## Exactness requirement

Preset compliance means the generated DOCX carries the selected preset's actual numbers:

- Paragraph styles must encode the preset's font, size, color, `before`, `after`, and line spacing values. For OOXML, this means values such as `w:before`, `w:after`, and `w:line` are present where the preset controls them.
- For simple one-level lists, a preset is satisfied by one of the pinned `List Bullet*` or `List Number*` styles with real `w:numPr`, plus explicit style/paragraph overrides for indentation, hanging indent, tabs, spacing, and typography. Audit the resolved paragraph and numbering properties. Do not patch the default numbering XML for an ordinary one-level list or hard-code the default template's numbering IDs. Use custom numbering OOXML only when the request requires multilevel semantics that the six pinned styles cannot express; then follow the ordered construction recipe in `tasks/create_edit.md` and resolve IDs from the package rather than assuming them.
- Tables must use fixed DXA geometry. `tblW`, `tblGrid/gridCol`, and every `tcW` must agree with the preset or a named table-pattern override. `tblInd` must match the start cell margin token so the visible outer border aligns with surrounding paragraph text.
- Table-adjacent citation text must use the selected preset's `table_citation_text` component token instead of inheriting body or caption defaults.
- Page setup must encode the preset's page size, margins, usable width, and header/footer distances in section properties.
- Named overrides are allowed only when the document needs a specific exception. Record the override and apply it consistently; do not let ad-hoc direct formatting drift across similar elements.

## Shared base tokens

All presets inherit these values unless they override them.

| Token | Value |
|---|---|
| Page size | US Letter, 8.5 x 11 in, portrait |
| Margins | 1.0 in top/right/bottom/left |
| Header/footer distance | 0.492 in |
| Usable width | 6.5 in / 9360 DXA |
| Base body style | `Normal` |
| Default base font | Calibri |
| Default Chinese font | `KaiTi`, encoded as `w:eastAsia="KaiTi"` |
| Default base size | 11 pt |
| Heading 1 | 16 pt, `#2E74B5` |
| Heading 2 | 13 pt, `#2E74B5` |
| Heading 3 | 12 pt, `#1F4D78` |
| Table width | 6.5 in / 9360 DXA |
| Table indent | 120 DXA / 0.083 in, matching default start cell margin |
| Table geometry | fixed DXA `tblW`, `tblInd`, `tblGrid`, and matching `tcW` |
| Table default visual | thin single grid, white body cells, restrained optional header/callout fill |
| Header/footer style | quiet running label/header rule and muted right-aligned page number for multi-page polished docs |

Google Docs exception: `google_docs_default` overrides the shared color, furniture, and table defaults. Its output should feel like a native Google Doc after import, not like a Word template imported into Docs.

## Chinese document baseline override

Apply this overlay after the selected preset for every net-new document or major rewrite that contains Chinese. Apply it to every preset, including `google_docs_default`. User instructions, a retained template, and an upstream format contract override this overlay. Small edits to existing documents preserve the source formatting.

When `chinese_document_baseline_override` is active, its page, body, and table tokens replace conflicting `google_docs_default` tokens. Title, heading, cover, TOC, signature, list, and chapter-numbering tokens remain controlled by the selected preset or a higher-priority authority.

```yaml
chinese_document_baseline_override:
  applies_when: "net-new or major rewrite containing Chinese"
  resolution_order: after_selected_preset
  overridden_by: [explicit_user_request, retained_template, upstream_format_contract]
  page:
    size: A4
    orientation: portrait
    width_dxa: 11906
    height_dxa: 16838
    margins_dxa: {top: 1440, right: 1797, bottom: 1440, left: 1797}
    header_dxa: 720
    footer_dxa: 720
    content_width_dxa: 8306
    columns: 1
    line_grid_dxa: 360
  body:
    font_slots: {eastAsia: KaiTi, ascii: "Times New Roman", hAnsi: "Times New Roman"}
    size: 12pt
    weight: regular
    color: "#000000"
    alignment: justified
    before: 0pt
    after: 6pt
    line_spacing: 1.5
    first_line_indent_dxa: 480
  tables:
    width_dxa: 8306
    indent_dxa: 108
    column_widths: content_driven_sum_to_width
    autofit: false
    font_slots: {eastAsia: KaiTi, ascii: "Times New Roman", hAnsi: "Times New Roman"}
    font_size: 10.5pt
    horizontal_alignment: center
    vertical_alignment: center
    paragraph: {before: 0pt, after: 0pt, line_spacing: single}
    row_height: {value_dxa: 397, rule: atLeast}
    fixed_row_height: false
    cell_margins_dxa: {top: 0, bottom: 0, start: 108, end: 108}
    borders: {style: single, width_pt: 0.5, color: "#000000"}
    header: {fill: "#1F3A5F", text_color: "#FFFFFF", bold: true, repeat: true}
    data_row_fills: {odd: "#FFFFFF", even: "#F2F4F7"}
    horizontal_named_override: allowed
```

## OOXML conversion cheatsheet

| Design value | OOXML value |
|---|---|
| 1.0 in | 1440 DXA |
| 6.5 in content/table width | 9360 DXA |
| 0.083 in table indent / cell start margin | 120 DXA |
| 0.5 in list text indent | 720 DXA |
| 0.38 in list text indent | about 540 DXA |
| 0.25 in marker alignment | 360 DXA |
| 0.18 in marker alignment | about 260 DXA |
| 0.19 in hanging indent | about 270 DXA |
| 10 pt before | `w:before="200"` |
| 8 pt after | `w:after="160"` |
| 7 pt after | `w:after="140"` |
| 6 pt after | `w:after="120"` |
| 5 pt after | `w:after="100"` |
| 4 pt before | `w:before="80"` |
| 4 pt after | `w:after="80"` |
| 3 pt after | `w:after="60"` |
| 1.333 line spacing | `w:line="320" w:lineRule="auto"` |
| 1.25 line spacing | `w:line="300" w:lineRule="auto"` |
| 1.208 line spacing | `w:line="290" w:lineRule="auto"` |
| 1.167 line spacing | `w:line="280" w:lineRule="auto"` |

## Preset token schema

Use this shape mentally or in builder code. Fill every value before writing content.

```yaml
document_style_preset:
  preset_name: "<resolved preset or alias>"
  page:
    size: Letter
    orientation: portrait
    margins: {top: 1.0in, right: 1.0in, bottom: 1.0in, left: 1.0in}
    header: 0.492in
    footer: 0.492in
    content_width: {in: 6.5, dxa: 9360}
  typography:
    base_font: "<font>"
    chinese_font: KaiTi
    base_size: 11pt
    body: {alignment: left, before: 0pt, after: "<pt>", line_spacing: "<single|multiple>"}
  title:
    size: "<pt>"
    color: "<hex>"
    before: "<pt>"
    after: "<pt>"
  headings:
    h1: {size: 16pt, color: "#2E74B5", before: "<pt>", after: "<pt>"}
    h2: {size: 13pt, color: "#2E74B5", before: "<pt>", after: "<pt>"}
    h3: {size: 12pt, color: "#1F4D78", before: "<pt>", after: "<pt>"}
  lists:
    bullet_level_0: {marker: "•", marker_aligned_at: "<in>", text_indent_at: "<in>", hanging: "<in>", after: "<pt>", line_spacing: "<single|multiple>"}
    decimal_level_0: {marker: "%1.", marker_aligned_at: "<in>", text_indent_at: "<in>", hanging: "<in>", after: "<pt>", line_spacing: "<single|multiple>"}
  tables:
    width_dxa: 9360
    indent_dxa: 120
    border_style: single_grid
    header_fill: "<hex|none>"
    cell_margins_dxa: {top: 80, bottom: 80, start: 120, end: 120}
  table_citation_text:
    use: "source/citation text immediately above or below a table"
    paragraph: {before: 4pt, after: 4pt}
  colors:
    heading_blue: "#2E74B5"
    heading_dark_blue: "#1F4D78"
    ink_blue: "#0B2545"
    table_fill_blue_gray: "#E8EEF5"
    table_fill_light_gray: "#F2F4F7"
    callout_fill: "#F4F6F9"
    positive_dark_blue: "#1F3A5F"
    caution_gold: "#7A5A00"
    risk_red: "#9B1C1C"
```

## Base presets

### `google_docs_default`

Use for net-new Google Docs that should feel native, familiar, and understated after import. This is the default preset whenever the destination is Google Docs unless the user explicitly asks for a more polished, branded, or special-purpose visual treatment.

```yaml
preset_name: google_docs_default
target_surface: google_docs
typography:
  base_font: Arial
  body: {size: 11pt, alignment: left, before: 0pt, after: 8pt, line_spacing: 1.15}
title:
  size: 26pt
  color: "#000000"
  weight: normal
  before: 0pt
  after: 3pt
  implementation: plain paragraph with direct run formatting
  border: none
headings:
  h1: {size: 20pt, weight: normal, color: "#000000", before: 20pt, after: 6pt}
  h2: {size: 16pt, weight: normal, color: "#000000", before: 18pt, after: 6pt}
  h3: {size: 14pt, weight: normal, color: "#434343", before: 16pt, after: 4pt}
lists:
  bullet_level_0: {marker: "●", marker_aligned_at: 0.25in, text_indent_at: 0.5in, hanging: 0.25in, after: 4pt, line_spacing: 1.15}
  decimal_level_0: {marker: "%1.", marker_aligned_at: 0.25in, text_indent_at: 0.5in, hanging: 0.25in, after: 4pt, line_spacing: 1.15}
tables:
  width_dxa: 9360
  indent_dxa: 0
  cell_margins_dxa: {top: 80, bottom: 80, start: 120, end: 120}
  border_style: quiet_minimal
  header_fill: none
  default_use: "only for genuinely tabular data"
callouts:
  default_style: none
page_furniture:
  running_header: none
  running_footer: none
  first_page_header_template: none
table_citation_text:
  use: "source/citation text immediately above or below a table"
  paragraph: {before: 4pt, after: 4pt}
colors:
  title: "#000000"
  heading: "#000000"
  body: "#000000"
  muted: "#555555"
  border: "#DADCE0"
  fill: none
```

Google Docs-specific guidance:

The following Google Docs-specific rules apply when `chinese_document_baseline_override` is not active; when it is active, its page, body, and table tokens control those roles.

- Build titles as plain paragraphs with explicit formatting from the selected style-sheet title tokens. Never use the built-in Word `Title` paragraph style for Google Docs-targeted output, including `doc.add_paragraph(..., style="Title")` or `doc.add_paragraph(style="Title")`. For `google_docs_default`, apply Arial 26 pt black normal-weight run formatting, 0 pt before, 3 pt after, and no border/rule styling.
- Prefer prose sections, short bullets, and simple numbered lists over callouts, metadata grids, section bands, or dense tables.
- Keep the first page simple: title, optional short subtitle or one-line metadata, then body content. Do not add running headers, footer rules, cover treatments, mastheads, or decorative title furniture unless the user explicitly asks for them.
- Use black for title, headings, body text, and emphasis. A muted gray is acceptable only for light secondary metadata when it improves scanability.
- Use tables only for actual comparison, status, schedule, or data-entry needs. When a table is necessary, keep it quiet: no colored header fills, no zebra striping, no heavy borders, no table-as-layout tricks.
- Use native-looking hierarchy rather than “polish” imported from Word. The goal is a document that feels like somebody authored it directly in Google Docs with default settings and good judgment.
- The title block must not contain a blue underline, paragraph bottom border, horizontal rule, or Word-template residue; enforce this through style and OOXML checks. Visual inspection is optional and only when the user explicitly requests it.

### `standard_business_brief`

Use for formal memos, RFI responses, decision memos, board memos, and executive briefs.

```yaml
preset_name: standard_business_brief
typography:
  base_font: Calibri
  body: {size: 11pt, alignment: left, before: 0pt, after: 6pt, line_spacing: 1.10}
headings:
  h1: {size: 16pt, color: "#2E74B5", before: 16pt, after: 8pt}
  h2: {size: 13pt, color: "#2E74B5", before: 12pt, after: 6pt}
  h3: {size: 12pt, color: "#1F4D78", before: 8pt, after: 4pt}
lists:
  bullet_level_0: {marker_aligned_at: 0.25in, text_indent_at: 0.5in, hanging: 0.25in, after: 8pt, line_spacing: 1.167}
  decimal_level_0: {marker_aligned_at: 0.25in, text_indent_at: 0.5in, hanging: 0.25in, after: 8pt, line_spacing: 1.167}
tables:
  width_dxa: 9360
  indent_dxa: 120
  cell_margins_dxa: {top: 80, bottom: 80, start: 120, end: 120}
  border_style: single_grid
  header_fill: "#F2F4F7"
table_citation_text:
  use: "source/citation text immediately above or below a table"
  paragraph: {before: 4pt, after: 4pt}
```

### `compact_reference_guide`

Use for launch guides, negotiation briefs, checklists, and dense operator references.

```yaml
preset_name: compact_reference_guide
typography:
  base_font: Calibri
  body: {size: 11pt, alignment: left, before: 0pt, after: 6pt, line_spacing: 1.25}
headings:
  h1: {size: 16pt, color: "#2E74B5", before: 18pt, after: 10pt}
  h2: {size: 13pt, color: "#2E74B5", before: 14pt, after: 7pt}
  h3: {size: 12pt, color: "#1F4D78", before: 10pt, after: 5pt}
lists:
  bullet_level_0: {marker_aligned_at: 0.187in, text_indent_at: 0.375in, hanging: 0.188in, after: 4pt, line_spacing: 1.25}
  decimal_level_0: {marker_aligned_at: 0.187in, text_indent_at: 0.375in, hanging: 0.188in, after: 4pt, line_spacing: 1.25}
tables:
  width_dxa: 9360
  indent_dxa: 120
  cell_margins_dxa: {top: 80, bottom: 80, start: 120, end: 120}
  border_style: single_grid
  header_fill: "#E8EEF5"
  compact_label_detail_widths: [1.181in, 5.319in]
  standard_label_detail_widths: [1.875in, 4.625in]
table_citation_text:
  use: "source/citation text immediately above or below a table"
  paragraph: {before: 4pt, after: 4pt}
```

### `narrative_proposal`

Use for grant proposals, business proposals, and persuasive documents with longer prose.

```yaml
preset_name: narrative_proposal
typography:
  base_font: Calibri
  body: {size: 11pt, alignment: justified, before: 0pt, after: 8pt, line_spacing: 1.333}
headings:
  h1: {size: 16pt, color: "#2E74B5", before: 18pt, after: 10pt}
  h2: {size: 13pt, color: "#2E74B5", before: 12pt, after: 6pt}
  h3: {size: 12pt, color: "#1F4D78", before: 8pt, after: 4pt}
lists:
  bullet_level_0: {marker_aligned_at: 0.181in, text_indent_at: 0.375in, hanging: 0.194in, after: 4pt, line_spacing: 1.208}
  decimal_level_0: {marker_aligned_at: 0.181in, text_indent_at: 0.375in, hanging: 0.194in, after: 4pt, line_spacing: 1.208}
tables:
  width_dxa: 9360
  indent_dxa: 120
  cell_margins_dxa: {top: 80, bottom: 80, start: 120, end: 120}
  border_style: single_grid
  header_fill: "#F4F6F9"
table_citation_text:
  use: "source/citation text immediately above or below a table"
  paragraph: {before: 4pt, after: 4pt}
```

## Archetype aliases

Aliases inherit a base preset and override only the listed values.

| Alias | Base preset | Overrides |
|---|---|---|
| `rfi_response` | `standard_business_brief` | Body after 6pt; H1 before 16pt/after 8pt; H2 before 12pt/after 6pt; list marker 0.25in, text 0.5in; use 3-4 column full-width compliance matrices. |
| `decision_memo` | `standard_business_brief` | Base font Arial; body after 6pt; H1 before 12pt/after 6pt; H2 before 10pt/after 5pt; list marker 0.25in, text 0.5in. |
| `launch_messaging_guide` | `compact_reference_guide` | Body after 6pt, line 1.25; H1 before 18pt/after 10pt; H2 before 14pt/after 7pt; H3 before 10pt/after 5pt; table use can be heavy. |
| `contract_negotiation_brief` | `compact_reference_guide` | Body after 6pt; H1 before 14pt/after 8pt; H2 before 11pt/after 6pt; H3 before 8pt/after 4pt; prefer 1.181in/5.319in label-detail grids. |
| `neighborhood_business_proposal` | `narrative_proposal` | Body justified, after 8pt, line 1.333; H1 before 18pt/after 10pt; H2 before 12pt/after 6pt; H3 before 8pt/after 4pt; decimal lists may lead action sequences. |
| `grant_proposal` | `narrative_proposal` | Body left or justified by section, after 6pt, line 1.25 for compact prose; H1 before 16pt/after 8pt; H2 before 12pt/after 6pt; reserve tables for budget and evaluation. |

## Table patterns

Use full-width tables by default. Pick column widths by content and keep the total at 9360 DXA. Use `tblInd=120` DXA unless a named override intentionally changes table placement; this aligns the visible outer border with surrounding paragraph text instead of aligning only the first cell's text. When `chinese_document_baseline_override` is active, rescale every table pattern to a total width of 8306 DXA and use `tblInd=108` DXA.

| Pattern | Widths | Use |
|---|---|---|
| One-column callout | 6.5 in | Message blocks, grouped examples, callouts. |
| Compact label-detail | 1.181 in, 5.319 in | Term/value, clause/position, compact reference rows. |
| Standard label-detail | 1.875 in, 4.625 in | Brief metadata, description tables, playbooks. |
| Two-up comparison | 3.25 in, 3.25 in | Option A/B, do/don't, before/after. |
| Three-column matrix | 1.5 in, 2.5 in, 2.5 in | Decision criteria, stakeholder impact, roadmap. |
| Four-column matrix | content-specific, sum 6.5 in | RFI compliance, budget, status, risk tables. |

Always run the table geometry helper or an equivalent audit after table generation.

## Preset audit

Before delivery, verify with deterministic checks:

- Page size, margins, header/footer distance, and content width match the token map.
- Body and heading styles carry the selected font, size, color, spacing, and line spacing.
- Chinese text in every role carries `KaiTi` in the East Asian font slot unless an explicit user request or retained template overrides it.
- For documents containing Chinese, audit the resolved page, body, and table output against every `chinese_document_baseline_override` token. Fail the audit for a missing or conflicting token unless a user instruction, retained template, or upstream format contract explicitly overrides it.
- Lists use real numbering definitions with the selected marker alignment, text indent, hanging indent, spacing, and line spacing.
- Tables use 9360 DXA unless intentionally compact or `chinese_document_baseline_override` is active. Under the Chinese overlay, tables use 8306 DXA and `tblInd=108`; in every case, `tblInd` equals the start cell margin token and `tblW`, `tblGrid`, and each `tcW` agree.
- Table-adjacent citation text above or below tables carries the selected preset's `table_citation_text` spacing.
- Callout/header/table fills use only the preset colors or a named override.
- Headers and footers are consistent across pages.
- There are no fake headings, fake bullets, manual numbering, percentage-width tables, fixed row heights that clip, or unexplained direct formatting drift.

For `google_docs_default`, also verify:

The following Google Docs-specific rules apply when `chinese_document_baseline_override` is not active; when it is active, its page, body, and table tokens control those roles.

- Title, headings, body text, and list text all use Arial with black text unless a named override says otherwise.
- No blue heading colors, colored callout fills, zebra striping, dense grid borders, decorative header rules, running header/footer chrome, or other Word-template residue remain.
- The first page reads like a native Google Doc: simple title block, clear section hierarchy, restrained spacing, and no table-first packaging of normal prose.
- Tables appear only where the content is truly tabular and use quiet minimal styling with `tblInd=0` unless a named override intentionally changes placement.
