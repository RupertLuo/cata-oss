# Cata-office De-AI and Rebrand Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a Catalyst-ready Cata-office desktop module with local office editing intact and no built-in Genspark AI, account UI, logo, or packaged AI runtime.

**Architecture:** Remove AI vertically per application so renderer, preload/shared IPC, main handlers, and app dependencies remain consistent after every task. Keep independent AI workspace packages and internal `@genoffice/*`/`GENOFFICE_*`/appId identifiers for compatibility, but disconnect them from all shipped application graphs.

**Tech Stack:** Electron 41, React 19, TypeScript, Vite/electron-vite, Vitest, electron-builder, Docs TipTap, Sheets Univer/Rust, Slides Konva, PDF.js.

## Global Constraints

- Exact user-facing product name: `Cata-office`.
- Do not create a replacement logo; the debug home uses text only.
- Do not retain account, language, update-channel, version, or settings UI in the home sidebar.
- Do not change internal npm scope `@genoffice/*`, `GENOFFICE_*` variables, `com.genoffice.app`, or existing user-data migration paths.
- Preserve local open/new/edit/save/print/export behavior except Genspark cloud PDF-to-Word.
- Keep provider-neutral edit, revision, comment, selection, rendering, parsing, and save APIs.
- Independent AI workspace package source remains in the repository but is unreachable from shipped apps.
- Every production task follows RED → GREEN and ends in a focused commit.

## File Map

- `apps/shell/tests/cata-office-profile.test.ts`: static product-boundary regression.
- `apps/shell/src/renderer/src/{Home,AppFrame,main}.tsx`, `home.css`, `strings.ts`: minimal debug launcher.
- `apps/{docs,sheets,slides,pdf}/src`: remove each app's AI surface and vertical IPC/runtime path.
- `apps/shell/src/{shared,preload,main}`: remove account and Genspark cloud conversion.
- `apps/shell/electron-builder.cjs`, app package manifests and bundler configs: remove packaged AI graph.
- shell/module HTML, package metadata, title defaults and assets: `Cata-office` user-facing identity.

---

### Task 1: Add product-boundary regression tests

**Files:**
- Create: `apps/shell/tests/cata-office-profile.test.ts`

**Interfaces:**
- Produces: source/manifests/build-config assertions used by Tasks 2–8.

- [ ] **Step 1: Create the failing profile test**

Use `readFileSync` and a repo root resolved from `import.meta.url`. Add assertions with explicit target files:

~~~ts
expect(source('apps/shell/src/renderer/src/Home.tsx')).toContain('Cata-office')
expect(source('apps/shell/src/renderer/src/Home.tsx')).not.toMatch(
  /genoffice-logo|AccountEntry|ai-chip/,
)
for (const entry of [
  'apps/docs/src/renderer/App.tsx',
  'apps/sheets/src/renderer/ExcelShell.tsx',
  'apps/slides/src/renderer/App.tsx',
  'apps/pdf/src/renderer/App.tsx',
]) {
  expect(source(entry)).not.toMatch(/AiPanel|AiChatPanel|GensparkMark|ai-dock/)
}
expect(source('apps/shell/electron-builder.cjs')).not.toMatch(
  /@genspark\/cli|gsk\/node_modules/,
)
expect(JSON.parse(source('apps/shell/package.json')).productName).toBe('Cata-office')
~~~

For each shipped app manifest, merge `dependencies` and `devDependencies` and assert it has no keys in:

~~~ts
const shippedAiPackages = [
  '@genoffice/agent-core',
  '@genoffice/ai-provider',
  '@genoffice/ai-search',
]
~~~

- [ ] **Step 2: Run and witness RED**

~~~powershell
npm run test -w @genoffice/shell -- cata-office-profile.test.ts
~~~

Expected: failures report the current logo/account/AI panels, Genspark CLI resources, AI app dependencies, and `GenOffice` productName.

- [ ] **Step 3: Commit the RED test**

~~~powershell
git add -- apps/shell/tests/cata-office-profile.test.ts
git commit -m "test(shell): define Cata-office product boundary"
~~~

---

### Task 2: Reduce the shell home to a neutral debug launcher

**Files:**
- Modify: `apps/shell/src/renderer/src/Home.tsx`
- Modify: `apps/shell/src/renderer/src/home.css`
- Modify: `apps/shell/src/renderer/src/AppFrame.tsx`
- Modify: `apps/shell/src/renderer/src/main.tsx`
- Modify: `apps/shell/src/renderer/src/strings.ts`
- Delete: `apps/shell/src/renderer/src/Onboarding.tsx`
- Delete: `apps/shell/src/renderer/src/onboarding.css`
- Delete: `apps/shell/src/renderer/src/assets/genoffice-logo.svg`
- Modify: `apps/shell/tests/home-counts.test.ts`

**Interfaces:**
- Preserves: `HomeApi` new/open/recent/project calls.
- Removes: `AccountEntry`, account-name greeting, onboarding state, AI chips.

- [ ] **Step 1: Extend the RED test for launcher copy**

Assert `strings.ts` contains localized neutral labels for `newDoc`, `newSheet`, and `newSlide`, and no active `AI Docs`, `AI Sheets`, `AI Slides`, `Genspark`, or onboarding reference remains in `AppFrame`/`main`.

- [ ] **Step 2: Implement the neutral home**

Replace the brand image with:

~~~tsx
<div className="sidebar-brand" aria-label="Cata-office">
  Cata-office
</div>
~~~

Make quick-card title rows contain only:

~~~tsx
<span className="quick-title-row">
  <span className="quick-title">{item.title}</span>
</span>
~~~

Remove `AccountEntry`, account queries/state and account-name greeting. Make `AppFrame` return `Home` plus tabs without onboarding state, and make `main.tsx` load only locale before rendering. Delete unused account/onboarding CSS and assets. Use neutral card labels in every locale; Chinese is `文档 / 表格 / 演示`, English is `Document / Spreadsheet / Presentation`.

- [ ] **Step 3: Run shell tests and commit**

~~~powershell
npm run test -w @genoffice/shell
npm run typecheck -w @genoffice/shell
git add -A -- apps/shell/src/renderer apps/shell/tests
git commit -m "feat(shell): reduce home to Cata-office launcher"
~~~

Expected: shell tests/typecheck pass; the global profile test still fails only for module/runtime/packaging/rebrand tasks.

---

### Task 3: Remove Docs built-in AI vertically

**Files:**
- Modify: `apps/docs/src/renderer/App.tsx`
- Modify: `apps/docs/src/renderer/components/Ribbon.tsx` and AI-only ribbon helpers.
- Modify: `apps/docs/src/renderer/file-actions.ts`
- Modify: `apps/docs/src/shared/ipc.ts`
- Modify: `apps/docs/src/preload/index.ts`
- Modify: `apps/docs/src/main/docs-main.ts`
- Modify: `apps/docs/src/renderer/i18n/locale.ts`
- Keep as unreachable source: `apps/docs/src/renderer/ai/**` and `strings-ai.ts`; no shipped entry imports them.
- Keep: app-local AI unit tests continue to exercise the now-unreachable source in isolation.

**Interfaces:**
- Preserves: Docs file/session/edit/review/save IPC and `isBlankDocument` behavior moved to a neutral helper if still needed.
- Removes: AI settings/provider imports, panel state, presets, transport/search/media/login handlers.

- [ ] **Step 1: Add Docs-specific RED assertions**

Extend the profile test to require no AI workspace imports in `App.tsx`, `shared/ipc.ts`, `preload/index.ts`, or `main/docs-main.ts`, and no `showAi` prop in `Ribbon.tsx`.

- [ ] **Step 2: Remove renderer UI and state**

Delete `AiPanel`, `AI_PROVIDERS`, `AiSettings`, `DEFAULT_SETTINGS`, `settings`, `showAi`, `aiPanelKey`, AI preset effects/actions, and the entire `.ai-dock`. The main layout becomes:

~~~tsx
<div className="app-main">
  <div className="app-content">{/* existing workspace unchanged */}</div>
</div>
~~~

Remove the AI ribbon group/props while retaining comments, revisions, compare, selection and editing commands.

- [ ] **Step 3: Remove Docs AI IPC/main path**

Delete AI-only types/channels/preload methods/handlers and imports from provider/search/agent packages. Move `isBlankDocument` out of `renderer/ai/protocol` to `file-actions.ts` or a neutral file with identical boolean semantics before disconnecting the AI folder.

- [ ] **Step 4: Verify and commit**

~~~powershell
npm run test -w @genoffice/docs
npm run typecheck -w @genoffice/docs
npm run build -w @genoffice/docs
git add -A -- apps/docs apps/shell/tests/cata-office-profile.test.ts
git commit -m "refactor(docs): remove built-in AI runtime"
~~~

---

### Task 4: Remove Sheets built-in AI vertically

**Files:**
- Modify: `apps/sheets/src/renderer/App.tsx` and `ExcelShell.tsx`
- Modify: `apps/sheets/src/shared/desktop-api.ts`
- Modify: `apps/sheets/src/preload/index.ts`
- Modify: `apps/sheets/src/main/sheets-main.ts`
- Modify: `apps/sheets/electron.vite.config.ts`
- Keep as unreachable source: `apps/sheets/src/renderer/ai/**` and `apps/sheets/src/ai/**`; no shipped entry imports them.
- Modify: `apps/sheets/tests/insert-function-catalog.test.ts` if its `ExcelShell` fixture still supplies removed AI props.

**Interfaces:**
- Preserves: workbook edit journal, formula, chart, pivot, import/export and Rust engine APIs.
- Removes: chat message/panel props, agent skills/transport, AI settings/search/login/generation IPC.

- [ ] **Step 1: Add Sheets-specific RED assertions**

Require no AI workspace imports in renderer entry, shared desktop API, preload or main; require `ExcelShell.tsx` to have no `GensparkMark`, `AiChatPanel`, or `ai-dock`.

- [ ] **Step 2: Remove renderer composition**

Delete AI props/state/callbacks from `App` and `ExcelShell`; remove the AI ribbon item and panel. Keep a single workbook workspace container and all non-AI dialogs/commands.

- [ ] **Step 3: Remove shared/preload/main AI API**

Delete AI stream/settings/search/login/media methods and handlers. Remove AI bundler allow-list entries only after source imports reach zero.

- [ ] **Step 4: Verify and commit**

~~~powershell
npm run test -w @genoffice/sheets
npm run typecheck -w @genoffice/sheets
npm run build -w @genoffice/sheets
git add -A -- apps/sheets apps/shell/tests/cata-office-profile.test.ts
git commit -m "refactor(sheets): remove built-in AI runtime"
~~~

---

### Task 5: Remove Slides built-in AI vertically

**Files:**
- Modify: `apps/slides/src/renderer/App.tsx` and ribbon components.
- Modify: `apps/slides/src/shared/ipc.ts`
- Modify: `apps/slides/src/preload/index.ts`
- Modify: `apps/slides/src/main/slides-main.ts`
- Delete: `apps/slides/src/main/ai-ipc.ts`
- Keep as unreachable source: `apps/slides/src/renderer/ai/**` and AI i18n; no shipped entry imports them.
- Modify: `apps/slides/electron.vite.config.ts`; keep the isolated `ai-panel-collapse.test.ts` source test.

**Interfaces:**
- Preserves: slide tree edit/save, thumbnails, presenter/reading view, chart/table/media commands.
- Removes: `AiPanel`, AI rail, slide/deck generation, Genspark search/generation and AI IPC registration.

- [ ] **Step 1: Add Slides-specific RED assertions**

Require no AI workspace imports in app/shared/main/preload and no `registerAiIpc`, `AiPanel`, `GensparkMark`, `showAi`, or `aiSettings` in reachable entry files.

- [ ] **Step 2: Remove renderer and runtime**

Delete AI state/effects/presets and `.ai-dock`; preserve the existing stage, thumbnails and ribbon. Remove `ai-ipc.ts` registration and all AI-only shared/preload methods.

- [ ] **Step 3: Verify and commit**

~~~powershell
npm run test -w @genoffice/slides
npm run typecheck -w @genoffice/slides
npm run build -w @genoffice/slides
git add -A -- apps/slides apps/shell/tests/cata-office-profile.test.ts
git commit -m "refactor(slides): remove built-in AI runtime"
~~~

---

### Task 6: Remove PDF built-in AI and cloud conversion

**Files:**
- Modify: `apps/pdf/src/renderer/App.tsx`
- Modify: `apps/pdf/src/shared/ipc.ts`
- Modify: `apps/pdf/src/preload/index.ts`
- Keep as unreachable source: `apps/pdf/src/renderer/ai/**` and AI i18n; no shipped entry imports them.
- Modify: `apps/shell/src/shared/home-api.ts`
- Modify: `apps/shell/src/preload/index.ts`
- Modify: `apps/shell/src/main/index.ts`
- Modify: PDF/shell tests for export menus and APIs.

**Interfaces:**
- Preserves: PDF.js viewing, outline/thumbnails, annotations, forms, drawing, printing, image export and local save.
- Removes: PDF `AiPanel`/rail, AI stream API, account API, and shell Genspark PDF-to-DOCX command.

- [ ] **Step 1: Add PDF/shell-runtime RED assertions**

Require no AI imports in PDF entry/shared/preload, no account channels in `home-api.ts`, and no `gskConvertPdfToDocx`, `gskLoginInfo`, account handlers, or PDF cloud conversion labels/handler in shell main.

- [ ] **Step 2: Remove PDF panel and AI API**

Delete AI state/deps and `.ai-dock`; keep `<div className="app-content">` as the direct child of `.app-main`. Delete AI shared/preload methods.

- [ ] **Step 3: Remove shell account/cloud paths**

Delete `AccountStatus`, login event types/channels/preload methods/IPC handlers. Delete the PDF-to-Word cloud menu item and conversion function together so no disabled/dead command remains.

- [ ] **Step 4: Verify and commit**

~~~powershell
npm run test -w @genoffice/pdf
npm run typecheck -w @genoffice/pdf
npm run test -w @genoffice/shell
npm run typecheck -w @genoffice/shell
git add -A -- apps/pdf apps/shell/src apps/shell/tests
git commit -m "refactor(pdf): remove AI and cloud conversion"
~~~

---

### Task 7: Disconnect AI dependencies and packaged CLI

**Files:**
- Modify: `apps/{shell,docs,sheets,slides,pdf}/package.json`
- Modify: applicable `electron.vite.config.ts` files.
- Modify: `apps/shell/electron-builder.cjs`
- Modify: `apps/shell/prepack-checks.cjs` and tests.
- Modify: `package-lock.json` only through `npm install --package-lock-only` if dependency edges change.

**Interfaces:**
- Produces: shipped app dependency graphs without `agent-core`, `ai-provider`, `ai-search`; electron-builder without `resources/gsk`.
- Preserves: root AI workspace package definitions and their standalone tests.

- [ ] **Step 1: Run static reference inventory**

~~~powershell
rg -n '@genoffice/(agent-core|ai-provider|ai-search)|@genspark/cli' apps --glob '!**/tests/**' --glob '!**/renderer/ai/**' --glob '!**/out/**' --glob '!**/release/**'
~~~

Expected before manifest deletion: only manifest/config edges remain. Resolve any live source match in Tasks 3–6 first.

- [ ] **Step 2: Remove manifest/config/package resources**

Remove unused app dependency keys and bundler allow-list entries. Remove the `existsSync` Genspark CLI preflight loop and all three `extraResources` entries for CLI/commander/ws. Keep notices and office module resources unchanged.

- [ ] **Step 3: Refresh lock metadata and verify**

~~~powershell
npm install --package-lock-only
npm run test -w @genoffice/shell -- cata-office-profile.test.ts electron-builder-config.test.ts prepack-checks.test.ts
npm run build:all
~~~

Expected: zero failures; generated app modules do not require an AI workspace package.

- [ ] **Step 4: Commit**

~~~powershell
git add -- package-lock.json apps/*/package.json apps/*/electron.vite.config.ts apps/shell/electron-builder.cjs apps/shell/prepack-checks.cjs apps/shell/tests
git commit -m "build: remove packaged Genspark runtime"
~~~

---

### Task 8: Apply the Cata-office user-facing identity

**Files:**
- Modify: `apps/shell/package.json` and `apps/shell/electron-builder.cjs`.
- Modify: shell HTML/update window, menu/title defaults, tab manager and tests.
- Modify: Docs/Slides standalone package metadata and user-facing titles.
- Modify: user-visible i18n strings in shipped modules.
- Delete or disconnect: shell/home/update-window custom GenOffice logo and app-icon references; use the platform/Electron default icon rather than a replacement logo.
- Keep: internal package names, appId, env vars and user-data paths.

**Interfaces:**
- Produces: exact visible name `Cata-office` without changing compatibility identifiers.

- [ ] **Step 1: Extend RED branding assertions**

Assert `productName === 'Cata-office'`, shell/index/update HTML titles contain `Cata-office`, default home tab title is `Cata-office`, and builder `productName`/`executableName` use `Cata-office`. Add an explicit allow-list for internal `@genoffice`, `GENOFFICE_`, `com.genoffice.app`, and user-data migration references.

- [ ] **Step 2: Replace user-visible identity**

Change user-facing product metadata, window/menu/tab defaults, file association display names, update-window text, accessibility labels and active translations. Remove custom logo/icon image references from the home, update window and builder configuration so the platform default is used. Do not replace internal import scopes or environment variables.

- [ ] **Step 3: Run identity verification and commit**

~~~powershell
npm run test -w @genoffice/shell
npm run typecheck
npm run build:all
git add -A -- apps
git commit -m "feat(shell): rebrand product as Cata-office"
~~~

---

### Task 9: Full product and private-file verification

**Files:** No production files expected.

- [ ] **Step 1: Run all automated gates**

~~~powershell
npm test
npm run typecheck
npm run build:all
npm run test:e2e
~~~

Expected: every command exits 0.

- [ ] **Step 2: Package Windows and inspect resources**

~~~powershell
npm run dist:win -w @genoffice/shell
Get-ChildItem -Recurse apps/shell/release/win-unpacked/resources |
  Where-Object FullName -Match '[\\/]gsk([\\/]|$)'
~~~

Expected: packaging succeeds; the second command returns no entries. The executable/product metadata shows `Cata-office`.

- [ ] **Step 3: Smoke-test all four formats**

Launch the unpacked app with an isolated profile. Create/open/save one DOCX, XLSX and PPTX, and open/annotate/save one PDF. Confirm no AI/sidebar/login/logo/onboarding UI and no blank dock space.

- [ ] **Step 4: Run private DOCX regression gate**

Use `中美光芯片行业深度报告.docx`; verify citations/tables remain stable, direct gaps and overlay markers stay within 1px, repeated headers do not cover body content, page height stays physical, and the justified page-15 short line is natural width.

- [ ] **Step 5: Review repository state**

~~~powershell
git diff --check
git status --short --branch
git log --oneline 7629e00..HEAD
~~~

Expected: clean diff check and no uncommitted source changes.
