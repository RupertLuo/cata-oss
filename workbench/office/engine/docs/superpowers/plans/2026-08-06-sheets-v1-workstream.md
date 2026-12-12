# Sheets v1 Workstream Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make ordinary XLSX workbooks reliably open, edit, save, and reopen while preserving untouched archive entries and reporting exact sidecar/save failures.

**Architecture:** Keep Univer's viewport model and the Rust streaming sidecar. Preserve sidecar protocol codes in a typed error, route workbook mutation through the shared validated replacement primitive, establish a fresh sidecar session only after replacement, and publish dirty/diagnostic state to Shell.

**Tech Stack:** TypeScript, Zod, Univer 0.25, Rust, quick-xml, zip, Vitest, Playwright.

## Global Constraints

- Foundation plan is complete.
- Renderer never receives arbitrary filesystem access; it keeps an opaque sidecar session ID.
- Every renderer → main request remains Zod-validated and size-limited.
- Source SHA-256 mismatch fails closed unless the user explicitly chooses overwrite.
- Untouched archive entries remain byte/CRC-preserved through the existing surgical-save pipeline.
- Sidecar stderr is capped at 8KB and never includes cell contents in Shell diagnostics.

---

### Task 1: Preserve sidecar failure identity

**Files:**

- Modify: `apps/sheets/src/main/xlsx-sidecar-client.ts`
- Test: `apps/sheets/tests/xlsx-sidecar.test.ts`

**Interfaces:**

- Consumes: sidecar JSON response `{version,requestId,ok,error:{code,message}}`.
- Produces: `XlsxSidecarError` with stable `kind`, request ID, sidecar code, exit code, signal, and bounded stderr.

- [ ] **Step 1: Add failing protocol-error tests**

Assert exact outcomes for invalid JSON, version mismatch, request timeout, the existing sidecar business failure `{code:'workbook_error'}`, spawn error, and exit with code/signal/stderr. Assert the business error retains both response request ID and `workbook_error`; do not invent a finer code from the localized message.

- [ ] **Step 2: Define the typed error**

```ts
export type XlsxSidecarErrorKind =
  | 'not-found'
  | 'spawn-failed'
  | 'version-mismatch'
  | 'timeout'
  | 'invalid-response'
  | 'request-failed'
  | 'exited'

export class XlsxSidecarError extends Error {
  constructor(
    message: string,
    readonly kind: XlsxSidecarErrorKind,
    readonly details: {
      requestId?: string
      sidecarCode?: string
      exitCode?: number
      signal?: string
      stderr?: string
    } = {},
  ) {
    super(message)
    this.name = 'XlsxSidecarError'
  }
}
```

- [ ] **Step 3: Replace generic `Error` construction**

Timeouts use kind `timeout` and the generated request ID. Invalid JSON/schema uses `invalid-response`. A non-ok response uses `request-failed` with `response.error.code` and `response.requestId`. Exit uses `exited` with numeric code when present, signal, and the already bounded stderr. An `ENOENT` child-process error uses `not-found`; other spawn errors use `spawn-failed`.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/sheets/tests/xlsx-sidecar.test.ts
npm run typecheck -w @genoffice/sheets
git add apps/sheets/src/main/xlsx-sidecar-client.ts apps/sheets/tests/xlsx-sidecar.test.ts
git commit -m "fix(sheets): preserve sidecar error identity"
```

---

### Task 2: Map sidecar and IPC failures to Office diagnostics

**Files:**

- Create: `apps/sheets/src/main/sheets-diagnostics.ts`
- Create: `apps/sheets/src/main/xlsx-package-validation.ts`
- Test: `apps/sheets/tests/sheets-diagnostics.test.ts`
- Test: `apps/sheets/tests/xlsx-package-validation.test.ts`
- Modify: `apps/sheets/src/shared/desktop-api.ts`
- Modify: `apps/sheets/package.json`

**Interfaces:**

- Consumes: `XlsxSidecarError`, Zod errors, JSZip, and `OfficeDiagnostic`.
- Produces: `sheetsDiagnostic(error, operation, stage, context)`, `validateXlsxPackage(bytes)`, and structured workbook-save response schema.

Add `"@genoffice/office-runtime": "*"` to `apps/sheets/package.json` dependencies before importing shared contracts.

- [ ] **Step 1: Add mapping tests**

Assert each sidecar kind maps exactly:

```ts
{
  'not-found': 'SIDECAR_NOT_FOUND',
  'spawn-failed': 'SIDECAR_SPAWN_FAILED',
  'version-mismatch': 'SIDECAR_VERSION_MISMATCH',
  timeout: 'SIDECAR_TIMEOUT',
  'invalid-response': 'SIDECAR_INVALID_RESPONSE',
  'request-failed': 'SIDECAR_REQUEST_FAILED',
  exited: 'SIDECAR_EXITED',
}
```

Assert Zod request failure maps to `IPC_VALIDATION_FAILED`, not `PACKAGE_INVALID`.

Add byte-only package tests that assert CFB plus both UTF-16LE `EncryptionInfo`/`EncryptedPackage` markers maps to `PACKAGE_ENCRYPTED`; other CFB/random/unreadable ZIP maps to `PACKAGE_INVALID`; and a readable ZIP missing `[Content_Types].xml`, `_rels/.rels`, or `xl/workbook.xml` maps to `PACKAGE_PART_MISSING` with the exact `packagePart`.

- [ ] **Step 2: Implement diagnostic conversion**

Set `module:'sheets'`, preserve sidecar request/code/exit/signal fields, and limit `technicalDetail` to the typed message plus bounded stderr. Do not attach workbook paths or cell values.

Export `validateXlsxPackage(bytes:Uint8Array):Promise<OfficeResult<void>>`. Use the same deterministic container rules as Docs: check CFB signature and both encryption stream markers first, otherwise require/load ZIP and check `[Content_Types].xml`, `_rels/.rels`, and `xl/workbook.xml` in that order. Call it before every sidecar open. Only a failure returned by this helper may use `PACKAGE_ENCRYPTED`, `PACKAGE_INVALID`, or `PACKAGE_PART_MISSING`; opaque sidecar `workbook_error` remains `SIDECAR_REQUEST_FAILED` with `sidecarCode:'workbook_error'`.

- [ ] **Step 3: Define the structured save union**

Replace `WorkbookSaveResult` with:

```ts
export type WorkbookSaveResult =
  | { status: 'canceled' }
  | { status: 'failed'; error: OfficeDiagnostic }
  | {
      status: 'success'
      file: WorkbookFile
      touchedEntries: string[]
      warnings: OfficeDiagnostic[]
    }
```

Keep request parsing in Zod. Validate successful file/touched-entry payloads with the current schemas; validate failed diagnostics with a strict local schema whose code enum matches `OfficeDiagnosticCode`.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/sheets/tests/sheets-diagnostics.test.ts apps/sheets/tests/xlsx-package-validation.test.ts
npm run typecheck -w @genoffice/sheets
git add apps/sheets package-lock.json
git commit -m "feat(sheets): return structured Office diagnostics"
```

---

### Task 3: Save to a validated temporary XLSX and refresh the session

**Files:**

- Modify: `apps/sheets/src/main/sheets-main.ts`
- Modify: `apps/sheets/src/preload/index.ts`
- Modify: `apps/sheets/src/renderer/App.tsx`
- Test: `apps/sheets/tests/xlsx-streaming-save.test.ts`
- Test: `apps/sheets/tests/xlsx-preservation.test.ts`
- Test: `apps/sheets/tests/save-recovery-mode.test.ts`

**Interfaces:**

- Consumes: `validatedReplace`, `WorkbookSaveResult`, `writeWorkbookTo`, `validateXlsxPackage`, `openWorkbookSession`.
- Produces: save success only after temp generation, sidecar verification, replacement, and new session creation.

- [ ] **Step 1: Add failure-order tests**

Inject generator failure, archive validation failure, source hash conflict, replacement failure, and post-replacement session-open failure. Assert the original stays unchanged before replacement; reload failure has `SAVE_RELOAD_FAILED` and `targetChanged:true`; the renderer journal remains dirty on every failure/cancel.

- [ ] **Step 2: Generate and verify a temp workbook**

Call `validatedReplace` with `expectedSourceSha256:session.sha256`. In `generate(tempPath)`, call `writeWorkbookTo(client,session,request,tempPath)` and return its mutation. In `validate(tempPath)`, read the bytes and require `validateXlsxPackage` success, then call `client.open(tempPath)`, parse with `sidecarOpenResultSchema`, and always close that temporary session. Any pre-replacement verification failure maps to `SAVE_VERIFY_FAILED` while preserving the package diagnostic as `causeCode` in technical metadata.

- [ ] **Step 3: Replace and establish the final session**

After `validatedReplace` succeeds, remove/close the old session and call `openWorkbookSession(client,targetPath,entry.sessions)`. Only then return `status:'success'`, clear recovery, notify Shell, and let the renderer clear the edit journal. If opening the final session fails, return `SAVE_RELOAD_FAILED` with `targetChanged:true` and keep the renderer journal/recovery copy.

- [ ] **Step 4: Separate cancellation from failure**

Save As dialog cancellation returns `{status:'canceled'}`. Renderer save UI switches explicitly on `status`; only success replaces the active `WorkbookFile` and resets edits.

- [ ] **Step 5: Verify archive preservation**

```powershell
npx vitest run apps/sheets/tests/xlsx-streaming-save.test.ts apps/sheets/tests/xlsx-preservation.test.ts apps/sheets/tests/save-recovery-mode.test.ts
npm run native:test -w @genoffice/sheets
npm run typecheck -w @genoffice/sheets
git diff --check
git add apps/sheets
git commit -m "fix(sheets): validate workbook before save success"
```

---

### Task 4: Publish Sheets state and recover from sidecar loss

**Files:**

- Modify: `apps/sheets/src/main/sheets-main.ts`
- Modify: `apps/sheets/src/preload/index.ts`
- Modify: `apps/sheets/src/renderer/App.tsx`
- Test: `apps/sheets/tests/close-guard.test.ts`
- Test: `apps/sheets/tests/sidecar-recovery.test.ts`

**Interfaces:**

- Consumes: existing `pendingEditsChanged` IPC and Shell adapter hook.
- Produces: `{dirty,readOnly,filePath}` state events and an explicit restart/reopen path after sidecar exit.

- [ ] **Step 1: Add state and recovery tests**

Assert pending count 0/positive updates Shell dirty false/true. Simulate sidecar exit with a live workbook: pending requests fail, the tab publishes `SIDECAR_EXITED`, edit journal remains, old session ID is never reused, and restart opens from disk then reapplies the journal/recovery state.

- [ ] **Step 2: Publish state from the existing handler**

After validating `pendingEditsChanged`, invoke the configured Shell session-state hook with `dirty:count>0`, current path, and read-only mode. On successful save publish dirty false only after the new session is active.

- [ ] **Step 3: Implement restart-module**

Add the main-to-renderer channel `sheets:session-restarted` with payload `{file:WorkbookFile,previousSessionId:string}` and expose `onSessionRestarted(listener):()=>void` from preload. Stop the failed client, create a new `XlsxSidecarClient`, reopen the workbook path into a new session ID, delete the old ID from the session map, and send the new `WorkbookFile` on that channel.

The renderer keeps its existing `editJournal` across this event, installs the new base `WorkbookFile`, reapplies the journal in original order, and reports the same pending-edit count. Tests assert the new ID differs, the old ID is rejected as `SESSION_STALE`, edits are applied exactly once, and dirty remains true. If reopen or replay fails, keep the tab in failed state and preserve recovery. Other tabs/modules remain untouched.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/sheets/tests/close-guard.test.ts apps/sheets/tests/sidecar-recovery.test.ts
npm run test -w @genoffice/sheets
npm run typecheck -w @genoffice/sheets
git add apps/sheets
git commit -m "feat(sheets): report and recover workbook sessions"
```

---

### Task 5: Establish the XLSX v1 compatibility gate

**Files:**

- Modify: `apps/sheets/scripts/generate-fixtures.ts`
- Modify: `apps/sheets/scripts/verify-compatibility.ts`
- Test: `apps/sheets/tests/xlsx-v1-baseline.test.ts`
- Modify: `e2e/sheets-edit-save.spec.ts`
- Modify: `apps/shell/electron-builder.cjs`

**Interfaces:**

- Consumes: generated `compatibility-basic.xlsx` and real Shell E2E launcher.
- Produces: reproducible baseline for values, formulas, formats, merge, chart, save/reopen, CRC preservation, and packaged sidecar presence.

- [ ] **Step 1: Extend the generated fixture**

Ensure the synthetic workbook contains a scalar, formula with cached value, font/fill/border/alignment, merged range, and one basic chart. Record expected cell/range/chart metadata in the fixture generator; do not add a private workbook.

- [ ] **Step 2: Add the baseline test**

Open through the sidecar, assert all listed features, edit A1 and a style, save/reopen, and compare archive manifests so only the expected worksheet/style/chart entries change.

- [ ] **Step 3: Extend E2E save/reopen**

Keep the current A1 edit. Add a tab dirty-dot assertion before save and its removal after success. Reopen and assert the saved value plus the untouched sibling value. Make clipboard assertions conditional as the current test does.

- [ ] **Step 4: Verify packaged binary paths**

Add an electron-builder config test that Windows resolves `target/x86_64-pc-windows-gnu/release/xlsx-sidecar.exe` and macOS resolves host-native `target/release/xlsx-sidecar`; missing sources must fail beforePack.

- [ ] **Step 5: Run the Sheets gate and commit**

```powershell
npm run gate -w @genoffice/sheets
npm run build -w @genoffice/sheets
git diff --check
git add apps/sheets e2e/sheets-edit-save.spec.ts apps/shell/electron-builder.cjs
git commit -m "test(sheets): gate XLSX v1 round trips"
```

---

## Sheets Gate

- [ ] Rust native tests and TypeScript tests pass.
- [ ] Ordinary XLSX fixture renders required values/formulas/styles/merge/chart.
- [ ] Save/reopen passes and untouched archive entries retain CRC.
- [ ] Sidecar code/request/exit information survives to Office diagnostics.
- [ ] Dirty remains set until final sidecar session refresh.
- [ ] Windows and macOS package configurations contain the matching sidecar binary.
