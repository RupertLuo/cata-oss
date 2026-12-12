# Word Pagination Regression Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix horizontal inline page-gap overflow, repeated table-header overlap, and header-only table tails without changing physical page height or disabling Word-compatible repeated headers.

**Architecture:** Keep the existing virtual pagination and DOM-decoration architecture. Correct inline-gap inputs at their source, give detached header clones the same narrow document-style scope as the real page, reconcile planned and rendered header height in one place, and add a table-start look-ahead before row placement.

**Tech Stack:** TypeScript, React, TipTap/ProseMirror, Vitest/JSDOM, Playwright/Chromium, Electron/Vite.

## Global Constraints

- Do not compress normal page-tail whitespace or change physical page height.
- Do not clip the horizontal overflow as a substitute for correct geometry.
- Do not disable repeated table headers.
- Preserve existing row splitting, `cantSplit`, multi-column, section, citation, and table behavior.
- Windows remains the required release verification platform; macOS build verification is conditional on SSH availability.
- Every production change follows a witnessed RED → GREEN test cycle.

## File Map

- `apps/docs/src/renderer/editor/pagination-gaps.ts`: inline-gap horizontal metrics and physical overlay/header-height reconciliation.
- `apps/docs/src/renderer/App.tsx`: supplies corrected inline-gap metrics and shared live document variables.
- `apps/docs/src/renderer/doc-style-css.ts`: generates theme, table, and named-style rules for both the page and detached overlay.
- `apps/docs/src/renderer/styles.css`: shares only content typography rules with the overlay; paper layout rules remain `.doc-page`-only.
- `apps/docs/src/renderer/pagination.ts`: table-start look-ahead and leading-header bookkeeping.
- `apps/docs/tests/pagination-gaps.test.ts`: pure geometry and JSDOM marker/overlay-height regressions.
- `apps/docs/tests/doc-style-css.test.ts`: generated selector contract.
- `apps/docs/tests/pagination.test.ts`: atomic and splittable first-body-unit pagination regressions.
- `e2e/fixtures/docs-pagination-overlay.html`: production-CSS fixture without a global paragraph reset.
- `e2e/docs-pagination-overlay.spec.ts`: Chromium geometry assertions for inline gaps and repeated headers.

---

### Task 1: Correct direct inline-gap horizontal geometry

**Files:**
- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts:20-45`
- Modify: `apps/docs/src/renderer/App.tsx:65-75,1943-1951`
- Modify: `apps/docs/tests/pagination-gaps.test.ts:1-24`
- Modify: `e2e/fixtures/docs-pagination-overlay.html`
- Modify: `e2e/docs-pagination-overlay.spec.ts`

**Interfaces:**
- Produces: `inlineGapMargins(base, elementRect, paperRect, factor): Pick<GapMetrics, 'marginLeft' | 'marginRight'>`.
- Consumes: existing `GapMetrics`, `makeGapEl`, paper/element DOM rectangles, and the editor zoom factor.

- [ ] **Step 1: Write failing pure geometry tests**

Add `inlineGapMargins` to the import from `pagination-gaps` and add:

```ts
describe('inline page-gap horizontal metrics', () => {
  const paper = { left: 100, right: 916 }

  it('does not count normal paper margins twice', () => {
    expect(
      inlineGapMargins(
        { marginLeft: 96, marginRight: 96 },
        { left: 196, right: 820 },
        paper,
        1,
      ),
    ).toEqual({ marginLeft: 96, marginRight: 96 })
  })

  it('adds only indentation beyond the paper content box', () => {
    expect(
      inlineGapMargins(
        { marginLeft: 96, marginRight: 96 },
        { left: 220, right: 808 },
        paper,
        1,
      ),
    ).toEqual({ marginLeft: 120, marginRight: 108 })
  })
})
```

- [ ] **Step 2: Add a failing Chromium direct-inline fixture**

Add `<p id="inline-anchor"><span>Inline boundary text</span></p>` directly under `#paper`. Export `mountInlineGapFixture()` from the fixture: compute `scale`, call `inlineGapMargins`, create `makeGapEl(corrected, 'inline')`, append it to `#inline-anchor`, and return the scroller width measured before insertion.

Add this test:

```ts
test('direct inline gap stays inside the physical paper', async ({ page }) => {
  await page.goto(`${baseUrl}e2e/fixtures/docs-pagination-overlay.html`)
  await page.waitForFunction(() => (window as any).overlayFixtureReady)
  const before = await page.evaluate(() => (window as any).mountInlineGapFixture())
  const geometry = await page.evaluate(() => {
    const paper = document.querySelector<HTMLElement>('#paper')!.getBoundingClientRect()
    const gap = document.querySelector<HTMLElement>('.page-gap-inline:not(.page-gap-cut):not(.page-gap-table)')!.getBoundingClientRect()
    return {
      paper: { left: paper.left, right: paper.right },
      gap: { left: gap.left, right: gap.right },
      scrollWidth: document.querySelector<HTMLElement>('#scroller')!.scrollWidth,
    }
  })
  expect(Math.abs(geometry.gap.left - geometry.paper.left)).toBeLessThanOrEqual(1)
  expect(Math.abs(geometry.gap.right - geometry.paper.right)).toBeLessThanOrEqual(1)
  expect(geometry.scrollWidth).toBe(before)
})
```

- [ ] **Step 3: Run both tests and witness RED**

Run:

```powershell
npm run test -w @genoffice/docs -- pagination-gaps.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
```

Expected: Vitest fails because `inlineGapMargins` is not exported; after adding only the fixture wiring, Chromium shows the existing gap extends 96px beyond each paper edge.

- [ ] **Step 4: Implement the minimal metric helper**

Add to `pagination-gaps.ts`:

```ts
export function inlineGapMargins(
  base: Pick<GapMetrics, 'marginLeft' | 'marginRight'>,
  elementRect: Pick<DOMRect, 'left' | 'right'>,
  paperRect: Pick<DOMRect, 'left' | 'right'>,
  factor: number,
): Pick<GapMetrics, 'marginLeft' | 'marginRight'> {
  const safeFactor = factor > 0 ? factor : 1
  const leftFromPaper = (elementRect.left - paperRect.left) / safeFactor
  const rightFromPaper = (paperRect.right - elementRect.right) / safeFactor
  return {
    marginLeft: base.marginLeft + Math.max(0, leftFromPaper - base.marginLeft),
    marginRight: base.marginRight + Math.max(0, rightFromPaper - base.marginRight),
  }
}
```

Import it in `App.tsx` and replace the two duplicated-margin expressions with:

```ts
...inlineGapMargins(metrics, elRect, pmRect, factor),
```

- [ ] **Step 5: Run GREEN verification**

Run the two commands from Step 3. Expected: both pass, and Chromium reports no `scrollWidth` increase.

- [ ] **Step 6: Commit Task 1**

```powershell
git add -- apps/docs/src/renderer/editor/pagination-gaps.ts apps/docs/src/renderer/App.tsx apps/docs/tests/pagination-gaps.test.ts e2e/fixtures/docs-pagination-overlay.html e2e/docs-pagination-overlay.spec.ts
git commit -m "fix(docs): keep inline page gaps within paper bounds"
```

---

### Task 2: Share document styles with repeated headers and reconcile rendered height

**Files:**
- Modify: `apps/docs/src/renderer/doc-style-css.ts`
- Modify: `apps/docs/src/renderer/styles.css:2635-2637,2943-2975`
- Modify: `apps/docs/src/renderer/App.tsx:2654-2660`
- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts:114-147,212-267`
- Modify: `apps/docs/tests/doc-style-css.test.ts`
- Modify: `apps/docs/tests/pagination-gaps.test.ts:328-382`
- Modify: `e2e/fixtures/docs-pagination-overlay.html`
- Modify: `e2e/docs-pagination-overlay.spec.ts:158-258`

**Interfaces:**
- Produces: shared selector `:is(.doc-page,.page-gap-paper-overlay)` for content styling only.
- Produces: marker and overlay heights equal to `gapHeight(metrics) + max(plannedHeaderHeight, renderedHeaderHeight)` when the difference exceeds 1px.
- Consumes: existing detached header table, marker, overlay, and zoom scale.

- [ ] **Step 1: Expose the real paragraph-scope failure in Chromium**

Remove the fixture's global `p { margin: 0 }`, put `<p>Evidence boundary</p>` inside `#header-cell`, and collect `bodyTop`, `headerBottom`, and `overlayBottom` in the existing repeated-header test.

Add assertions:

```ts
expect(geometry.headerBottom).toBeLessThanOrEqual(geometry.overlayBottom + 1)
expect(geometry.bodyTop).toBeGreaterThanOrEqual(geometry.headerBottom - 1)
expect(geometry.cloneHeaderHeight).toBeCloseTo(geometry.sourceHeaderHeight, 1)
```

- [ ] **Step 2: Add a failing JSDOM rendered-height reconciliation test**

In the existing repeated-header overlay test, keep the planned height at 48px, override the clone rectangle to 64px, and assert both reservations use 64px:

```ts
repeatedHeader.getBoundingClientRect = () => new DOMRect(220, 0, 360, 64)
// after renderPageGapOverlay(...)
expect(marker.style.height).toBe(`${baseHeight + 64}px`)
expect(overlay.style.height).toBe(`${baseHeight + 64}px`)
```

- [ ] **Step 3: Add failing generated-CSS selector tests**

Change the named-style expectation and add a theme assertion:

```ts
expect(css).toContain(':is(.doc-page,.page-gap-paper-overlay) [data-style="166"] {')

const themeCss = docThemeCss(
  { minor: 'Aptos', major: 'Cambria' } as ThemeFonts,
  { accent1: '123456' } as ThemeColors,
)
expect(themeCss).toContain(':is(.doc-page,.page-gap-paper-overlay)')
```

- [ ] **Step 4: Run tests and witness RED**

Run:

```powershell
npm run test -w @genoffice/docs -- doc-style-css.test.ts pagination-gaps.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
```

Expected: generated selectors are `.doc-page`-only; the clone is taller than the source; the 48px plan is still trusted over the 64px rendered height.

- [ ] **Step 5: Implement the shared narrow style scope**

In `doc-style-css.ts`, define:

```ts
const DOC_CONTENT_SCOPE = ':is(.doc-page,.page-gap-paper-overlay)'
```

Use it for document defaults, theme variables/headings, table-style selectors, and `[data-style]` selectors. In `styles.css`, pair only content typography selectors, for example:

```css
.doc-page p,
.page-gap-paper-overlay p {
  margin: 0 0 8pt;
}
```

Pair the base `h1`–`h6` rules the same way. Do not add `.page-gap-paper-overlay` to paper layout, print, resizing, counter, outline, or column selectors. Change the live line-factor style in `App.tsx` to target `:is(.doc-page,.page-gap-paper-overlay)`.

- [ ] **Step 6: Reconcile actual height after attachment**

Keep the planned height for initial construction. Append the overlay, then measure in logical coordinates and update both reservations together:

```ts
host.appendChild(overlay)
if (tableHeader) {
  const renderedHeight = Math.max(0, tableHeader.getBoundingClientRect().height / scale)
  const reservedHeight = Math.max(tableHeaderHeight, renderedHeight)
  if (Math.abs(reservedHeight - tableHeaderHeight) > 1) {
    marker.style.height = `${baseHeight + reservedHeight}px`
    overlay.style.height = `${baseHeight + reservedHeight}px`
  }
}
return overlay
```

Do not change `surface.style.height`: the repeated header begins after the fixed physical page-gap surface.

- [ ] **Step 7: Run GREEN verification**

Run the commands from Step 4. Expected: all targeted tests pass; clone/source height differs by at most 1px; `bodyTop >= headerBottom - 1px`; scroller width remains unchanged.

- [ ] **Step 8: Commit Task 2**

```powershell
git add -- apps/docs/src/renderer/doc-style-css.ts apps/docs/src/renderer/styles.css apps/docs/src/renderer/App.tsx apps/docs/src/renderer/editor/pagination-gaps.ts apps/docs/tests/doc-style-css.test.ts apps/docs/tests/pagination-gaps.test.ts e2e/fixtures/docs-pagination-overlay.html e2e/docs-pagination-overlay.spec.ts
git commit -m "fix(docs): preserve repeated table header geometry"
```

---

### Task 3: Prevent a leading table header from becoming a page-tail orphan

**Files:**
- Modify: `apps/docs/src/renderer/pagination.ts:631-711`
- Modify: `apps/docs/tests/pagination.test.ts:668-780`

**Interfaces:**
- Produces: `firstTableBodyUnitHeight(row, contentH): number` internal helper.
- Consumes: `TableRowBox.height`, `cantSplit`, `cutYs`, `isHeader`, and `vMergeContinue`.

- [ ] **Step 1: Write the failing atomic-row regression**

```ts
it('tblHeader: moves the table when only its header fits at the page tail', () => {
  const before = block(0, 160)
  const table = makeTableBlock(160, [
    { height: 30, isHeader: true },
    { height: 60, cantSplit: true },
    { height: 60, cantSplit: true },
  ])
  const slices = computeSectionedSlicesF2(
    [before, table],
    [{ contentHeight: 200, forceBreak: false }],
    310,
  )
  expect(slices.map(({ start, end }) => ({ start, end }))).toEqual([
    { start: 0, end: 160 },
    { start: 160, end: 310 },
  ])
  expect(slices[1].repeatHeader).toBeUndefined()
})
```

- [ ] **Step 2: Write the failing legal-first-segment regression**

```ts
it('tblHeader: uses the first legal body segment rather than the full splittable row', () => {
  const before = block(0, 130)
  const table = makeTableBlock(130, [
    { height: 30, isHeader: true },
    { height: 100, cutYs: [40] },
  ])
  const slices = computeSectionedSlicesF2(
    [before, table],
    [{ contentHeight: 200, forceBreak: false }],
    260,
  )
  expect(slices[0]).toMatchObject({ start: 0, end: 200 })
  expect(slices[1].start).toBe(200)
})
```

- [ ] **Step 3: Run and witness RED**

Run:

```powershell
npm run test -w @genoffice/docs -- pagination.test.ts
```

Expected: the atomic case leaves the header at 160–190 and starts the next slice at 190. The legal-segment case guards against a naive full-row look-ahead.

- [ ] **Step 4: Implement leading-header bookkeeping and look-ahead**

Preserve leading-header identity separately from repeat eligibility:

```ts
let leadingHeaderHeight = 0
let leadingHeaderRows = 0
for (const row of rows) {
  if (!row.isHeader) break
  leadingHeaderHeight += row.height
  leadingHeaderRows++
}
const repeatHeaderHeight = leadingHeaderHeight > contentH / 2 ? 0 : leadingHeaderHeight
```

Add:

```ts
function firstTableBodyUnitHeight(row: TableRowBox, contentH: number): number {
  if (!row.cantSplit) {
    const firstCut = row.cutYs?.find((cut) => cut > 0.5 && cut < row.height - 0.5)
    if (firstCut !== undefined) return firstCut
    if (row.height > contentH) return contentH
  }
  return row.height
}
```

Before the row loop:

```ts
const firstBodyRow = rows.slice(leadingHeaderRows).find((row) => !row.vMergeContinue)
if (leadingHeaderRows > 0 && firstBodyRow && !pageEmpty()) {
  const leadingGroupHeight =
    leadingHeaderHeight + firstTableBodyUnitHeight(firstBodyRow, contentH)
  if (!fits(leadingGroupHeight) && leadingGroupHeight <= contentH + 0.01) {
    newPage(block.top, curSection)
  }
}
```

Use `leadingHeaderRows` to decide when the original header has been placed and when body rows begin; use `repeatHeaderHeight` only as the reserved repeated-header height. This preserves the existing “header taller than half a page is not repeated” test.

- [ ] **Step 5: Run GREEN and adjacent pagination coverage**

Run:

```powershell
npm run test -w @genoffice/docs -- pagination.test.ts pagination-parity.test.ts
```

Expected: new regressions pass and all existing table, row-cut, column, section, and parity tests remain green.

- [ ] **Step 6: Commit Task 3**

```powershell
git add -- apps/docs/src/renderer/pagination.ts apps/docs/tests/pagination.test.ts
git commit -m "fix(docs): keep table headers with first body content"
```

---

### Task 4: Full verification and real-document geometry gate

**Files:**
- No production files expected.
- Update the implementation plan checkboxes only after fresh evidence is captured.

**Interfaces:**
- Consumes: immutable private DOCX inventory and the rendered editor DOM.
- Produces: content-free geometry counts/maxima and fresh build/test evidence.

- [ ] **Step 1: Run all automated tests**

```powershell
npm test
npm run typecheck
npm run build:all
npm run test:e2e
```

Expected: every command exits 0 with zero failed tests and zero TypeScript/build errors.

- [ ] **Step 2: Verify the immutable private document inventory**

```powershell
$env:OFFICE_COMPAT_DOCX='<private-corpus>/中美光芯片行业深度报告.docx'
npm run compat:word:private
```

Expected content-free inventory:

```json
{
  "sha256": "eba535ad9f3cd95287751ce44fb8e162b8b3305c67d7a80368fb83188b6e67d3",
  "citationFieldCount": 122,
  "fieldCount": 248,
  "tableCount": 28,
  "paragraphCount": 1184
}
```

- [ ] **Step 3: Launch the Windows unpacked app with isolated user data and import the private DOCX**

```powershell
npm run dist:win -w @genoffice/shell
& 'apps\shell\release\win-unpacked\GenOffice.exe' --user-data-dir="$env:LOCALAPPDATA\GenOffice\pagination-regression"
```

Import the document through the app's File/Open flow. Keep the test instance separate from any installed GenOffice profile.

- [ ] **Step 4: Capture content-free DOM geometry**

In the renderer DevTools console, run:

```js
(() => {
  const paper = document.querySelector('.doc-page')
  const paperRect = paper.getBoundingClientRect()
  const inline = [...paper.querySelectorAll('.page-gap-inline:not(.page-gap-cut):not(.page-gap-table)')]
  const overlays = [...document.querySelectorAll('.page-gap-paper-overlay')]
  const inlineOverflow = inline.map((gap) => {
    const rect = gap.getBoundingClientRect()
    return Math.max(Math.abs(rect.left - paperRect.left), Math.abs(rect.right - paperRect.right))
  })
  const headerOverflow = overlays.flatMap((overlay) => {
    const header = overlay.querySelector('.page-gap-table-header')
    if (!header) return []
    const id = overlay.dataset.pageGapOverlayId
    const marker = id ? paper.querySelector(`[data-page-gap-overlay-id="${CSS.escape(id)}"]`) : null
    const body = marker?.closest('tr')?.nextElementSibling
    if (!body) return []
    return [header.getBoundingClientRect().bottom - body.getBoundingClientRect().top]
  })
  const bandTops = [...document.querySelectorAll('.page-gap-band')]
    .map((band) => band.getBoundingClientRect().top)
    .sort((a, b) => a - b)
  const bands = bandTops.filter((top, index) => index === 0 || Math.abs(top - bandTops[index - 1]) > 1)
  const pitches = bands.slice(1).map((top, index) => top - bands[index])
  const scale = paperRect.width / paper.offsetWidth
  const pageHeight = Number.parseFloat(getComputedStyle(paper).getPropertyValue('--page-h')) || 1056
  const expectedPitch = (pageHeight + 28) * scale
  return {
    inlineCount: inline.length,
    repeatedHeaderCount: headerOverflow.length,
    maxInlineOverflow: Math.max(0, ...inlineOverflow),
    maxHeaderOverlap: Math.max(0, ...headerOverflow),
    maxPitchDrift: Math.max(0, ...pitches.map((pitch) => Math.abs(pitch - expectedPitch))),
  }
})()
```

Passing thresholds: `maxInlineOverflow <= 1`, `maxHeaderOverlap <= 1`, and `maxPitchDrift <= 1`. Record `inlineCount` and `repeatedHeaderCount` diagnostically; do not require exactly 38 and 12 after corrected pagination.

- [ ] **Step 5: Manually inspect the three reported regions**

Confirm: no white band crosses the paper edge; no blue repeated header covers its first body line; no page ends with a header when that header and the first legal body unit fit together on the next page; the cover page retains its full physical height.

- [ ] **Step 6: Review the final diff and repository state**

```powershell
git diff 7629e00..HEAD --check
git status --short --branch
git log --oneline 7629e00..HEAD
```

Expected: diff check is clean, no uncommitted source changes remain, and the history contains the design commits plus the three focused implementation commits.
