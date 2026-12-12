# Docs Task 5 Review Follow-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the remaining recovery-generation, reservation-cleanup, and default-name traversal races found by independent review.

**Architecture:** Main owns opaque per-session recovery build tokens, invalidates them synchronously on save/discard/teardown, and consumes them once at recovery-write IPC. Save-new commits a same-directory validated temp with the OS `link(temp, candidate)` no-clobber primitive; `EEXIST` advances to the next candidate without ever deleting or replacing the target. Strict IPC accepts only a single portable basename for silent first-save names.

**Tech Stack:** TypeScript, Electron IPC, Node.js filesystem APIs, Vitest, Windows and macOS filesystem semantics.

## Global Constraints

- Use RED→GREEN tests before production changes.
- Never delete a target path whose identity may have changed.
- Preserve recovery copies when restored content has no other persisted copy.
- Run focused tests, full Docs tests, typecheck, production build, and diff checks.

---

### Task 1: Cross-process recovery build generations

**Files:**
- Create: `apps/docs/src/main/recovery-generation.ts`
- Modify: `apps/docs/src/shared/ipc.ts`
- Modify: `apps/docs/src/preload/index.ts`
- Modify: `apps/docs/src/main/strict-ipc.ts`
- Modify: `apps/docs/src/main/docs-main.ts`
- Modify: `apps/docs/src/renderer/file-actions.ts`
- Modify: `apps/docs/src/renderer/App.tsx`
- Test: `apps/docs/tests/recovery-generation.test.ts`
- Test: `apps/docs/tests/strict-ipc.test.ts`

**Interfaces:**
- Main issues an opaque token for exact sender/path before renderer serialization begins.
- Recovery write payload includes that token and main consumes it once only if its path generation is still current.
- Path clear invalidates all old tokens; sender teardown invalidates that sender's tokens.

- [ ] Write tests for old-build/clear/late-write rejection, clear/new-build acceptance, teardown rejection, one-shot tokens, and strict payload decoding.
- [ ] Run focused tests and confirm expected failures.
- [ ] Implement the main-owned generation manager and IPC protocol.
- [ ] Add a renderer in-flight guard around the 30-second recovery build.
- [ ] Run focused tests and confirm green.

### Task 2: OS-safe unique-name reservation

**Files:**
- Modify: `apps/docs/src/main/unique-path-reservation.ts`
- Modify: `apps/docs/src/main/docs-main.ts`
- Test: `apps/docs/tests/unique-path-reservation.test.ts`

**Interfaces:**
- Commit a validated same-directory temp with atomic hard-link creation.
- User-visible candidate remains absent until the no-clobber commit succeeds.
- `EEXIST` retries the next candidate; cleanup only unlinks the private temp path.

- [ ] Add a test that replaces/creates the target between ownership observation and release and proves release preserves it.
- [ ] Run the focused test and confirm failure against target-marker cleanup.
- [ ] Replace target marker reservation with `link(temp, candidate)` create-only commit.
- [ ] Retry the next candidate only when create-only commit reports `EEXIST`/external-existing.
- [ ] Run focused tests on Windows semantics and confirm green.

### Task 3: Silent-save basename validation

**Files:**
- Modify: `apps/docs/src/main/strict-ipc.ts`
- Test: `apps/docs/tests/strict-ipc.test.ts`

**Interfaces:**
- `defaultName` must be a non-empty portable basename: no absolute path, `..`, `/`, or `\\`.

- [ ] Add table-driven rejection tests for Windows/POSIX absolute paths, traversal, separators, and non-basename values.
- [ ] Run focused tests and confirm red.
- [ ] Implement platform-independent basename validation.
- [ ] Run focused tests and confirm green.

### Task 4: Final verification and commit

**Files:**
- Verify all changed files.

- [ ] Run `git diff --check`.
- [ ] Run focused recovery/reservation/strict IPC tests.
- [ ] Run `npm test -w @genoffice/docs`.
- [ ] Run `npm run typecheck -w @genoffice/docs`.
- [ ] Run `npm run build -w @genoffice/docs`.
- [ ] Commit one follow-up commit without merging.
