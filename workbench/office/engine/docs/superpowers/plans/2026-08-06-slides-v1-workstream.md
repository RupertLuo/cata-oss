# Slides v1 Workstream Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make ordinary PPTX presentations reliably open, edit, save, and reopen with untouched parts preserved, accurate save outcomes, independent dirty state, and renderer-failure recovery.

**Architecture:** Keep the existing pptx-engine/pptx-render main-process session. Save each deck to a same-directory temp file, validate it by reopening with `openPptx`, replace the target, then install the reopened model before clearing dirty; publish session state and diagnostics to Shell.

**Tech Stack:** TypeScript, JSZip, pptx-engine, pptx-render, React/Konva renderer, Vitest, Playwright.

## Global Constraints

- Foundation plan is complete.
- Do not flatten or regenerate untouched PPTX parts.
- A canceled Save As is not an error.
- Do not call `commitSaved` or clear renderer dirty until validated replacement and model refresh complete.
- A crashed Slides renderer affects only its own tab/session.

---

### Task 1: Return structured Slides save outcomes

**Files:**

- Create: `apps/slides/src/main/slides-diagnostics.ts`
- Create: `apps/slides/src/main/pptx-package-validation.ts`
- Modify: `apps/slides/src/main/cfb-sniff.ts`
- Test: `apps/slides/tests/slides-diagnostics.test.ts`
- Test: `apps/slides/tests/cfb-sniff.test.ts`
- Test: `apps/slides/tests/pptx-package-validation.test.ts`
- Modify: `apps/slides/src/shared/ipc.ts`
- Modify: `apps/slides/src/preload/index.ts`
- Modify: `apps/slides/src/renderer/file-actions.ts`
- Modify: `apps/slides/package.json`

**Interfaces:**

- Consumes: `OfficeResult<SlidesSaveOutcome>` and current `slides:save`/`slides:save-as` IPC.
- Produces: success/canceled/failed branches with stable diagnostics.

Add `"@genoffice/office-runtime": "*"` and `"@genoffice/electron-utils": "*"` to `apps/slides/package.json` dependencies before importing shared contracts/helpers.

- [ ] **Step 1: Add failing result tests**

Assert Save As cancel equals `{status:'canceled'}`; no session maps to `SESSION_STALE`; parser/generator exceptions map to `SAVE_SERIALIZE_FAILED`; no string-only `{ok:false,error}` result remains in the save API.

Extend the existing CFB tests so `cfbKind(bytes)` returns `encrypted` only when both UTF-16LE `EncryptionInfo` and `EncryptedPackage` stream-name markers exist. A legacy `.ppt` marker or only one encryption marker remains `legacy`. Add package tests for encrypted CFB → `PACKAGE_ENCRYPTED`, other CFB/random/unreadable ZIP → `PACKAGE_INVALID`, and readable ZIP missing `[Content_Types].xml`, `_rels/.rels`, or `ppt/presentation.xml` → `PACKAGE_PART_MISSING` with exact `packagePart`.

- [ ] **Step 2: Define the save result**

```ts
export interface SlidesSaveOutcome extends OfficeSaveOutcome {
  slides: RenderSlide[]
}

export type SlidesSaveResult = OfficeResult<SlidesSaveOutcome>
```

Update shared IPC and preload types. Renderer must switch on `status`; cancellation keeps the dialog quiet and dirty true, failure displays/publishes its diagnostic, success adopts returned slides/path and may clear dirty.

- [ ] **Step 3: Implement Slides diagnostic mapping**

Set module `slides`; map missing session to `SESSION_STALE`, serialization to `SAVE_SERIALIZE_FAILED`, temp validation to `SAVE_VERIFY_FAILED`, replacement through the common mapper, and post-replacement `openPptx` failure to `SAVE_RELOAD_FAILED` with `targetChanged:true`.

Export `validatePptxPackage(bytes:Uint8Array):Promise<OfficeResult<void>>`. Reuse `cfbKind` for container classification, otherwise require/load ZIP with JSZip and check `[Content_Types].xml`, `_rels/.rels`, and `ppt/presentation.xml` in that order. Invoke it before `openPptx` on file open; preserve its package diagnostic unchanged, while a later engine parse failure maps to `OOXML_PARSE_FAILED`.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/slides/tests/cfb-sniff.test.ts apps/slides/tests/pptx-package-validation.test.ts apps/slides/tests/slides-diagnostics.test.ts
npm run typecheck -w @genoffice/slides
git add apps/slides package-lock.json
git commit -m "feat(slides): return structured save outcomes"
```

---

### Task 2: Validate PPTX before save success

**Files:**

- Modify: `apps/slides/src/main/session-state.ts`
- Modify: `apps/slides/src/main/slides-main.ts`
- Test: `packages/pptx-engine/tests/save-streaming.test.ts`
- Test: `apps/slides/tests/slides-safe-save.test.ts`

**Interfaces:**

- Consumes: `validatedReplace`, `savePptxToFile`, `validatePptxPackage`, `openPptx`, and mutable `Session.opened`.
- Produces: a refreshed `OpenedPptx` and source hash after every successful save.

- [ ] **Step 1: Add safe-save failure tests**

Inject generate failure, invalid generated package, source hash conflict, replace failure, and reopen failure. Assert original target unchanged before replacement, dirty remains, recovery remains, and reopen failure reports `targetChanged:true`.

- [ ] **Step 2: Track disk identity**

Add `sourceSha256?: string` to `Session`. Compute it when a file opens and after each successful save. For a new blank/draft, leave it undefined until the first file is written.

- [ ] **Step 3: Generate and validate the temp package**

Call:

```ts
validatedReplace({
  targetPath,
  module: 'slides',
  operation: mode,
  expectedSourceSha256: session.sourceSha256,
  overwriteExternal,
  generate: async (tempPath) => savePptxToFile(session.opened, tempPath),
  validate: async (tempPath) => {
    const bytes = new Uint8Array(await readFile(tempPath))
    const packageResult = await validatePptxPackage(bytes)
    if (packageResult.status !== 'success') throw new PackageValidationError(packageResult.error)
    await openPptx(bytes)
  },
})
```

Map `PackageValidationError` at this pre-replacement stage to `SAVE_VERIFY_FAILED` and retain the original package code as `causeCode`; do not report a generated temp file as if it were an encrypted user source.

Do not mutate `session.path`, recents, recovery, or dirty state before this returns success.

- [ ] **Step 4: Reopen the target and commit state**

Read the replaced target and call `openPptx`; assign the result to `session.opened`, reset undo/redo/meta dirty consistently, update source hash/path/recents, remove recovery, and return fresh render slides. If reopen fails, leave in-memory edited model and dirty intact and return `SAVE_RELOAD_FAILED` with `targetChanged:true`.

- [ ] **Step 5: Verify untouched-part preservation**

Extend `save-streaming.test.ts` to compare archive entry hashes before/after one text edit and assert only the expected slide part changes.

- [ ] **Step 6: Verify and commit**

```powershell
npx vitest run apps/slides/tests/slides-safe-save.test.ts
npx vitest run packages/pptx-engine/tests/save-streaming.test.ts packages/pptx-engine/tests/reparse-deck.test.ts
npm run typecheck -w @genoffice/slides
git add apps/slides packages/pptx-engine/tests/save-streaming.test.ts
git commit -m "fix(slides): validate presentation before save success"
```

---

### Task 3: Publish dirty state and recover a failed renderer

**Files:**

- Modify: `apps/slides/src/preload/index.ts`
- Modify: `apps/slides/src/renderer/App.tsx`
- Modify: `apps/slides/src/main/slides-main.ts`
- Test: `apps/slides/tests/slides-session-state.test.ts`

**Interfaces:**

- Consumes: renderer `dirty`, session path, recovery files, and Shell state hook.
- Produces: `slides:session-state` and restart-module recovery for a single tab.

- [ ] **Step 1: Add state-transition tests**

Assert edit publishes dirty true, completed save publishes false, cancel/failure remains true, read-only deck publishes readOnly true, and destroyed renderer does not publish late clean state.

- [ ] **Step 2: Report renderer state**

Expose `reportSessionState({dirty,readOnly,filePath})` in preload. In a React effect, report whenever those primitive values change. Main validates types and invokes the configured Shell hook; no slide text or element data crosses this event.

- [ ] **Step 3: Implement restart-module recovery**

On `RENDERER_CRASHED`, retain the main-process session and recovery path. Foundation's `TabManager.restartEditorTab` replaces only that tab's WebContentsView; the new Slides renderer reopens the current disk path and then offers a recovery copy when newer. If no disk path exists, reopen the untitled recovery draft. Do not change other tabs or global active-module routing.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/slides/tests/slides-session-state.test.ts
npm run test -w @genoffice/slides
npm run typecheck -w @genoffice/slides
git add apps/slides
git commit -m "feat(slides): report and recover deck sessions"
```

---

### Task 4: Establish the PPTX v1 compatibility gate

**Files:**

- Test: `packages/pptx-engine/tests/v1-baseline.test.ts`
- Test: `packages/pptx-render/tests/v1-baseline.test.ts`
- Create: `e2e/slides-edit-save.spec.ts`
- Modify: `e2e/helpers.ts`
- Modify: `apps/slides/src/renderer/TextEditOverlay.tsx`

**Interfaces:**

- Consumes: public fixture `packages/pptx-engine/tests/fixtures/01_standard_business.pptx`.
- Produces: text/image/shape/order render baseline plus edit/save/reopen E2E.

- [ ] **Step 1: Add engine baseline tests**

Open the fixture and assert at least one text element, picture, basic shape, and multiple ordered slides. Save without edits and assert byte identity where the engine promises it. Edit one text run, save/reopen, and assert the edit plus unchanged media part hashes.

- [ ] **Step 2: Add render baseline tests**

Build render slides and assert text content, picture source, shape geometry, and slide order are present without throwing. Keep assertions structural rather than platform-pixel-specific.

- [ ] **Step 3: Add Shell E2E edit/save/reopen**

Add `data-testid="slides-text-editor"` to the inner contentEditable in `TextEditOverlay`. Copy the fixture to a temporary path, launch Shell with it, wait for `slides/out`, double-click the first text node to open that editor, fill it with `Suite v1 edited text`, press `ControlOrMeta+Enter`, assert the Shell tab dirty dot, invoke File → Save, assert dirty clears, close, reopen, and verify the changed text through the same overlay. Capture screenshots under `e2e/artifacts`, which remains ignored.

- [ ] **Step 4: Run and commit**

```powershell
npx vitest run packages/pptx-engine/tests/v1-baseline.test.ts
npx vitest run packages/pptx-render/tests/v1-baseline.test.ts
npm run test -w @genoffice/slides
npm run build:all
npx playwright test --config e2e/playwright.config.ts e2e/slides-edit-save.spec.ts
git diff --check
git add packages/pptx-engine/tests packages/pptx-render/tests apps/slides e2e
git commit -m "test(slides): gate PPTX v1 round trips"
```

---

## Slides Gate

- [ ] pptx-engine, pptx-render, and Slides tests pass.
- [ ] Text, image, basic shape, and slide order baseline passes.
- [ ] Edit/save/reopen E2E passes.
- [ ] Dirty clears only after validation, replacement, and target reopen.
- [ ] Renderer crash/restart affects only its own tab.
- [ ] Untouched package parts remain preserved.
