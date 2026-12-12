# Word Pagination Follow-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop justified text before direct inline gaps from stretching and eliminate long-document repeated-header overlay drift.

**Architecture:** Keep the pagination model unchanged. Add a zero-box semantic line boundary around direct inline gaps, and centralize DOM coordinate conversion on the editor's actual CSS zoom instead of rounded element widths.

**Tech Stack:** TypeScript, DOM, TipTap/ProseMirror, Vitest/JSDOM, Playwright/Chromium.

## Global Constraints

- Do not change physical page height, break positions, table splitting, or saved OOXML.
- Only direct inline gaps receive the semantic line boundary; cut/table overlay markers keep their current DOM shape.
- Overlay rendering and normalization must use one scale function.
- Every production change follows a witnessed RED → GREEN test cycle.

## File Map

- `apps/docs/src/renderer/editor/pagination-gaps.ts`: direct-gap wrapper and CSS-zoom coordinate helper.
- `apps/docs/src/renderer/styles.css`: zero-box wrapper styling.
- `apps/docs/tests/pagination-gaps.test.ts`: DOM structure and scale fallbacks.
- `e2e/fixtures/docs-pagination-overlay.html`: justified split-line and far-marker fixtures.
- `e2e/docs-pagination-overlay.spec.ts`: browser layout regressions.

---

### Task 1: Give direct inline gaps a semantic line boundary

**Files:**
- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts`
- Modify: `apps/docs/src/renderer/styles.css`
- Modify: `apps/docs/tests/pagination-gaps.test.ts`
- Modify: `e2e/fixtures/docs-pagination-overlay.html`
- Modify: `e2e/docs-pagination-overlay.spec.ts`

**Interfaces:**
- Produces: a `.page-gap-inline-boundary` wrapper whose children are `br[aria-hidden="true"]` and the existing `.page-gap-inline` surface.
- Preserves: all callers and selectors that measure/query `.page-gap-inline`.

- [ ] **Step 1: Add a failing DOM-structure test**

~~~ts
const boundary = makeGapEl(metrics, 'inline')
expect(boundary.className).toBe('page-gap-inline-boundary')
expect(boundary.firstElementChild?.tagName).toBe('BR')
expect(boundary.firstElementChild?.getAttribute('aria-hidden')).toBe('true')
expect(boundary.lastElementChild?.classList.contains('page-gap-inline')).toBe(true)
~~~

- [ ] **Step 2: Add a failing Chromium justification regression**

Build a `text-align: justify` paragraph with a short text run, insert the direct gap after that run, and measure the last text-line `Range` before and after insertion. Assert:

~~~ts
expect(result.afterLineWidth).toBeLessThan(result.availableWidth * 0.75)
expect(result.gapTop).toBeCloseTo(result.baselineGapTop, 1)
expect(result.gapHeight).toBeCloseTo(result.baselineGapHeight, 1)
expect(result.paragraphHeight).toBeCloseTo(result.baselineParagraphHeight, 1)
~~~

- [ ] **Step 3: Run tests and witness RED**

~~~powershell
npm run test -w @genoffice/docs -- pagination-gaps.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
~~~

Expected: the current direct gap is the returned `div`, and Chromium stretches the pre-gap short line across the available width.

- [ ] **Step 4: Implement the zero-box wrapper**

Construct the existing gap surface first. For direct inline mode, return:

~~~ts
const boundary = document.createElement('span')
boundary.className = 'page-gap-inline-boundary'
boundary.contentEditable = 'false'
const lineBreak = document.createElement('br')
lineBreak.setAttribute('aria-hidden', 'true')
boundary.append(lineBreak, gap)
return boundary
~~~

Add:

~~~css
.page-gap-inline-boundary {
  display: contents;
}
~~~

When attaching notes/header-footer decorations, resolve the real surface with `boundary.querySelector<HTMLElement>('.page-gap-inline')`; cut/table modes continue to return their existing element.

- [ ] **Step 5: Run GREEN tests and commit**

~~~powershell
npm run test -w @genoffice/docs -- pagination-gaps.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
git add -- apps/docs/src/renderer/editor/pagination-gaps.ts apps/docs/src/renderer/styles.css apps/docs/tests/pagination-gaps.test.ts e2e/fixtures/docs-pagination-overlay.html e2e/docs-pagination-overlay.spec.ts
git commit -m "fix(docs): end justified lines before inline page gaps"
~~~

Expected: both commands pass; gap and paragraph geometry are unchanged within 1px.

---

### Task 2: Use actual CSS zoom for overlay coordinates

**Files:**
- Modify: `apps/docs/src/renderer/editor/pagination-gaps.ts`
- Modify: `apps/docs/tests/pagination-gaps.test.ts`
- Modify: `e2e/fixtures/docs-pagination-overlay.html`
- Modify: `e2e/docs-pagination-overlay.spec.ts`

**Interfaces:**
- Produces: `paperRenderScale(paper: HTMLElement): number`.
- Consumes: nearest `.doc-zoom` computed `zoom`; returns `1` for missing, non-finite, zero, or negative values.

- [ ] **Step 1: Add failing scale unit tests**

~~~ts
expect(paperRenderScale(paperWithoutZoomAncestor)).toBe(1)
expect(paperRenderScale(paperInsideZoom080)).toBeCloseTo(0.8, 6)
expect(paperRenderScale(paperInsideInvalidZoom)).toBe(1)
~~~

- [ ] **Step 2: Add the far-document Chromium regression**

Use a paper with logical width `793.725px`, a marker around logical `top: 120000px`, and both `zoom: 1` and `zoom: 0.8`. Render then normalize the overlay and assert:

~~~ts
expect(Math.abs(result.initialOverlayTop - result.markerTop)).toBeLessThanOrEqual(1)
expect(Math.abs(result.normalizedOverlayTop - result.markerTop)).toBeLessThanOrEqual(1)
~~~

- [ ] **Step 3: Run tests and witness RED**

Run the two commands from Task 1 Step 3. Expected: the far marker drifts because `offsetWidth` rounds the fractional paper width.

- [ ] **Step 4: Implement and apply the shared scale helper**

~~~ts
export function paperRenderScale(paper: HTMLElement): number {
  const zoomRoot = paper.closest<HTMLElement>('.doc-zoom')
  const zoom = zoomRoot ? Number.parseFloat(getComputedStyle(zoomRoot).zoom) : 1
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}
~~~

Replace every `paperRect.width / paper.offsetWidth` coordinate conversion in overlay render and normalization with `paperRenderScale(paper)`.

- [ ] **Step 5: Run GREEN tests and commit**

~~~powershell
npm run test -w @genoffice/docs -- pagination-gaps.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
git add -- apps/docs/src/renderer/editor/pagination-gaps.ts apps/docs/tests/pagination-gaps.test.ts e2e/fixtures/docs-pagination-overlay.html e2e/docs-pagination-overlay.spec.ts
git commit -m "fix(docs): anchor overlays to actual editor zoom"
~~~

---

### Task 3: Focused pagination verification

**Files:** No production files expected.

- [ ] **Step 1: Run Docs pagination coverage**

~~~powershell
npm run test -w @genoffice/docs -- pagination-gaps.test.ts pagination.test.ts pagination-parity.test.ts doc-style-css.test.ts
npx playwright test e2e/docs-pagination-overlay.spec.ts --config e2e/playwright.config.ts
~~~

Expected: zero failures.

- [ ] **Step 2: Re-open the private DOCX and record content-free geometry**

Assert all direct gaps remain within paper bounds, all overlay tops match markers within 1px, header visual overflow is at most 1px, and the page-15 justified short line is no longer stretched. Do not assert an exact repeated-header count.

