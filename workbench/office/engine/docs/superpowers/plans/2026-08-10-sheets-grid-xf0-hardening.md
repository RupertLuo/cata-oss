# Sheets Grid Invariant and xf0 Barrier Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reject structure edits whose cloned canonical worksheet would exceed the OOXML grid and make explicit cell xf0 stop inherited row/column formatting in public style queries.

**Architecture:** Add one canonical worksheet-grid assertion at the mutation precommit boundary so primitive and snapshot structure paths share the same fail-before-commit behavior. Resolve public styles with explicit xf0 as an inheritance barrier while retaining row-over-column resolution, direct overlays, explicit false fields, and opaque fail-closed behavior.

**Tech Stack:** TypeScript, Vitest, Cata Sheets command runtime, XLSX sidecar, Rust native regression gates.

## Global Constraints

- Valid zero-based rows are `0..1,048,575`; valid zero-based columns are `0..16,383`.
- Invalid shifted canonical state must fail before snapshot, revision, hash, dirty state, or image-resource checkpoint commits.
- The grid assertion covers cell/style/border/hyperlink addresses, merges, row/column inheritance, row/column metadata, filters, validation targets, freeze counts, image anchors, and chart anchors.
- Direct `persistence.xfIndex === 0` blocks inheritance but may carry explicit public style fields; opaque direct or inherited state still fails closed.
- Every changed compatibility-derived TypeScript/test file retains the exact continuous provenance sentence.

---

### Task 1: Structure-shift grid invariant

**Files:**

- Modify: `apps/sheets/tests/cata-core-commands.test.ts`
- Modify: `apps/sheets/src/commands/sheet-command-limits.ts`
- Modify: `apps/sheets/src/commands/sheets-command-runtime.ts`

**Interfaces:**

- Produces `assertWorksheetStateWithinGrid(sheet: WorksheetState): void`.
- `SheetsCommandRuntime.registerMutation` consumes the assertion on every changed cloned snapshot before encoding or committing it.

- [x] Add integration tests that place cells, styles, merges, inherited row/column formats, row heights/visibility, and column widths/visibility at the last legal coordinate, then prove insert-dimension or insert-range rejects overflow without changing state, revision, hash, dirty state, or image resources.
- [x] Add legal empty-edge insert-before/insert-after cases and prove the same session accepts a subsequent legal command after an overflow rejection.
- [x] Run only the new structure tests and confirm they fail because current shifts emit `XFE` or row `1,048,576` state and commit it.
- [x] Implement strict address/range/index parsing and the complete worksheet assertion, then invoke it at the shared changed-snapshot precommit boundary.
- [x] Run the new structure tests and existing core/transaction tests to GREEN.

### Task 2: Explicit xf0 inheritance barrier

**Files:**

- Modify: `apps/sheets/tests/cata-core-commands.test.ts`
- Modify: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Modify: `apps/sheets/src/commands/cata-core-commands.ts`

**Interfaces:**

- `resolvedPublicCellStyle(sheet, row, column)` treats direct `persistence.xfIndex === 0` as a default-style base and overlays only explicit direct fields.
- Nonzero direct xf state continues to overlay inherited row/column state; missing direct state continues to resolve row before column.

- [x] Add query tests for row and column inheritance blocked by xf0, xf0 plus explicit direct fields, no-inheritance default output, missing direct inheritance, nonzero xf direct false overlays, and opaque rejection.
- [x] Add a real native inherited-style test: clear blank cell style, query immediately, save/reopen, query again, apply a second direct edit, and query a third time without inherited bold/font/fill returning.
- [x] Run the new query/sidecar tests and confirm the current resolver incorrectly returns inherited fields.
- [x] Implement the xf0 barrier in `resolvedPublicCellStyle` without exposing persistence metadata.
- [x] Run query, format, sidecar, and mixed-history suites to GREEN.

### Task 3: Cumulative verification and commit

**Files:**

- Modify: `.superpowers/sdd/sheet-format-task-7-report.md`

**Interfaces:**

- Produces exact RED/GREEN evidence and final gate results for reviewer handoff.

- [x] Run focused structure/query/format/sidecar/mixed-history tests.
- [x] Run full Sheets, both TypeScript typechecks, changed-file ESLint/Prettier, `git diff --check`, and exact provenance scan.
- [x] Update the Task 7 report with the grid-invariant and xf0-barrier evidence.
- [x] Commit exactly as `fix(sheets): reject overflowing shifts and honor xf0` and verify clean status.

## Self-Review

- Spec coverage: Task 1 covers I1 fail-before-commit and session/resource invariants; Task 2 covers I2 public and native-roundtrip semantics; Task 3 covers all requested gates and handoff.
- Placeholder scan: every implementation and verification action names its file, behavior, and exact boundary.
- Type consistency: `WorksheetState`, `CellFormatState`, `SheetRangeState`, and `SheetsMutationChange` are the existing canonical types used at both test and production boundaries.
