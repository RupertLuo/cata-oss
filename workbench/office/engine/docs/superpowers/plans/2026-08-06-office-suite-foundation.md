# Office Suite Foundation and Shell Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import the pinned GenOffice tree and provide the shared result, diagnostic, validated-save, module-registry, session-state, and local-log foundation used by all three editors.

**Architecture:** Add a pure `@genoffice/office-runtime` workspace for cross-module contracts and error normalization. Keep Electron and filesystem code in `@genoffice/electron-utils`; refactor Shell `TabManager` to resolve Docs/Sheets/Slides through a small adapter registry while retaining current WebContentsView behavior.

**Tech Stack:** TypeScript, Node.js filesystem/crypto, Electron WebContentsView, Vitest.

## Global Constraints

- Upstream commit is exactly `c3911b02b687d82bcd034b058f28dfe49f91162d`.
- Exclude `ee/` before the import commit.
- Shared contracts have no React, Electron, or editor-engine dependency.
- Main-file saves never fall back to an unvalidated in-place `writeFile(target)`.
- JSONL diagnostics stay local, rotate at 5MB, retain five files, and contain no document content.
- Preserve the existing Home tab, PDF tab, menu routing, and WebContentsView lifecycle behavior.

---

### Task 1: Import the pinned Apache-2.0 upstream

**Files:**

- Import: all upstream files except `ee/`
- Modify: `.gitignore`
- Create: `UPSTREAM.md`
- Preserve: `docs/superpowers/**`

**Interfaces:**

- Consumes: design-only repository at commit `d8d42db` or later.
- Produces: complete GenOffice monorepo at the pinned source baseline.

- [ ] **Step 1: Verify the design-only baseline**

```powershell
git status --short
git log -4 --oneline
```

Expected: clean worktree; the approved suite design and plans are committed.

- [ ] **Step 2: Import the exact upstream tree**

```powershell
git remote add genoffice-upstream https://github.com/genspark-ai/genoffice.git
git fetch genoffice-upstream main --tags
git merge --allow-unrelated-histories --no-commit c3911b02b687d82bcd034b058f28dfe49f91162d
git rm -r ee
```

Expected: no source conflict. If only `docs/superpowers/**` conflicts, keep the downstream files; abort and inspect any source conflict.

- [ ] **Step 3: Exclude the private compatibility corpus**

Append exactly:

```gitignore
# Private Office compatibility corpus and locally rendered references
.local-compat/
*.private.docx
*.private.xlsx
*.private.pptx
*.word-reference.pdf
```

- [ ] **Step 4: Record provenance**

Create `UPSTREAM.md` with:

```markdown
# Upstream

This repository is a maintained downstream of
[genspark-ai/genoffice](https://github.com/genspark-ai/genoffice), licensed
under Apache-2.0.

- Imported commit: `c3911b02b687d82bcd034b058f28dfe49f91162d`
- Import date: 2026-08-06
- Excluded path: `ee/` (GenOffice Enterprise License)

Upstream updates are reviewed and merged deliberately. Compatibility patches
stay as small downstream commits until suitable for an upstream contribution.
```

- [ ] **Step 5: Establish the imported baseline**

```powershell
npm ci
npm test
npm run typecheck
npm run build:all
npm run licenses
git diff --check
```

Expected: every command succeeds; existing explicit skips may remain but no new skip is added.

- [ ] **Step 6: Commit**

```powershell
git add .
git commit -m "chore: import pinned GenOffice suite"
```

---

### Task 2: Add the pure Office runtime contract

**Files:**

- Create: `packages/office-runtime/package.json`
- Create: `packages/office-runtime/tsconfig.json`
- Create: `packages/office-runtime/vitest.config.ts`
- Create: `packages/office-runtime/src/types.ts`
- Create: `packages/office-runtime/src/results.ts`
- Create: `packages/office-runtime/src/routing.ts`
- Create: `packages/office-runtime/src/index.ts`
- Test: `packages/office-runtime/tests/results.test.ts`
- Test: `packages/office-runtime/tests/routing.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**

- Consumes: no application code.
- Produces: `OfficeResult<T>`, `OfficeDiagnostic`, `OfficeModule`, `OfficeSession`, `OfficeHostCallbacks`, `success`, `canceled`, `failed`, `extensionKind`, and `redactUserHome`.

- [ ] **Step 1: Create the test harness, then add failing result and route tests**

Create `package.json`, `tsconfig.json`, and `vitest.config.ts` first, but do not create `src/`. Use the package metadata shown in Step 3. Set the package TypeScript config explicitly so the pure package owns the declaration for `globalThis.crypto` rather than relying on hoisted Node types:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "lib": ["ES2022", "DOM"] },
  "include": ["src", "tests", "vitest.config.ts"]
}
```

Create tests that assert:

```ts
expect(success(3)).toEqual({ status: 'success', value: 3, warnings: [] })
expect(canceled()).toEqual({ status: 'canceled' })
expect(extensionKind('report.DOCX')).toBe('document')
expect(extensionKind('book.xlsx')).toBe('spreadsheet')
expect(extensionKind('deck.pptx')).toBe('presentation')
expect(extensionKind('old.doc')).toBeUndefined()
expect(redactUserHome('<user-home>\\file.docx', '<user-home>')).toBe(
  '%USER_HOME%\\file.docx',
)
expect(redactUserHome('<USER-HOME>/file.docx', '<user-home>')).toBe(
  '%USER_HOME%/file.docx',
)
expect(redactUserHome('<different-user-home>\\file.docx', '<user-home>')).toBe(
  '<different-user-home>\\file.docx',
)
```

- [ ] **Step 2: Run the tests and confirm the package is absent**

```powershell
npx vitest run packages/office-runtime/tests
```

Expected: FAIL because `src/index.ts` and the runtime implementation do not exist. The package-local Vitest config must already be discoverable, so this is a real missing-implementation RED rather than “no tests found.”

- [ ] **Step 3: Finalize the workspace metadata and root aggregate scripts**

Use the same TypeScript/Vitest shape as `packages/electron-utils`:

```json
{
  "name": "@genoffice/office-runtime",
  "version": "0.1.0",
  "license": "Apache-2.0",
  "private": true,
  "type": "module",
  "description": "Pure contracts and diagnostics shared by the Office shell and editor modules",
  "exports": { ".": "./src/index.ts" },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "devDependencies": {
    "typescript": "^5.9.3",
    "vitest": "^4.1.0"
  }
}
```

Keep the `tsconfig.json` with the explicit `ES2022` + `DOM` library override created in Step 1.

Add `npm run test -w @genoffice/office-runtime` and `npm run typecheck -w @genoffice/office-runtime` to the root `test` and `typecheck` aggregate scripts respectively. The repository uses hand-maintained workspace lists, so package discovery alone is insufficient.

- [ ] **Step 4: Implement the exact result and diagnostic types**

Put these complete contracts in `types.ts`:

```ts
export type OfficeKind = 'document' | 'spreadsheet' | 'presentation'

export type OfficeOperation =
  | 'create'
  | 'open'
  | 'parse'
  | 'render'
  | 'save'
  | 'save-as'
  | 'recover'
  | 'close'

export type OfficeErrorStage =
  | 'route'
  | 'read'
  | 'decode'
  | 'parse'
  | 'render'
  | 'serialize'
  | 'verify'
  | 'write-temp'
  | 'external-check'
  | 'replace-target'
  | 'reload'
  | 'sidecar'

export type OfficeRecoveryAction =
  | 'retry'
  | 'save-as'
  | 'reload'
  | 'overwrite'
  | 'open-readonly'
  | 'restart-module'
  | 'copy-diagnostics'

export type OfficeDiagnosticCode =
  | 'INTERNAL_ERROR'
  | 'IPC_VALIDATION_FAILED'
  | 'FILE_UNSUPPORTED'
  | 'FILE_NOT_FOUND'
  | 'FILE_ACCESS_DENIED'
  | 'FILE_LOCKED'
  | 'DISK_FULL'
  | 'PACKAGE_INVALID'
  | 'PACKAGE_PART_MISSING'
  | 'PACKAGE_ENCRYPTED'
  | 'OOXML_PARSE_FAILED'
  | 'OOXML_UNSUPPORTED_FEATURE'
  | 'SAVE_EXTERNAL_MODIFIED'
  | 'SAVE_SERIALIZE_FAILED'
  | 'SAVE_VERIFY_FAILED'
  | 'SAVE_TEMP_WRITE_FAILED'
  | 'SAVE_REPLACE_FAILED'
  | 'SAVE_RELOAD_FAILED'
  | 'RECOVERY_WRITE_FAILED'
  | 'SESSION_STALE'
  | 'RENDERER_CRASHED'
  | 'SIDECAR_NOT_FOUND'
  | 'SIDECAR_SPAWN_FAILED'
  | 'SIDECAR_VERSION_MISMATCH'
  | 'SIDECAR_TIMEOUT'
  | 'SIDECAR_INVALID_RESPONSE'
  | 'SIDECAR_REQUEST_FAILED'
  | 'SIDECAR_EXITED'

export interface OfficeDiagnostic {
  id: string
  code: OfficeDiagnosticCode
  severity: 'warning' | 'error'
  module: 'shell' | 'docs' | 'sheets' | 'slides'
  operation: OfficeOperation
  stage: OfficeErrorStage
  message: string
  technicalDetail?: string
  recoverable: boolean
  actions: OfficeRecoveryAction[]
  targetChanged?: boolean
  context: {
    sessionId?: string
    fileName?: string
    extension?: string
    packagePart?: string
    osCode?: string
    sidecarCode?: string
    sidecarRequestId?: string
    exitCode?: number
    signal?: string
  }
}

export type OfficeResult<T> =
  | { status: 'success'; value: T; warnings: OfficeDiagnostic[] }
  | { status: 'canceled' }
  | { status: 'failed'; error: OfficeDiagnostic }

export interface OfficeSaveOutcome {
  filePath: string
  targetChanged: boolean
}

export interface OfficeSession {
  id: string
  kind: OfficeKind
  filePath?: string
  dirty: boolean
  readOnly: boolean
  save(options?: { overwriteExternal?: boolean }): Promise<OfficeResult<OfficeSaveOutcome>>
  saveAs(path?: string): Promise<OfficeResult<OfficeSaveOutcome>>
  close(options: { discardChanges: boolean }): Promise<OfficeResult<void>>
}

export interface OfficeModule {
  canOpen(filePath: string): boolean
  create(): Promise<OfficeResult<OfficeSession>>
  open(filePath: string): Promise<OfficeResult<OfficeSession>>
}

export interface OfficeSessionState {
  dirty: boolean
  readOnly: boolean
  filePath?: string
}

export interface OfficeHostCallbacks {
  onSessionState(webContentsId: number, state: OfficeSessionState): void
  onDiagnostic(webContentsId: number, diagnostic: OfficeDiagnostic): void
}
```

Implement `results.ts`:

```ts
import type { OfficeDiagnostic, OfficeResult } from './types'

export const success = <T>(value: T, warnings: OfficeDiagnostic[] = []): OfficeResult<T> => ({
  status: 'success',
  value,
  warnings,
})

export const canceled = (): OfficeResult<never> => ({ status: 'canceled' })

export const failed = <T = never>(error: OfficeDiagnostic): OfficeResult<T> => ({
  status: 'failed',
  error,
})
```

- [ ] **Step 5: Implement deterministic routing and redaction**

```ts
import type { OfficeKind } from './types'

const KIND_BY_EXTENSION: Readonly<Record<string, OfficeKind>> = {
  '.docx': 'document',
  '.xlsx': 'spreadsheet',
  '.pptx': 'presentation',
}

export function extensionKind(filePath: string): OfficeKind | undefined {
  const leaf = filePath.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const dot = leaf.lastIndexOf('.')
  return KIND_BY_EXTENSION[dot >= 0 ? leaf.slice(dot).toLowerCase() : '']
}

export function redactUserHome(value: string, userHome: string): string {
  const normalized = userHome.replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return value
  const escaped = normalized
    .split('/')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\\\/]')
  return value.replace(new RegExp(`${escaped}(?=$|[\\\\/])`, 'gi'), '%USER_HOME%')
}
```

Export all public symbols from `index.ts`.

- [ ] **Step 6: Verify and commit**

```powershell
npm install
npm run test -w @genoffice/office-runtime
npm run typecheck -w @genoffice/office-runtime
git diff --check
git add packages/office-runtime package.json package-lock.json
git commit -m "feat(runtime): add Office suite contracts"
```

---

### Task 3: Add deterministic diagnostic normalization

**Files:**

- Create: `packages/office-runtime/src/diagnostics.ts`
- Test: `packages/office-runtime/tests/diagnostics.test.ts`
- Modify: `packages/office-runtime/src/index.ts`

**Interfaces:**

- Consumes: `OfficeDiagnostic`, `OfficeDiagnosticCode`, `OfficeErrorStage`, `OfficeOperation` from Task 2.
- Produces: `makeDiagnostic(input)` and `diagnosticFromUnknown(error, context)`.

- [ ] **Step 1: Write table-driven failing tests**

Cover these exact mappings:

```ts
[
  ['ENOENT', 'read', 'FILE_NOT_FOUND'],
  ['EACCES', 'read', 'FILE_ACCESS_DENIED'],
  ['EPERM', 'write-temp', 'FILE_ACCESS_DENIED'],
  ['EBUSY', 'replace-target', 'FILE_LOCKED'],
  ['EPERM', 'replace-target', 'SAVE_REPLACE_FAILED'],
  ['EACCES', 'replace-target', 'SAVE_REPLACE_FAILED'],
  ['ENOSPC', 'write-temp', 'DISK_FULL'],
  ['EDQUOT', 'write-temp', 'DISK_FULL'],
] as const
```

Also assert that `makeDiagnostic` creates a UUID, exposes only `fileName`, and never stores a `filePath` property even when a runtime object contains that excess key. Assert `diagnosticFromUnknown` defaults to `severity:'error'`, uses `actions:[]`, and sets `recoverable:false`; when actions are supplied it copies them and sets `recoverable:true`.

- [ ] **Step 2: Run and confirm failure**

```powershell
npx vitest run packages/office-runtime/tests/diagnostics.test.ts
```

Expected: FAIL because `diagnostics.ts` does not exist.

- [ ] **Step 3: Implement stage-aware mapping**

Implement these exact inputs and functions:

```ts
export interface MakeDiagnosticInput
  extends Omit<OfficeDiagnostic, 'id' | 'context'> {
  context?: OfficeDiagnostic['context']
}

export interface UnknownDiagnosticContext {
  module: OfficeDiagnostic['module']
  operation: OfficeOperation
  stage: OfficeErrorStage
  message: string
  fileName?: string
  sessionId?: string
  actions?: OfficeRecoveryAction[]
}

export function makeDiagnostic(input: MakeDiagnosticInput): OfficeDiagnostic

export function diagnosticFromUnknown(
  error: unknown,
  context: UnknownDiagnosticContext,
): OfficeDiagnostic
```

Use `globalThis.crypto.randomUUID()`. Read a string `code` property from record-like errors, never localized message text, and apply the table above. Preserve the original name/message/stack in `technicalDetail`; keep paths out of `context`.

For `diagnosticFromUnknown`, set `severity:'error'`, copy `context.actions ?? []`, and derive `recoverable` from whether that array is non-empty. `makeDiagnostic` must construct its returned `context` by explicitly copying only `sessionId`, `fileName`, `extension`, `packagePart`, `osCode`, `sidecarCode`, `sidecarRequestId`, `exitCode`, and `signal`; never spread an untrusted context object.

Use this exact fallback rule:

```ts
const code: OfficeDiagnosticCode =
  osCode === 'ENOENT'
    ? 'FILE_NOT_FOUND'
    : osCode === 'ENOSPC' || osCode === 'EDQUOT'
      ? 'DISK_FULL'
      : osCode === 'EBUSY'
        ? 'FILE_LOCKED'
        : (osCode === 'EPERM' || osCode === 'EACCES') && stage === 'replace-target'
          ? 'SAVE_REPLACE_FAILED'
          : osCode === 'EPERM' || osCode === 'EACCES'
            ? 'FILE_ACCESS_DENIED'
            : 'INTERNAL_ERROR'
```

- [ ] **Step 4: Verify and commit**

```powershell
npm run test -w @genoffice/office-runtime
npm run typecheck -w @genoffice/office-runtime
git diff --check
git add packages/office-runtime
git commit -m "feat(runtime): normalize Office diagnostics"
```

---

### Task 4: Add validated same-directory replacement

**Files:**

- Create: `packages/electron-utils/src/validated-replace.ts`
- Test: `packages/electron-utils/tests/validated-replace.test.ts`
- Modify: `packages/electron-utils/src/index.ts`
- Modify: `packages/electron-utils/package.json`
- Modify: `package-lock.json`

**Interfaces:**

- Consumes: `OfficeResult`, `OfficeSaveOutcome`, `diagnosticFromUnknown`, `failed`, `success`.
- Produces: `validatedReplace<T>(options): Promise<OfficeResult<ValidatedReplaceOutcome<T>>>`.

- [ ] **Step 1: Add failure-injection tests**

Use a temporary directory and injectable operations to prove:

- generator failure leaves the original byte-identical;
- validator failure deletes the temporary output and leaves the original byte-identical;
- source hash mismatch returns `SAVE_EXTERNAL_MODIFIED` unless `overwriteExternal` is true;
- replace `EPERM` after four retries returns `SAVE_REPLACE_FAILED` and never calls `writeFile(target)`;
- success replaces the target and returns `targetChanged: true` plus the generator value.

- [ ] **Step 2: Run and confirm failure**

```powershell
npx vitest run packages/electron-utils/tests/validated-replace.test.ts
```

- [ ] **Step 3: Implement the generic primitive**

Use this public shape:

```ts
export interface ValidatedReplaceOptions<T> {
  targetPath: string
  module: 'docs' | 'sheets' | 'slides'
  operation: 'save' | 'save-as' | 'recover'
  expectedSourceSha256?: string
  overwriteExternal?: boolean
  generate(tempPath: string): Promise<T>
  validate(tempPath: string): Promise<void>
}

export interface ValidatedReplaceOutcome<T> extends OfficeSaveOutcome {
  generated: T
}
```

Create the temporary file in `dirname(targetPath)` with a random dot-prefixed name. Call `generate`, then `validate`, then compare SHA-256 immediately before replacement. Retry rename four times with 50/100/200/400ms backoff for `EPERM`, `EACCES`, or `EBUSY`; after the last failure return a diagnostic. Always unlink a remaining temp file in `finally`. Never fall back to direct target writes.

Add `"@genoffice/office-runtime": "*"` to `packages/electron-utils/package.json` dependencies because `validated-replace.ts` imports runtime values. Add `"@types/node": "^24.10.1"` to devDependencies so filesystem and crypto types do not depend on another workspace's hoisted declarations.

- [ ] **Step 4: Verify and commit**

```powershell
npm install
npm run test -w @genoffice/electron-utils
npm run typecheck -w @genoffice/electron-utils
git diff --check
git add packages/electron-utils package-lock.json
git commit -m "feat(runtime): validate Office files before replacement"
```

---

### Task 5: Add the Shell module registry and cached tab state

**Files:**

- Create: `apps/shell/src/main/office-module-registry.ts`
- Test: `apps/shell/tests/office-module-registry.test.ts`
- Modify: `apps/shell/src/main/tab-manager.ts`
- Modify: `apps/shell/src/main/index.ts`
- Modify: `apps/shell/src/shared/tabs-api.ts`
- Modify: `apps/shell/tests/tab-manager.test.ts`
- Modify: `apps/shell/package.json`
- Modify: `apps/docs/src/main/docs-main.ts`
- Modify: `apps/docs/package.json`
- Modify: `apps/sheets/src/main/sheets-main.ts`
- Modify: `apps/sheets/package.json`
- Modify: `apps/slides/src/main/session-state.ts`
- Modify: `apps/slides/package.json`

**Interfaces:**

- Consumes: existing `create*View`, dirty-query, close-guard, activation, and teardown functions from the three modules.
- Produces: `OfficeTabAdapter`, `createOfficeModuleRegistry()`, and `TabSummary.dirty/readOnly/diagnostic`.

- [ ] **Step 1: Write registry tests before refactoring**

Assert `.docx`, `.xlsx`, and `.pptx` resolve to `docs`, `sheets`, and `slides`; `.doc` and `.pdf` do not resolve through this registry. Assert duplicate extensions throw at registry construction.

- [ ] **Step 2: Define the host adapter**

```ts
export type EditorTabKind = 'docs' | 'sheets' | 'slides'

export interface OfficeTabAdapter {
  kind: EditorTabKind
  extensions: readonly string[]
  createView(openPath?: string, options?: { newBlank?: boolean }): WebContentsView
  queryDirty(contents: WebContents): Promise<boolean>
  requestClose(contents: WebContents, parent: BrowserWindow): Promise<boolean>
  setActive(contents: WebContents | null): void
  teardown(contents: WebContents): void
}
```

Implement adapters by delegating to the existing module exports. For Sheets/Slides synchronous dirty functions, wrap the result in `Promise.resolve`. Preserve Docs' detach-without-destroy teardown workaround.

- [ ] **Step 3: Refactor TabManager to consume the registry**

Inject `ReadonlyMap<EditorTabKind, OfficeTabAdapter>` into the constructor. Replace the three open methods' repeated view setup with one private `openEditorTab(kind, path, options)`. Keep the public `openDocsTab`, `openSheetsTab`, and `openSlidesTab` wrappers so existing callers and tests do not break.

Add to `TabRecord` and `TabSummary`:

```ts
dirty: boolean
readOnly: boolean
diagnostic?: { id: string; code: OfficeDiagnosticCode; severity: 'warning' | 'error' }
```

Home and PDF default to `dirty:false`, `readOnly:false`; new editor tabs default to `dirty:false`, `readOnly:false`. Show the lock glyph only for Docs/Sheets/Slides whose module explicitly reports `readOnly:true`.

Add `"@genoffice/office-runtime": "*"` to `apps/shell/package.json` devDependencies. Add `updateSessionState(webContentsId,state)` and `setDiagnostic(webContentsId,diagnostic)` methods to `TabManager`; both update only the matching tab and broadcast a change.

Extend the existing runtime configuration objects instead of introducing a second initialization path:

```ts
// DocsRuntimeConfig, SheetsRuntimeConfig, and Slides RuntimePaths
hostCallbacks?: OfficeHostCallbacks
```

Add `@genoffice/office-runtime` to the three editor package dependencies. In standalone mode the option remains absent. In `apps/shell/src/main/index.ts`, create one callback object and pass it to `configureDocsRuntime`, `configureSheetsRuntime`, and `configureSlidesRuntime`:

```ts
const officeHostCallbacks: OfficeHostCallbacks = {
  onSessionState: (webContentsId, state) => {
    tabManager?.updateSessionState(webContentsId, state)
  },
  onDiagnostic: (webContentsId, diagnostic) => {
    tabManager?.setDiagnostic(webContentsId, diagnostic)
  },
}
```

Module code must call only `runtime.hostCallbacks?.onSessionState(...)` and `runtime.hostCallbacks?.onDiagnostic(...)`; no editor imports Shell code. Task 6 replaces the direct diagnostic callback body with `DiagnosticCenter.publishByWebContents` while retaining this contract.

- [ ] **Step 4: Preserve all existing lifecycle tests**

```powershell
npx vitest run apps/shell/tests/office-module-registry.test.ts apps/shell/tests/tab-manager.test.ts
npm run typecheck -w @genoffice/shell
```

Expected: registry tests and every existing tab-manager test pass.

- [ ] **Step 5: Commit**

```powershell
git add apps/shell package-lock.json
git commit -m "refactor(shell): register Office editor modules"
```

---

### Task 6: Add diagnostic persistence and renderer-failure isolation

**Files:**

- Create: `packages/electron-utils/src/diagnostic-log.ts`
- Test: `packages/electron-utils/tests/diagnostic-log.test.ts`
- Create: `apps/shell/src/main/diagnostic-center.ts`
- Test: `apps/shell/tests/diagnostic-center.test.ts`
- Modify: `apps/shell/src/main/tab-manager.ts`
- Modify: `apps/shell/src/main/index.ts`
- Modify: `apps/shell/src/shared/tabs-api.ts`
- Modify: `apps/shell/src/preload/index.ts`
- Modify: `apps/shell/src/renderer/src/TabBar.tsx`
- Modify: `apps/shell/src/renderer/src/tabbar.css`

**Interfaces:**

- Consumes: `OfficeDiagnostic`, `redactUserHome`, cached `TabRecord` state.
- Produces: rotating JSONL log, per-tab latest diagnostic, a tab-bar dirty/error indicator, and `tabs:show-diagnostic`.

- [ ] **Step 1: Add logger tests**

Use a temporary log directory. Write records until the active file exceeds 5MB and assert rotation to `.1`; precreate `.1` through `.5` and assert only five archives remain. Assert `%USER_HOME%` redaction and absence of test document text.

- [ ] **Step 2: Implement the local logger**

Export:

```ts
export interface DiagnosticLogOptions {
  directory: string
  userHome: string
  maxBytes?: number
  retainedFiles?: number
}

export class DiagnosticLog {
  constructor(options: DiagnosticLogOptions)
  append(diagnostic: OfficeDiagnostic): Promise<void>
}
```

Defaults are `5 * 1024 * 1024` and `5`. Serialize one redacted JSON object per line. Do not accept arbitrary document payload fields.

- [ ] **Step 3: Add the Shell diagnostic center**

Implement one authoritative routing API:

```ts
export class DiagnosticCenter {
  constructor(
    private readonly log: DiagnosticLog,
    private readonly tabs: TabManager,
  ) {}

  publishByWebContents(
    webContentsId: number,
    diagnostic: OfficeDiagnostic,
  ): Promise<void>
  publishByTab(tabId: string, diagnostic: OfficeDiagnostic): Promise<void>
  show(tabId: string, parent: BrowserWindow): Promise<void>
}
```

Both publish methods retain the full latest diagnostic per tab, append it to the log, call `TabManager.setDiagnostic`, and cause one `tabs:changed` broadcast. `publishByWebContents` resolves the tab through a new `TabManager.tabIdForWebContents(id)` method; an unknown/destroyed ID is logged but does not annotate another tab. `show` opens a native `dialog.showMessageBox` containing diagnostic ID, module, operation, stage, code, file name, and recovery action labels.

Construct the center after `TabManager`, then change the `officeHostCallbacks.onDiagnostic` body from Task 5 to `void diagnosticCenter.publishByWebContents(webContentsId, diagnostic)`.

- [ ] **Step 4: Isolate renderer crashes**

For every editor view, listen to `render-process-gone` and `unresponsive`. Publish `RENDERER_CRASHED`, mark only that tab diagnostic, keep other views visible/interactive, and offer `restart-module` plus `copy-diagnostics`. Do not close the tab automatically.

Implement `TabManager.restartEditorTab(tabId)` as the single renderer-crash path: retain tab ID/kind/title/open path/bounds/active state, create a replacement with the same registry adapter, bind lifecycle listeners once, swap the `WebContentsView` in the record, apply the previous bounds, show it only when the tab was active, and then call the adapter's existing teardown on the dead contents. Docs' detach-without-destroy rule still applies. Unit tests assert the old webContents ID no longer resolves, the new ID resolves to the same tab, and unrelated tabs/views are untouched.

- [ ] **Step 5: Render tab state**

Add a dirty dot when `tab.dirty`, a lock glyph when `tab.readOnly`, and a warning/error badge when `tab.diagnostic` exists. Clicking the badge invokes the new diagnostic IPC channel; it must not activate or close the tab accidentally.

- [ ] **Step 6: Verify and commit**

```powershell
npx vitest run packages/electron-utils/tests/diagnostic-log.test.ts
npx vitest run apps/shell/tests/diagnostic-center.test.ts apps/shell/tests/tab-manager.test.ts
npm run typecheck -w @genoffice/electron-utils
npm run typecheck -w @genoffice/shell
git diff --check
git add packages/electron-utils apps/shell
git commit -m "feat(shell): report and isolate Office module failures"
```

---

## Foundation Gate

- [ ] `npm run test -w @genoffice/office-runtime` passes.
- [ ] `npm run test -w @genoffice/electron-utils` passes.
- [ ] `npm run test -w @genoffice/shell` passes.
- [ ] Type checks for those three workspaces pass.
- [ ] Existing Home, PDF, menu, tab reorder, fullscreen, and close behavior remains green.
- [ ] The three engine workstreams may now consume the shared contracts and save primitive.
