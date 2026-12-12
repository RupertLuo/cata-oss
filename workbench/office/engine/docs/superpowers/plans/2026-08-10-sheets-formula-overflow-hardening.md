# Sheets Formula Overflow Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reject local structural shifts that would create out-of-grid formula references and fail closed when canonical chart references cannot be transformed exactly.

**Architecture:** Enforce OOXML endpoint limits inside the existing `FORMULA_REFERENCE_PATTERN` → `transformFormulaCode` → `shiftReferenceToken` path, where local/bare qualification and literal/structured/external/3D exclusions are already decided. Because the in-memory structure engine does not transform `SheetVisual.chart.series` references, extend its existing coordinate-format safety gate to reject chart-bearing coordinate shifts before any cloned mutation can commit.

**Tech Stack:** TypeScript, Vitest, Cata Sheets in-memory workbook and command runtime.

## Global Constraints

- Formula cell endpoints and whole-row/whole-column endpoints must remain within zero-based row `0..1,048,575` and column `0..16,383` after a local shift.
- Overflow produces one deterministic error and transaction rollback preserves snapshot, revision, hash, dirty state, and image-resource checkpoint.
- Strings, defined names, structured references, external books, and 3D references are never treated as locally shifted A1 tokens.
- Canonical chart `valuesRef` and `categoriesRef` are not silently left stale by any insert/delete range, insert/delete dimension, or move-dimension command.
- Sheet rename and sheet move remain available with charts.
- Every changed compatibility-derived TypeScript/test file retains the exact continuous provenance sentence.

---

### Task 1: Formula endpoint bounds

**Files:**

- Modify: `apps/sheets/tests/formula-shift.test.ts`
- Modify: `apps/sheets/src/domain/formula-shift.ts`

**Interfaces:**

- The existing `shiftFormulaRefs(...)` throws `formula reference shift exceeds the OOXML grid` when any processed local cell, range, whole-row, or whole-column endpoint is negative or above the grid after shifting.

- [x] Add RED table tests for bare and absolute XFD/last-row cells, quoted and escaped sheet qualifiers, ranges, multiple references, whole columns, whole rows, and zero-row input in both axes.
- [x] Add safe tests proving unaffected edge references remain unchanged and strings, defined names, structured references, external books, and 3D qualifiers do not throw or rewrite.
- [x] Run `formula-shift.test.ts` and confirm only the overflow matrix fails because the current formatter emits XFE or row 1,048,577.
- [x] Add one endpoint assertion used by cell parts and whole-axis ranges after `shiftIndex`, then run the formula suite to GREEN.

### Task 2: Command rollback and chart fail-closed policy

**Files:**

- Modify: `apps/sheets/tests/cata-core-commands.test.ts`
- Modify: `apps/sheets/src/commands/cata-core-commands.ts`

**Interfaces:**

- Formula overflow propagates through `InMemoryWorkbookAdapter` and the command transaction rolls back.
- `assertCoordinateFormatShiftSafe(sheet)` rejects coordinate-changing structure commands when `sheet.visuals` is non-empty.

- [x] Add a RED command test with a legal formula cell referencing XFD1, insert a column, and assert deterministic `command_failed` plus unchanged snapshot/revision/hash/dirty/resource state and a subsequent legal command.
- [x] Add RED chart tests using ordinary and edge `valuesRef`/`categoriesRef` for insert/delete range, insert/delete dimension, and move dimension; assert no stale success and unchanged transaction state.
- [x] Add positive chart tests proving sheet rename and move do not use the coordinate-shift rejection gate.
- [x] Run the new command tests and confirm formula and chart shifts currently commit stale or overflow state.
- [x] Extend only the existing coordinate-format shift guard for charts, then run core and workbook transaction suites to GREEN.

### Task 3: Cumulative verification and commit

**Files:**

- Modify: `.superpowers/sdd/sheet-format-task-7-report.md`

**Interfaces:**

- Produces exact RED/GREEN and final gate evidence for reviewer handoff.

- [x] Run formula/domain/core/mixed focused tests.
- [x] Run full Sheets, Sheets and Kernel Host typechecks, changed-file ESLint/Prettier, `git diff --check`, and exact provenance scan.
- [x] Update the Task 7 report with parser coverage, chart policy, rollback evidence, and exact test counts.
- [x] Commit exactly as `fix(sheets): reject overflowing formula shifts` and verify clean status.

## Self-Review

- Spec coverage: Task 1 covers every parser-supported local reference class and non-misclassification boundary; Task 2 covers end-to-end rollback and chart canonical state; Task 3 covers requested gates and reporting.
- Placeholder scan: every step names the exact test, production path, expected failure, and verification command.
- Type consistency: the plan reuses `ShiftSpec`, `RefPart`, `StructuralOperation`, `WorksheetState`, and `SheetVisual` without introducing a parallel parser or state shape.
