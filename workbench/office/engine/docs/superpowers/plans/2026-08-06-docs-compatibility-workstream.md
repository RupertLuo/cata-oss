# Docs Compatibility Workstream Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make DOCX a safe, editable v1 format with inline citations, fixed physical pages, correct table pagination, structured save results, and a private-report regression gate.

**Architecture:** Keep the existing docx-engine → ProseMirror → PageSlice pipeline. Extend only the inline-field allowlist and page-decoration calculations; keep a single logical document/table, then route saves through the shared validated replacement primitive.

**Tech Stack:** TypeScript, JSZip, Tiptap/ProseMirror, Vitest/jsdom, Playwright.

## Global Constraints

- Foundation plan is complete and `@genoffice/office-runtime` plus `validatedReplace` are available.
- Do not add a second paginator or HTML preview renderer.
- Preserve unknown OOXML through existing `originalXml` and passthrough paths.
- Commit only synthetic DOCX fixtures; keep the user report private.
- Do not bundle or redistribute Kaiti SC or another proprietary font.

---

### Task 1: Keep `CITATION` inline and round-trip safe

The private report contains 122 complex `CITATION` instructions and no `w:fldSimple` citations. The current parser's `SIMPLE_INLINE_FIELD_RE` omits `CITATION`, so `onlyXeFields` sends each affected paragraph through protected passthrough; if it reached `extractRuns`, the field-end branch would also emit no citation run. Both decision points must use the same allowlist.

**Files:**

- Modify: `packages/docx-engine/src/parse.ts`
- Test: `packages/docx-engine/tests/field-display.test.ts`

**Interfaces:**

- Consumes: existing `Run.instrField`, `extractRuns`, and `generateParagraphXml` behavior.
- Produces: editable paragraph blocks whose citation result run carries `instrField`.

- [ ] **Step 1: Add a synthetic failing parser test**

Build XML with `String.raw` so field switches retain backslashes:

```xml
<w:p>
  <w:pPr><w:pStyle w:val="166"/><w:spacing w:after="120" w:line="432" w:lineRule="auto"/><w:ind w:firstLine="480"/><w:jc w:val="both"/></w:pPr>
  <w:r><w:rPr><w:b/></w:rPr><w:t>第一，正文。</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r>
  <w:r><w:instrText xml:space="preserve"> CITATION src_s037 \m src_s039 \l 2052 </w:instrText></w:r>
  <w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:t>[37, 39]</w:t></w:r>
  <w:r><w:fldChar w:fldCharType="end"/></w:r>
</w:p>
```

Assert a normal paragraph with style `166`, justified alignment, 432-twip line, 120-twip after spacing, 480-twip first-line indent, the bold first run, and:

```ts
{ text: '[37, 39]', instrField: 'CITATION src_s037 \\m src_s039 \\l 2052' }
```

- [ ] **Step 2: Confirm the current protected-field failure**

```powershell
npx vitest run packages/docx-engine/tests/field-display.test.ts
```

Expected: the paragraph follows the protected/passthrough path.

- [ ] **Step 3: Extend only the safe inline allowlist**

Rename `SIMPLE_INLINE_FIELD_RE` to `INLINE_FIELD_RE` and use:

```ts
const INLINE_FIELD_RE =
  /^\s*(DATE|TIME|CREATEDATE|SAVEDATE|NUMPAGES|FILENAME|AUTHOR|PAGE|CITATION)\b/
```

Rename `onlyXeFields` to `onlyEditableInlineFields`; update that guard and `extractRuns` to use the same regex. Do not add `TOC`, `INDEX`, `BIBLIOGRAPHY`, or arbitrary fields.

- [ ] **Step 4: Add field regeneration and reparse assertions**

Assert `generateParagraphXml` contains the style/spacing/indent plus begin/instr/separate/result/end and the exact citation instruction. Reparse generated XML and assert cached text and `instrField` are unchanged.

- [ ] **Step 5: Verify and commit**

```powershell
npx vitest run packages/docx-engine/tests/field-display.test.ts
npm run test -w @genoffice/docx-engine
npm run typecheck -w @genoffice/docx-engine
git diff --check
git add packages/docx-engine
git commit -m "fix(docx): keep citation fields inline and editable"
```

---

### Task 2: Derive fixed-page usage from `PageSlice`

**Files:**

- Modify: `apps/docs/src/renderer/pagination.ts`
- Test: `apps/docs/tests/page-layout-metrics.test.ts`

**Interfaces:**

- Consumes: `PageSlice`, `PageRegion`, and `SectionGeom`.
- Produces: `pageLayoutMetrics` and `canvasPageBoundaries`.

- [ ] **Step 1: Add failing page-metric tests**

Cover single-column remainder, repeated table header height, two-column region max-bottom behavior, empty parity page, and clamping oversized/fractional measurements.

- [ ] **Step 2: Implement the DOM-free metric helper**

```ts
export interface PageLayoutMetrics {
  contentHeight: number
  usedBodyHeight: number
  remainingBodyHeight: number
}

export function pageLayoutMetrics(slice: PageSlice, geom: SectionGeom): PageLayoutMetrics {
  const contentHeight = Math.max(geom.contentHeight, 0)
  const rawUsed = slice.regions?.length
    ? Math.max(
        0,
        ...slice.regions.flatMap((region) =>
          region.columns.map(
            (column) =>
              region.top +
              Math.min(
                region.height,
                Math.max(0, column.end - column.start) +
                  (column.repeatHeader?.height ?? 0),
              ),
          ),
        ),
      )
    : Math.max(0, slice.end - slice.start) + (slice.repeatHeader?.height ?? 0)
  const usedBodyHeight = Math.min(contentHeight, Math.max(0, rawUsed))
  return {
    contentHeight,
    usedBodyHeight,
    remainingBodyHeight: Math.max(0, contentHeight - usedBodyHeight),
  }
}
```

- [ ] **Step 3: Group parity blank pages into physical boundaries**

Add the exact DOM-boundary model and grouping helper:

```ts
export interface CanvasPageBoundary {
  previousIndex: number
  nextIndex: number
  blankPageIndexes: number[]
  anchor: number
}

export function canvasPageBoundaries(slices: PageSlice[]): CanvasPageBoundary[] {
  const boundaries: CanvasPageBoundary[] = []
  for (let next = 1; next < slices.length; next += 1) {
    const previousIndex = next - 1
    const blankPageIndexes: number[] = []
    while (
      next < slices.length - 1 &&
      slices[next].start === slices[next].end &&
      slices[next + 1].start === slices[next].start
    ) {
      blankPageIndexes.push(next)
      next += 1
    }
    boundaries.push({
      previousIndex,
      nextIndex: next,
      blankPageIndexes,
      anchor: slices[next].start,
    })
  }
  return boundaries
}
```

Test `content → empty even page → content` produces one DOM anchor with one blank index; also test two ordinary pages produce one boundary and an empty slice at the end is not read past the array.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/docs/tests/page-layout-metrics.test.ts
npx vitest run apps/docs/tests/pagination.test.ts apps/docs/tests/pagination-parity.test.ts
npm run typecheck -w @genoffice/docs
git add apps/docs/src/renderer/pagination.ts apps/docs/tests/page-layout-metrics.test.ts
git commit -m "feat(docs): expose physical page metrics"
```

---

### Task 3: Paint full-height pages and parity blanks

The private report declares one A4 section (`w:pgSz` 11906 × 16838 twips). Current `GapMetrics` contains only margins and `makeGapEl` sets height to `marginBottom + 28 + marginTop`; it omits unused body height entirely. That is why a sparse page becomes physically shorter on canvas even though `.doc-canvas` has only a document-level `min-height`. The fix must add the measured remainder, not estimate height from visible content or add a per-document minimum.

**Files:**

- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts`
- Modify: `apps/docs/src/renderer/App.tsx`
- Modify: `apps/docs/src/renderer/styles.css`
- Test: `apps/docs/tests/pagination-gaps.test.ts`

**Interfaces:**

- Consumes: `pageLayoutMetrics`, `canvasPageBoundaries`, and the exact geoms used by `sliceWithLineSplit`.
- Produces: `GapMetrics.bodyRemainder`, `GapMetrics.blankPageHeights`, and physical page bands.

- [ ] **Step 1: Add failing jsdom gap tests**

For `bodyRemainder=240`, `marginBottom=96`, `marginTop=96`, assert total height is `240 + 96 + 28 + 96`, the first band begins at 336px, and the unused body remains white. For one 1056px blank page, assert two 28px bands and one complete blank sheet.

- [ ] **Step 2: Extend `GapMetrics`**

```ts
export interface GapMetrics {
  bodyRemainder: number
  blankPageHeights: number[]
  marginTop: number
  marginBottom: number
  marginLeft: number
  marginRight: number
}
```

Replace the single pseudo-element with absolute `.page-gap-band` children. Total height is previous white + first band + every blank page and following band + next top margin.

- [ ] **Step 3: Reuse pagination geometry, do not recompute it**

Inside `App.tsx` `remeasure`, return `geoms` beside `s`. Iterate `canvasPageBoundaries(slices)` and use `pageLayoutMetrics(slices[previousIndex], measured.geoms[section])`. Use `nextIndex` for next section margins/header and `previousIndex` for previous footer/footnotes.

- [ ] **Step 4: Keep headers, footers, and footnotes on their physical sheets**

Add the combined blank-sheet stack to the previous footer's bottom offset. Keep the following header positioned from the bottom. Blank parity sheets receive no cloned header/footer. Footnotes remain at the previous body bottom.

- [ ] **Step 5: Verify and commit**

```powershell
npx vitest run apps/docs/tests/pagination-gaps.test.ts apps/docs/tests/page-layout-metrics.test.ts
npm run test -w @genoffice/docs
npm run typecheck -w @genoffice/docs
git diff --check
git add apps/docs/src/renderer
git add apps/docs/tests/pagination-gaps.test.ts
git commit -m "fix(docs): preserve physical page height"
```

---

### Task 4: Isolate table fragments and repeat headers

The private report's affected table has eight rows; every row carries `w:cantSplit`, no row has `w:trHeight`, and the large white region begins before the `C13–C16` row. Moving that row to the next page is therefore correct. The defect is visual: the current single DOM table continues painting its outer borders/cell fill across the page remainder and gap. Do not remove `cantSplit`, synthesize an empty row, or shrink the remainder.

**Files:**

- Create: `apps/docs/src/renderer/editor/table-page-header.ts`
- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts`
- Modify: `apps/docs/src/renderer/App.tsx`
- Modify: `apps/docs/src/renderer/styles.css`
- Test: `apps/docs/tests/table-page-header.test.ts`
- Test: `apps/docs/tests/pagination-gaps.test.ts`

**Interfaces:**

- Consumes: `slice.repeatHeader`, `tableRowFlags`, and `GapMetrics`.
- Produces: read-only `tableHeader` decorations that never enter ProseMirror.

- [ ] **Step 1: Add failing clone and border-mask tests**

Assert the helper clones only consecutive leading header rows, removes all IDs, sets `contentEditable=false`, `aria-hidden=true`, and `tabIndex=-1`, and reproduces a `<colgroup>` from measured cell widths when absent. Assert a `cantSplit` row that does not fit moves intact to the next slice, creates no phantom row, and retains its text. Assert table fill overscans left/right by 2px, masks the original table borders across the full previous-page remainder, and its first white band ends at `--gap-prev-white`.

- [ ] **Step 2: Implement the helper**

```ts
export function cloneLeadingTableHeaders(
  table: HTMLTableElement,
  headerRowCount: number,
): HTMLTableElement | undefined
```

Return `undefined` for zero/insufficient rows. Clone colgroup/header rows, strip IDs recursively, set the accessibility/editability properties, and write measured `<col>` widths when needed.

- [ ] **Step 3: Carry the clone in `PageGapSpec`**

Add `tableHeader?: HTMLTableElement` and `tableHeaderKey?: string`. Place the clone at `previous white + band + next top`; add its measured height to the table gap. Include its key in the decoration key. The clone uses `pointer-events:none` and a z-index above the paper mask.

- [ ] **Step 4: Build the clone from the current table**

At an in-table boundary with `slice.repeatHeader`, count leading `isHeader` flags from `tableRowFlags(b.originalXml)`, clone the current source table, and pass it to `setPageGaps`. Never clone a continuation row or a first-page table header.

- [ ] **Step 5: Verify and commit**

```powershell
npx vitest run apps/docs/tests/table-page-header.test.ts apps/docs/tests/pagination-gaps.test.ts
npx vitest run apps/docs/tests/pagination.test.ts apps/docs/tests/pagination-parity.test.ts
npm run typecheck -w @genoffice/docs
git add apps/docs
git commit -m "fix(docs): isolate paginated table fragments"
```

---

### Task 5: Route Docs saves through validated replacement

**Files:**

- Modify: `apps/docs/src/main/atomic-write.ts`
- Create: `apps/docs/src/main/docx-package-validation.ts`
- Modify: `apps/docs/src/main/docs-main.ts`
- Modify: `apps/docs/src/preload/index.ts`
- Modify: `apps/docs/src/renderer/env.d.ts`
- Modify: `apps/docs/src/renderer/file-actions.ts`
- Test: `apps/docs/tests/atomic-write.test.ts`
- Test: `apps/docs/tests/docx-package-validation.test.ts`
- Test: `apps/docs/tests/external-change.test.ts`
- Test: `apps/docs/tests/save-until-persisted.test.ts`
- Modify: `apps/docs/package.json`

**Interfaces:**

- Consumes: `validatedReplace`, `parseDocx`, JSZip, and `OfficeResult<OfficeSaveOutcome>`.
- Produces: structured Docs save/cancel/failure results and no in-place fallback.

Add `"@genoffice/office-runtime": "*"` and `"@genoffice/electron-utils": "*"` to `apps/docs/package.json` devDependencies before importing their contracts/helpers.

- [ ] **Step 1: Change tests to require structured outcomes**

Assert Save As cancellation equals `{status:'canceled'}`; external change equals a failed `SAVE_EXTERNAL_MODIFIED` diagnostic with reload/save-as/overwrite actions; validation failure leaves original bytes and dirty state; successful save clears dirty only after the renderer receives `success`.

In `docx-package-validation.test.ts`, build byte-only fixtures and assert exact open diagnostics:

- CFB magic plus UTF-16LE `EncryptionInfo` and `EncryptedPackage` markers → `PACKAGE_ENCRYPTED`;
- CFB without both encryption markers, random bytes, or an unreadable ZIP → `PACKAGE_INVALID`;
- a readable ZIP missing `[Content_Types].xml`, `_rels/.rels`, or `word/document.xml` → `PACKAGE_PART_MISSING` with the exact `packagePart`;
- the smallest valid DOCX fixture → success.

- [ ] **Step 2: Remove the unsafe fallback**

Keep `atomicWriteFile` only for recovery copies. Main document saves must use `validatedReplace`; update its existing test so persistent rename failure does not call `writeFile(target)`.

- [ ] **Step 3: Classify source packages before parsing**

Export this single preflight entry point:

```ts
export async function validateDocxPackage(
  bytes: Uint8Array,
): Promise<OfficeResult<void>>
```

Check the eight-byte CFB signature first. Classify it as `PACKAGE_ENCRYPTED` only when both UTF-16LE stream-name markers `EncryptionInfo` and `EncryptedPackage` are present; otherwise return `PACKAGE_INVALID`. For non-CFB input require ZIP magic, let JSZip load the archive, then check `[Content_Types].xml`, `_rels/.rels`, and `word/document.xml` in that order so `packagePart` is deterministic. Do not inspect exception text to guess a code.

Call this helper before `parseDocx` in every file-open path. A preflight failure is returned unchanged; a later parser failure maps to `OOXML_PARSE_FAILED`.

- [ ] **Step 4: Validate generated DOCX before replacement**

For `docs:save`, pass the current tracked SHA-256 as `expectedSourceSha256`. The generator writes the received buffer to the provided temp path. The validator reads the temp file and calls `parseDocx(new Uint8Array(bytes))`; missing or invalid required parts become `SAVE_VERIFY_FAILED`.

For Save As/new draft use the same flow without an expected hash. Only after success call `rememberDiskState`, clear recovery, update recents, and notify rename.

- [ ] **Step 5: Handle explicit overwrite and cancellation**

Extend preload save input with `{auto?:boolean, overwriteExternal?:boolean}`. On `SAVE_EXTERNAL_MODIFIED`, the renderer shows Reload / Save As / Overwrite; only the Overwrite branch retries with `overwriteExternal:true`. A canceled dialog returns `status:'canceled'` and leaves dirty unchanged.

- [ ] **Step 6: Report dirty state to Shell**

Add `docs:session-state` IPC carrying `{dirty,readOnly,filePath}` whenever composite dirty changes or a save succeeds. Validate primitive fields in main, invoke the Shell state hook, and never send document text.

- [ ] **Step 7: Verify and commit**

```powershell
npx vitest run apps/docs/tests/atomic-write.test.ts apps/docs/tests/docx-package-validation.test.ts apps/docs/tests/external-change.test.ts apps/docs/tests/save-until-persisted.test.ts
npm run test -w @genoffice/docs
npm run typecheck -w @genoffice/docs
git diff --check
git add apps/docs package-lock.json
git commit -m "fix(docs): validate files before save success"
```

---

### Task 6: Add the private Word compatibility gate

**Files:**

- Create: `scripts/word-private-regression.mjs`
- Test: `scripts/tests/word-private-regression.test.mjs`
- Create: `docs/compatibility/word-private-corpus.md`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**

- Consumes: local path from `OFFICE_COMPAT_DOCX`.
- Produces: content-free inventory JSON and a documented Windows/macOS visual checklist.

- [ ] **Step 1: Add the synthetic inspector test**

Build a temporary DOCX containing one citation, one table, and two paragraphs. Assert SHA-256, `citationFieldCount:1`, `fieldCount:1`, `tableCount:1`, and `paragraphCount:2`. Assert missing env/path returns a clear nonzero CLI failure.

- [ ] **Step 2: Implement content-free inspection**

Use direct root dependency `jszip@^3.10.1`, Node crypto/fs, and count XML tags/instructions without emitting text. Add scripts:

```json
"compat:word:private": "node scripts/word-private-regression.mjs",
"test:compat:word": "node --test scripts/tests/word-private-regression.test.mjs"
```

- [ ] **Step 3: Document the exact private baseline**

Record 105 Word pages, 122 citations, 248 fields, 28 tables, page 1/3/9/10 checks, Windows `Kaiti SC → STKaiti` substitution, separate macOS metrics, and the rule that no private artifact enters Git.

- [ ] **Step 4: Run the local report gate**

```powershell
$env:OFFICE_COMPAT_DOCX = (Resolve-Path ".local-compat\中美光芯片行业深度报告.private.docx")
npm run test:compat:word
npm run compat:word:private
git status --short
```

Expected: inventory is 122/248/28 and the private file is untracked/ignored.

- [ ] **Step 5: Commit**

```powershell
git add package.json package-lock.json scripts docs/compatibility/word-private-corpus.md
git commit -m "test(docs): add private Word compatibility gate"
```

---

## Docs Gate

- [ ] `npm run test -w @genoffice/docx-engine` passes.
- [ ] `npm run test -w @genoffice/docs` passes.
- [ ] Both workspace type checks pass.
- [ ] Synthetic citation, page, and table fixtures pass.
- [ ] Save failures retain dirty and original bytes.
- [ ] The private report passes inventory and local visual checks without entering Git.
