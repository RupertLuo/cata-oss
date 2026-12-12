# Document Renderer Formal Fix Round 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve the remaining formal-review findings after `ae3a285` without amending it: define the quarantine threat boundary honestly, linearize success at stdout completion, and make worker-tree termination outcome- and identity-aware.

**Architecture:** The public supervisor keeps the existing reaped-worker plus 128-bit undisclosed quarantine boundary, because this TypeScript/Electron repository has no native Windows handle-relative delete primitive and will not add a one-off addon. Success becomes linearized when the stdout writer resolves: rejection rolls back, resolution commits unconditionally even if the request deadline crossed during the write. Worker termination tracks actual `close` separately from earlier process errors, checks the original `ChildProcess` handle before every Windows PID-targeted command, reports taskkill/close failures, and uses a detached POSIX process group outside Windows.

**Tech Stack:** TypeScript, Node.js `child_process`/`fs/promises`, Electron, Vitest, Windows `taskkill`, POSIX process groups.

## Global Constraints

- Do not amend `ae3a285`; create a separate follow-up commit only after review is Ready.
- Do not add a native addon or claim that Node pathname deletion provides Windows handle-relative safety.
- Preserve protocol version 1, closed error schemas, ordinary `userData` isolation, and exact PID targeting.
- Never roll back final publication after a complete success response has become externally visible.
- Do not discard taskkill errors or return while the worker close remains unsettled.

---

### Task 1: Quarantine threat boundary and technical disposition

**Files:**

- Modify: `apps/docs/src/main/DOCUMENT_PAGE_RENDERER.md`
- Modify: `editor-sdk-compat/.superpowers/sdd/task-P20A4-report.md`

**Interfaces:**

- Documents: cleanup begins only after the exact worker tree is reaped; the quarantine name is generated after reaping with 128 random bits and is never passed to the worker.
- Documents: identity checks reject replacement before/at rename, but pure Node cannot prevent a same-user malicious process from enumerating the undisclosed name and racing later pathname syscalls.

- [x] **Step 1: Record root-cause evidence** that Node's Windows `open()` allows rename/replacement while the file descriptor remains open, and that the repository has no reusable native handle-relative delete helper.
- [x] **Step 2: Update the contract and report** with the explicit same-user threat boundary; do not describe random naming or extra `lstat` as handle-relative safety.
- [x] **Step 3: Present the evidence-backed technical pushback** to the existing read-only reviewer and formal reviewer. If a reusable project-owned native helper is identified, stop and revise this plan before using it.

### Task 2: Stdout success linearization

**Files:**

- Modify: `apps/docs/src/main/document-page-renderer-entry.ts`
- Modify: `apps/docs/tests/document-page-renderer-entry.test.ts`

**Interfaces:**

- Changes: `stdoutWriter(value, signal)` may observe the request signal, but the supervisor never abandons its promise.
- Defines: writer rejection is pre-commit and triggers rollback; writer resolution is the public success commit point and is followed by unconditional transaction commit and exit 0.

- [x] **Step 1: Write a failing delayed-success test** whose writer resolves after the absolute deadline; assert no rollback, final PNG retained, commit occurs, and exit is 0.
- [x] **Step 2: Verify RED** because the current `deadline.race(stdoutWriter(...))` returns 1, rolls back, and permits the writer to resolve later.
- [x] **Step 3: Write a failing commit-crossing test** using an injected final-publication seam whose commit settles after deadline; assert a resolved success write remains authoritative and commit completes without rollback.
- [x] **Step 4: Verify RED**, then remove the stdout timeout race, pass the signal to the writer, await writer settlement, and remove all post-success deadline checks/rollback paths.
- [x] **Step 5: Add a pending-writer test**: while the writer is unresolved, publication remains prepared and the supervisor remains pending; writer rejection then rolls back and returns 1. Document that P20B must externally supervise the process and use a fresh request-owned output directory so abnormal termination can remove the whole caller-owned directory.
- [x] **Step 6: Verify GREEN** with the focused entry suite and Docs typecheck.
- [x] **Step 7: Cover the post-write cleanup-error edge** and preserve success exit after the writer-resolution commit point.

### Task 3: Outcome- and identity-aware process-tree termination

**Files:**

- Modify: `apps/docs/src/main/document-page-renderer-entry.ts`
- Modify: `apps/docs/tests/document-page-renderer-entry.test.ts`
- Modify: `apps/docs/tests/fixtures/document-page-worker-stub.cjs`

**Interfaces:**

- Produces: `terminateSpawnedWorkerTree(worker, close, options, dependencies)` with injectable platform, taskkill, original-handle liveness, group-kill, and bounded wait seams.
- Changes: non-Windows worker spawn uses `detached: true`; termination addresses `-pid` with `SIGTERM`, then `SIGKILL` only if grace does not settle close.

- [x] **Step 1: Write a failing grace-close test** with taskkill/group seams; assert close settlement during grace prevents forced termination.
- [x] **Step 2: Verify RED** because current code always sleeps then force-kills.
- [x] **Step 3: Write a failing taskkill-error/unsettled-close test**; assert the helper rejects a cleanup failure rather than swallowing the command error or returning after a bounded delay.
- [x] **Step 4: Write a failing original-handle test**; assert forced Windows taskkill is skipped when `worker.kill(0)` says the originally spawned process is no longer alive, preventing action on a reused PID.
- [x] **Step 5: Write a failing POSIX group test** through platform/kill seams; assert `-pid` receives `SIGTERM`, close grace is awaited, and `SIGKILL` is sent only when still unsettled.
- [x] **Step 6: Implement the minimal termination state machine**: retain taskkill errors, wait on the actual close outcome during grace, check the original child handle before force, wait for close after force, and reject if cleanup is not proven settled.
- [x] **Step 7: Set `detached: process.platform !== 'win32'`** on the private worker spawn and verify GREEN with focused entry tests plus real Windows hung-tree tests.
- [x] **Step 8: Close read-only review findings** by separating process `error` from the close-only promise and checking close/original-handle liveness before the graceful Windows taskkill as well as before force.
- [x] **Step 9: Close the formal cleanup finding** by retaining and reporting the exact request root/identity whenever actual worker close is not confirmed; quarantine only after the close-only promise settles.

### Task 4: Verification, review, report, and separate commit

**Files:**

- Modify: `apps/docs/src/main/DOCUMENT_PAGE_RENDERER.md`
- Modify: `editor-sdk-compat/.superpowers/sdd/task-P20A4-report.md`

**Interfaces:**

- Produces: fresh verification and an independent Ready verdict covering all three formal findings.

- [x] **Step 1: Run focused renderer/entry tests and Docs typecheck.**
- [x] **Step 2: Reuse the passing `ae3a285` full-suite/build/lint gates and run fresh focused tests, Docs typecheck, and `git diff --check`; formal review ruled a repeat of unrelated full gates unnecessary for this supervision-only delta.**
- [x] **Step 3: Retain the successful exact `ae3a285` built smoke** with sequential PNGs, verified hashes/dimensions, and zero residue; formal review ruled a repeat Electron smoke unnecessary for this supervision-only delta.
- [x] **Step 4: Update the report honestly** with RED/GREEN evidence, I1 technical disposition, exact smoke, and review counts.
- [x] **Step 5: Request the existing read-only reviewer, then formal review**; resolve every Critical/Important/Minor issue before proceeding.
- [x] **Step 6: Prepare the reviewed payload for a separate follow-up commit** as the final atomic operation.
