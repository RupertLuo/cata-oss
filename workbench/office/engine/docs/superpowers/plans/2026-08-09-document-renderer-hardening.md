# Document Renderer Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the formal-review gaps in the standalone DOCX page renderer: a true end-to-end deadline with Windows process-tree reaping, a bounded pinned DOCX snapshot inside that deadline, and replacement-safe recursive cleanup.

**Architecture:** The Node-mode supervisor owns one random request root containing the Electron profile and worker output. It starts one absolute deadline before setup, terminates the exact spawned PID tree on deadline/overflow, waits boundedly, then renames the request root to a fresh undisclosed quarantine name and verifies the recorded identity before recursive removal. The worker starts its deadline before input validation/snapshot and uses exact-length bounded reads from an open handle.

**Tech Stack:** TypeScript, Node.js `child_process`/`fs/promises`, Electron, Vitest, Windows `taskkill` for exact `/PID ... /T` process-tree termination.

## Global Constraints

- Preserve the exact protocol-v1 request/result/error schema.
- Windows cleanup must target only the direct spawned PID and its descendants; no command-line or process-name matching.
- Maximum compressed DOCX input is a fixed project-owned constant and must be enforced before allocation.
- Recursive removal is permitted only after process-tree reaping, rename isolation, and post-rename identity verification.
- Preserve ordinary user-data isolation and the existing hidden nonpersistent Electron partition.
- Do not edit CPP/WB.

---

### Task 1: Supervisor deadline and process-tree reaping

**Files:**

- Modify: `apps/docs/src/main/document-page-renderer-entry.ts`
- Modify: `apps/docs/tests/document-page-renderer-entry.test.ts`
- Modify: `apps/docs/tests/fixtures/document-page-worker-stub.cjs`

**Interfaces:**

- Produces: `runDocumentPageRendererSupervisor(..., options?: SupervisorOptions)` with injectable timeout/tree-termination seams.
- Produces: an internal exact-PID tree terminator used for deadline, stdout overflow, and a worker that never closes.

- [x] **Step 1: Write failing tests** for a hung worker that spawns a child and for stdout overflow followed by a never-closing worker. Assert bounded return, timeout/crash envelope as appropriate, exact root PID termination, descendant termination, and zero request temp residue.
- [x] **Step 2: Verify RED** with `npm test -w @genoffice/docs -- --run tests/document-page-renderer-entry.test.ts`.
- [x] **Step 3: Implement one supervisor deadline** created before request setup. Race spawn/bootstrap/render/exit against it; on deadline/overflow request graceful termination, then invoke exact-PID Windows `/T /F` termination after a short grace and bound the final close wait.
- [x] **Step 4: Verify GREEN** with the focused entry tests and Docs typecheck.

### Task 2: Bounded pinned DOCX snapshot inside the request deadline

**Files:**

- Modify: `apps/docs/src/main/document-page-renderer.ts`
- Modify: `apps/docs/tests/document-page-renderer.test.ts`

**Interfaces:**

- Produces: `createPinnedInputSnapshot(filePath, { signal, maxInputBytes, readChunk? })`.
- Changes: `ExecuteOptions` accepts snapshot seams for deterministic timeout/oversize tests.

- [x] **Step 1: Write a failing oversized test** using a tiny injected limit; assert rejection occurs before `Buffer.allocUnsafe`/read.
- [x] **Step 2: Verify RED** with the renderer test file.
- [x] **Step 3: Implement pinned-size validation** after open/fstat, compare all metadata with pre-open lstat, allocate exactly the bounded pinned size, read positionally in chunks, probe EOF, and re-fstat all identity metadata.
- [x] **Step 4: Verify GREEN** for the oversized case.
- [x] **Step 5: Write a failing stalled-snapshot test** through an injected read/snapshot seam and assert `render_timeout` within the request deadline without entering the compositor.
- [x] **Step 6: Verify RED**, then move the worker deadline to the beginning of `executeDocumentPageRender` and race preflight/snapshot/output setup/render against the same abort signal.
- [x] **Step 7: Verify GREEN** with renderer tests and typecheck.

### Task 3: Replacement-safe request-root quarantine cleanup

**Files:**

- Modify: `apps/docs/src/main/document-page-renderer-entry.ts`
- Modify: `apps/docs/tests/document-page-renderer-entry.test.ts`

**Interfaces:**

- Produces: one `cata-doc-render-request-*` parent with nested `profile` and `pages` directories.
- Produces: `quarantineOwnedRequestRoot(path, identity, deps)` that renames first, runs an injectable race hook, verifies identity at the undisclosed quarantine path, and only then recursively removes it.

- [x] **Step 1: Write a failing replacement-race test** that swaps the request root before quarantine; assert the replacement is not recursively deleted.
- [x] **Step 2: Verify RED** in entry tests.
- [x] **Step 3: Implement the random parent root** and pass only its nested profile/output paths to the worker. Reap the worker tree before cleanup, rename the root to a newly generated sibling, verify the recorded identity after rename, and refuse recursive deletion on mismatch.
- [x] **Step 4: Write a second failing race test** replacing the quarantined path through the injected post-rename hook; assert no recursive deletion of the replacement.
- [x] **Step 5: Verify RED, implement the post-rename identity gate, then verify GREEN** for all entry tests.

### Task 4: Documentation, real smoke, regression, review, commit

**Files:**

- Modify: `apps/docs/src/main/DOCUMENT_PAGE_RENDERER.md`
- Modify: `editor-sdk-compat/.superpowers/sdd/task-P20A4-report.md`

**Interfaces:**

- Documents: supervisor deadline/kill semantics, compressed-input ceiling, and quarantine cleanup.

- [x] **Step 1: Run focused tests**, Docs full tests, kernel-host/shell regressions, relevant typechecks, changed-file ESLint/Prettier, production Electron build, and `git diff --check`.
- [x] **Step 2: Run exact built Electron smoke** against `08-multi-section-paper.docx`; verify sequential PNG paths, signatures/dimensions/hashes, and no new temp/process residue.
- [x] **Step 3: Update docs/report** with exact verification evidence and unchanged provenance.
- [x] **Step 4: Request the existing read-only reviewer** and resolve findings with new RED/GREEN cycles until Critical/Important/Minor are zero and `Ready: Yes`.
- [x] **Step 5: Commit separately** with an intentional follow-up subject and leave the worktree clean.
