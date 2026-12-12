# Sheets Range and Inherited-Format Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bound all public sheet coordinates and materialization work, preserve inherited formats through structure edits, and expose resolved inherited styles through the public query.

**Architecture:** Put OOXML grid and work-budget checks in shared command validators so invalid requests fail before mutation transactions allocate or loop. Transform `formatInheritance` in the in-memory structure operation layer and verify it as canonical serialized state. Reuse the existing inherited-format resolver in the public style query, preserving the direct/row/column/default precedence already used by mutation code.

**Tech Stack:** TypeScript, Vitest, Cata Sheets kernel, XLSX sidecar, Rust native regression gates.

## Global Constraints

- OOXML coordinates are zero-based rows `0..1048575` and columns `0..16383`.
- Formatting materialization is limited to 100,000 cells per mutation.
- Sort work is limited to 1,000,000 cells/row-key comparison units and existing key/string limits remain enforced.
- Invalid or over-budget commands return `invalid_arguments` before revision, snapshot, or image-resource mutation.
- Every compatibility-derived changed file carries the exact continuous provenance sentence.

---

### Task 1: Public coordinate and work-budget validation

**Files:**

- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/src/commands/cata-core-commands.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/cata-core-commands.test.ts`

**Interfaces:**

- Produces shared grid predicates and `MAX_FORMAT_MUTATION_CELLS = 100_000` validation used before any range loop.
- Produces a bounded `sortValid` that rejects grid overflow and more than 1,000,000 units before sorting.

- [x] Add parameterized tests for every range/cell format tool at max row/column, one above max, exactly at budget, one over budget, and legal thin ranges.
- [x] Run the focused tests and confirm above-grid and over-budget cases fail because existing validators accept them.
- [x] Add shared grid/budget arithmetic using division-safe area checks; make `bounds`, `ranged`, `cellPositionValid`, `sortValid`, and core range validators consume it.
- [x] Run format/core tests and confirm invalid commands preserve revision, snapshot, and image resources.

### Task 2: Transform and serialize inherited formats

**Files:**

- Modify: `apps/sheets/src/domain/in-memory-workbook.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/workbook-transactions.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Test: `apps/sheets/tests/xlsx-mixed-history.test.ts`

**Interfaces:**

- Consumes `WorksheetState.formatInheritance` with canonical `rows` and `columns` fields.
- Produces deterministic row/column key shifts for insert/delete and exact serialized-state equivalence.

- [x] Add RED unit tests for row/column insert/delete at, before, inside, and after inherited entries, including opaque persistence and unaffected cross-axis entries.
- [x] Add RED save/reopen tests using native inherited row/column styles and a RED mismatch test proving stale serialized inheritance is rejected without session update.
- [x] Implement insert shift, delete removal/shift, deterministic ordering, and cross-axis identity preservation.
- [x] Extend serialized snapshot verification with stable semantic equality for every inheritance field.
- [x] Run in-memory, sidecar, and mixed-history tests to GREEN, including a second edit/query after reopen.

### Task 3: Public resolved style query

**Files:**

- Modify: `apps/sheets/src/commands/cata-core-commands.ts`
- Test: `apps/sheets/tests/cata-core-commands.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

**Interfaces:**

- Consumes `inheritedCellFormatAt(sheet, row, column)`.
- Produces the existing promised style-query response fields with direct style overriding inherited row/column/default values under Task 2 resolution semantics.

- [x] Add RED tests for blank native row/column inheritance, explicit false overrides, direct-style overlays, and opaque unresolved inheritance.
- [x] Update `sheet_get_cell_style` to resolve direct and inherited formats without exposing persistence metadata or invented fields.
- [x] Run public query and structure-save/reopen/query tests to GREEN.

### Task 4: Provenance, cumulative verification, report, and commit

**Files:**

- Modify: `.superpowers/sdd/sheet-format-task-7-report.md`
- Modify only the nine review-named compatibility-derived TypeScript/test files that lack the continuous provenance sentence.

**Interfaces:**

- Produces final RED/GREEN evidence, exact limits, fail-closed boundaries, verification counts, and commit handoff.

- [x] Scan all review-listed/new compatibility-derived files for the exact continuous sentence and fix only missing/split markers.
- [x] Run focused format/sort/in-memory/query/sidecar/mixed tests.
- [x] Run full Sheets, Kernel Host non-Docs, both typechecks, Rust tests/release, changed-file ESLint/Prettier, diff check, and provenance scan.
- [x] Update the Task 7 report with exact results and self-review findings.
- [x] Commit as `fix(sheets): bound ranges and preserve inherited formats` and verify clean status.

## Self-Review

- Spec coverage: C1 maps to Task 1, I1 to Task 2, I2 to Task 3, and provenance/full gates/report to Task 4.
- Placeholder scan: no TBD/TODO or unspecified implementation step remains.
- Type consistency: all tasks use existing `WorksheetState`, `SheetFormatInheritanceState`, `RangeBounds`, and kernel command response types.
