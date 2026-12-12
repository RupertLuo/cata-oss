# Selective upstream adoption

Reference snapshot: [yangshun2005/HermesOffice-cn](https://github.com/yangshun2005/HermesOffice-cn/tree/b08acf4e0b9db75cff52237ea494258bc6e7c973), commit `b08acf4e0b9db75cff52237ea494258bc6e7c973` (reviewed 2026-09-15). Relevant source is under the upstream Apache-2.0 license. Existing component LICENSE/NOTICE files remain authoritative. This records later adaptations; it does not alter the immutable initial-import inventory.

## Integrated in the Word renderer

| Area | Adoption | Cata adaptation and verification |
| --- | --- | --- |
| Script fonts | Separate Latin and East Asian font slots; fallback ordering | Both slots survive edit/save/reopen, ribbon font choices update both; CJK fallbacks do not preempt KaiTi. `word-report-rendering.test.ts`. |
| Paragraph styles | Inherited alignment; default paragraph font/size/line metrics | Default style is resolved by declared ID. Theme body font does not override a declared face, and theme palettes do not paint every heading. `doc-style-css.test.ts`, `upstream-word-layout.test.ts`. |
| CJK autospace | Live, text-free spacing decorations, adapted from upstream boundary detection | Cata preserves `autoSpaceDE` and `autoSpaceDN` independently and keeps inherited settings out of direct formatting. Explicit quarter-em widgets with native autospace disabled avoid Chromium-version-dependent double spacing. Covers editable paragraphs, headings, lists and table-cell paragraphs. Typing/undo and byte-identical no-op save are covered. This is an approximation of Word spacing, not full justification parity. |
| Malformed table grids | Preferred-width boundary reconciliation from upstream `parse.ts` | Cata excludes offset rows and vertical/legacy merged cells from this repair. Consistent grids are retained. Both generated-table reparsing and actual editor cell edit/save/reopen are covered by `table-grid-reconcile.test.ts` and `upstream-word-layout.test.ts`. |
| Report TOC | Cata-specific display preview for supported single-paragraph TOC fields | Derived entries and measured page numbers are display-only. Existing multi-paragraph caches and custom instructions remain on their existing path. No-op save preserves the source. |
| Caption/table pagination | Cata-specific minimum table continuation after a keep-next caption | Reserve repeated headers plus the first body row, allowing the rest of the table to paginate. `pagination.test.ts`. |

## Deferred deliberately

- Wholesale renderer, shell, authentication and agent-runtime replacement: Cata owns file sessions, atomic saves, conflict detection, source navigation and desktop process boundaries.
- Upstream platform font-metric tables and `font-metrics` IPC package: do not import large empirical tables or an unconnected package without measuring the fonts actually used by Cata and Microsoft Word.
- Typed document grids, exact Word field/TOC layout, floating objects, and full header/footer/textbox autospace: separate fidelity work with representative documents. This report has no drawings and no typed line grid, so it cannot validate those paths.
- Offset-row table topology, cell spacing, and pattern shading: require dedicated editing/save compatibility tests before adoption.

## Acceptance evidence

Synthetic tests verify document semantics, live decorations, source anchors, pagination regressions and save fidelity. Product acceptance additionally uses the Cata development app with the supplied semiconductor report and the native Microsoft Word PDF. Evidence is stored locally under `target/test-results/word-hermes-20260915/`; no customer document is added to version control. See `upstream-wave2/` for this round and `fixed/` for the prior round. A passing local check does not imply Microsoft Word pixel parity, a release, or a pushed commit.
