# Office Suite Integration and Release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove Docs, Sheets, and Slides operate together in one Shell, survive isolated failures, and ship correct Windows x64 plus macOS arm64/x64 packages.

**Architecture:** Exercise the real built Electron Shell with three WebContentsViews and public synthetic fixtures. Stage architecture-matched Rust sidecars before electron-builder, inspect unpacked application resources, then run platform-specific smoke and private Word acceptance gates.

**Tech Stack:** Electron, Playwright, electron-builder, Rust targets, Node.js verification scripts, Vitest.

## Global Constraints

- Foundation, Docs, Sheets, and Slides workstream gates are complete.
- Do not add PDF or legacy Office formats to the v1 release gate.
- Fault-injection switches work only in unpackaged test runs.
- Packaged applications contain all three module outputs and an architecture-matched XLSX sidecar.
- Private files and screenshots remain in ignored local directories.

---

### Task 1: Return structured Shell routing outcomes

**Files:**

- Modify: `apps/shell/src/shared/home-api.ts`
- Modify: `apps/shell/src/preload/index.ts`
- Modify: `apps/shell/src/main/index.ts`
- Modify: `apps/shell/src/renderer/src/Home.tsx`
- Test: `apps/shell/tests/office-routing.test.ts`

**Interfaces:**

- Consumes: `OfficeModuleRegistry`, `OfficeResult`, and `TabManager` open methods.
- Produces: `openPath(path): Promise<OfficeResult<{tabId:string}>>` for DOCX/XLSX/PPTX.

- [ ] **Step 1: Add failing route-result tests**

Assert mixed-case modern extensions open the correct tab; `.doc`, missing paths, and unsupported extensions return structured `FILE_UNSUPPORTED`/`FILE_NOT_FOUND`; no editor view is created on failure. Keep PDF on its existing non-Office route.

- [ ] **Step 2: Change the Home API contract**

```ts
openPath(path: string): Promise<OfficeResult<{ tabId: string }>>
```

Main validates the argument, checks existence, resolves the registry, deduplicates an already-open path, opens/activates the tab, and returns success. It does not throw a localized string through IPC.

- [ ] **Step 3: Render routing failures accurately**

Home switches on `status`; cancellation is silent, failure publishes the diagnostic and shows module/stage/code/id through the diagnostic center, and success needs no toast. Never display or log document contents.

- [ ] **Step 4: Verify and commit**

```powershell
npx vitest run apps/shell/tests/office-routing.test.ts apps/shell/tests/tab-manager.test.ts
npm run typecheck -w @genoffice/shell
git add apps/shell
git commit -m "feat(shell): route Office files with structured outcomes"
```

---

### Task 2: Add real three-format and failure-isolation E2E tests

**Files:**

- Modify: `e2e/helpers.ts`
- Create: `e2e/office-suite-tabs.spec.ts`
- Create: `e2e/module-failure-isolation.spec.ts`
- Modify: `e2e/playwright.config.ts`

**Interfaces:**

- Consumes: built Shell, synthetic DOCX/XLSX/PPTX fixtures, tab state fields, and diagnostic badge.
- Produces: release-level evidence that modules coexist and failures stay local.

- [ ] **Step 1: Let the E2E launcher pass test-only environment values**

Add to `LaunchOptions`:

```ts
env?: Readonly<Record<string, string>>
```

Merge it after standard test env. Reject keys that do not begin `GENOFFICE_TEST_` except the explicitly allowed `XLSX_SIDECAR_PATH`.

- [ ] **Step 2: Open all three formats simultaneously**

Copy public synthetic fixtures into one temporary directory. Launch DOCX, use the Home/open API to open XLSX and PPTX, then assert one docs, sheets, and slides tab and one corresponding editor page. Switch tabs and assert only the active view is visible/bounded. Make one Sheets edit and assert only the Sheets tab gains a dirty dot.

- [ ] **Step 3: Prove close decisions are independent**

Stub the native message box per call. Cancel closing dirty Sheets and assert all three tabs remain. Then choose Don't Save for Sheets and assert only that tab closes; Docs and Slides remain responsive.

- [ ] **Step 4: Crash one renderer**

Call `forcefullyCrashRenderer()` on the Slides webContents. Assert its tab shows `RENDERER_CRASHED`, Docs and Sheets can still be activated and evaluated, and restart-module replaces only the Slides view.

- [ ] **Step 5: Launch with a missing sidecar**

Set `XLSX_SIDECAR_PATH` to a nonexistent temporary path in an unpackaged run, open XLSX, and assert `SIDECAR_NOT_FOUND` plus restart/copy-diagnostics actions. Docs and Slides still open.

- [ ] **Step 6: Run and commit**

```powershell
npm run build:all
npx playwright test --config e2e/playwright.config.ts e2e/office-suite-tabs.spec.ts e2e/module-failure-isolation.spec.ts
git add e2e
git commit -m "test(shell): verify three-module isolation"
```

---

### Task 3: Stage architecture-matched sidecars

**Files:**

- Create: `tools/stage-xlsx-sidecars.mjs`
- Test: `tools/tests/stage-xlsx-sidecars.test.mjs`
- Modify: `apps/shell/electron-builder.cjs`
- Modify: `package.json`
- Modify: `.gitignore`

**Interfaces:**

- Consumes: Rust outputs for Windows GNU x64, macOS x86_64, and macOS aarch64.
- Produces: `apps/sheets/native/prebuilt/{win/x64,mac/x64,mac/arm64}/xlsx-sidecar[.exe]` for electron-builder `${arch}` expansion.

- [ ] **Step 1: Add a failing staging test**

Create fake target outputs in a temp tree and assert the script copies each to the exact prebuilt destination, preserves executable mode on macOS, and fails with a source-specific message when one architecture is missing.

- [ ] **Step 2: Implement the staging script**

Use an explicit table:

```js
const TARGETS = [
  ['win', 'x64', 'x86_64-pc-windows-gnu', 'xlsx-sidecar.exe'],
  ['mac', 'x64', 'x86_64-apple-darwin', 'xlsx-sidecar'],
  ['mac', 'arm64', 'aarch64-apple-darwin', 'xlsx-sidecar'],
]
```

Accept `--platform win|mac` and stage only requested entries. Add `apps/sheets/native/prebuilt/` to `.gitignore`.

- [ ] **Step 3: Point electron-builder at staged architecture paths**

Windows source becomes `../sheets/native/prebuilt/win/${arch}/xlsx-sidecar.exe`; macOS becomes `../sheets/native/prebuilt/mac/${arch}/xlsx-sidecar`. Extend `beforePack` to fail when the target-specific binary is absent or not executable on macOS.

- [ ] **Step 4: Add root build scripts**

```json
"native:win:x64": "npm run native:build -w @genoffice/sheets && node tools/stage-xlsx-sidecars.mjs --platform win",
"native:mac:universal": "cargo build --release --target x86_64-apple-darwin --manifest-path apps/sheets/native/xlsx-engine/Cargo.toml && cargo build --release --target aarch64-apple-darwin --manifest-path apps/sheets/native/xlsx-engine/Cargo.toml && node tools/stage-xlsx-sidecars.mjs --platform mac"
```

On Windows, the existing Cargo config produces the GNU x64 target used by the staging table.

- [ ] **Step 5: Verify and commit**

```powershell
node --test tools/tests/stage-xlsx-sidecars.test.mjs
npm run native:win:x64
git diff --check
git add tools package.json apps/shell/electron-builder.cjs .gitignore
git commit -m "build: stage architecture-matched XLSX sidecars"
```

---

### Task 4: Verify unpacked package contents

**Files:**

- Create: `tools/verify-suite-package.mjs`
- Test: `tools/tests/verify-suite-package.test.mjs`
- Modify: `package.json`

**Interfaces:**

- Consumes: unpacked electron-builder resource directory plus expected platform/arch.
- Produces: a nonzero build failure if Docs, Sheets, Slides, notices, or sidecar is missing/wrong architecture.

- [ ] **Step 1: Add directory-fixture tests**

Build fake Windows/macOS resource trees. Assert success only with `modules/docs`, `modules/sheets`, `modules/slides`, `THIRD-PARTY-NOTICES.txt`, and sidecar. Assert a missing module fails by exact path.

- [ ] **Step 2: Implement resource and binary checks**

The script accepts `--resources`, `--platform`, and `--arch`. Verify module `renderer/index.html`, `preload/index.js`, sidecar existence/executable bit, and inspect the binary header: PE machine `0x8664` for Windows x64; Mach-O CPU type x86_64 or arm64 matching `--arch`.

- [ ] **Step 3: Add package verification commands**

```json
"verify:package:win": "node tools/verify-suite-package.mjs --resources apps/shell/release/win-unpacked/resources --platform win --arch x64",
"verify:package:mac:x64": "node tools/verify-suite-package.mjs --resources apps/shell/release/mac/GenOffice.app/Contents/Resources --platform mac --arch x64",
"verify:package:mac:arm64": "node tools/verify-suite-package.mjs --resources apps/shell/release/mac-arm64/GenOffice.app/Contents/Resources --platform mac --arch arm64"
```

- [ ] **Step 4: Verify and commit**

```powershell
node --test tools/tests/verify-suite-package.test.mjs
git add tools package.json package-lock.json
git commit -m "test(build): verify packaged Office modules"
```

---

### Task 5: Run Windows and macOS release acceptance

**Files:**

- Create: `docs/compatibility/office-suite-v1-release.md`
- Modify: `README.md`

**Interfaces:**

- Consumes: all workstream gates and package verifier.
- Produces: recorded release checklist with platform, architecture, font substitution, test/build commands, artifact paths, and diagnostic IDs for any accepted warning.

- [ ] **Step 1: Run the complete Windows gate**

```powershell
npm ci
npm test
npm run test:compat:word
npm run typecheck
npm run build:all
npm run test:e2e
npm run licenses
npm run native:win:x64
npm run dist:win
npm run verify:package:win
git diff --check
```

Expected: all commands succeed and the NSIS artifact is under `apps/shell/release/`.

- [ ] **Step 2: Smoke the installed/unpacked Windows app**

Launch `apps/shell/release/win-unpacked/GenOffice.exe`; open the three public fixtures simultaneously; perform one edit/save/reopen in each; verify Word private page/citation/table checks; record actual font substitution and artifact SHA-256 under `.local-compat/windows/release.json`.

- [ ] **Step 3: Build both macOS architectures on the configured Mac**

```bash
npm ci
rustup target add x86_64-apple-darwin aarch64-apple-darwin
npm test
npm run test:compat:word
npm run typecheck
npm run build:all
npm run test:e2e
npm run licenses
npm run native:mac:universal
npm exec -w @genoffice/shell electron-builder -- --mac --x64 --arm64
npm run verify:package:mac:x64
npm run verify:package:mac:arm64
```

- [ ] **Step 4: Smoke both macOS application bundles**

On matching machines or Rosetta where appropriate, launch both bundles, repeat three-format edit/save/reopen, run the private Word visual checks, and record architecture/font/artifact hashes under `.local-compat/macos/`. Do not copy private inputs or screenshots into Git.

- [ ] **Step 5: Document evidence and commit**

Document commands, pass/fail, artifact filenames/hashes, and platform-specific warnings without private paths. Update README to state the three supported v1 formats and platforms.

```powershell
git add README.md docs/compatibility/office-suite-v1-release.md
git commit -m "docs: record Office suite v1 release gate"
```

---

## Final Release Gate

- [ ] All workspace tests, type checks, builds, E2E, and license checks pass.
- [ ] Windows x64 package contains and launches all three editors plus x64 sidecar.
- [ ] macOS x64 and arm64 packages contain matching sidecars and launch all three editors.
- [ ] Each format passes create/open/edit/save/reopen.
- [ ] Multi-tab dirty/close/failure state is isolated.
- [ ] Word private compatibility gate passes under documented font conditions.
- [ ] No `ee/`, private corpus, proprietary font, or private runtime is present.
