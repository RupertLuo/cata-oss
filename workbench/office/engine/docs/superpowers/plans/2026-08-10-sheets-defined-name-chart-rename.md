# Sheets Defined-Name Lexing and Chart Rename Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share one Unicode-aware defined-name token contract between XLSX validation and formula reference recognition, and synchronize canonical chart series references during sheet rename.

**Architecture:** Introduce a small domain lexical module that owns defined-name start/continuation classes and full-name validity; consume it from the XLSX defined-name writer and from the capture-compatible formula reference boundary. Reuse the existing `renameRefSheet` chart helper inside `applySheetRename` so target and cross-sheet canonical chart series follow the renamed sheet while sheet movement remains byte-identical.

**Tech Stack:** TypeScript, Vitest, Cata Sheets domain model, XLSX gateway and command runtime.

## Global Constraints

- Defined names start with a Unicode letter, `_`, or `\`; continuation permits Unicode letters, marks, numbers, `_`, `.`, and `\`.
- A complete defined name cannot be A1-like, R1C1-like, `true`, `false`, or reserved `_xlnm`.
- Formula boundaries must protect Unicode L/M/N plus `.` and `\` continuation without suppressing real `#` spill, `@` intersection, qualified refs, or A1 refs.
- Strings, structured refs, external books, 3D refs, and `#REF!` stay unchanged.
- Sheet rename updates chart `valuesRef` and `categoriesRef` on the renamed sheet and on other sheets; unrelated refs remain byte-identical, and move-sheet never rewrites refs.
- Rejected operations preserve snapshot, revision, hash, dirty state, and image resources; successful rename/move leave image resources untouched.
- Every changed compatibility-derived TypeScript/test file retains the exact continuous provenance sentence.

---

### Task 1: Shared defined-name lexical contract

**Files:**

- Create: `apps/sheets/src/domain/defined-name-lexical.ts`
- Modify: `apps/sheets/src/gateway/xlsx-defined-names.ts`
- Modify: `apps/sheets/src/domain/formula-sheet-reference.ts`
- Modify: `apps/sheets/tests/xlsx-defined-names.test.ts`
- Create: `apps/sheets/tests/formula-sheet-reference.test.ts`
- Modify: `apps/sheets/tests/formula-shift.test.ts`
- Modify: `apps/sheets/tests/cata-core-commands.test.ts`

**Interfaces:**

- Produces shared `DEFINED_NAME_CONTINUATION_CLASS_SOURCE` and `isValidDefinedName(name): boolean`.
- `FORMULA_REFERENCE_PATTERN` retains the existing `lead`, `qualifier`, `token` captures while using the shared continuation class at both token boundaries.

- [x] Add RED validator/parser/shift tests for `XFD1.Name`, `XFD1\Name`, `XFD1总计`, `XFD1.总计`, and `XFD1Δ`; parser finds zero refs and shift is byte-identical with `changed:false`.
- [x] Add command RED proving a B-column insertion succeeds at revision 1 with `=XFD1.Name` unchanged and the image-resource store untouched.
- [x] Add positive parser/shift checks for `#` spill, `@` intersection, bare/absolute/range/multiple/whole-axis refs, non-edge qualified ranges, and all existing excluded syntax.
- [x] Run defined-name, formula reference, formula shift, and command tests; confirm failures are caused by prefix A1 capture and Unicode-name rejection.
- [x] Implement the shared lexical module, replace the gateway-local validator, and rebuild formula lead/tail boundaries from the shared continuation class.
- [x] Run the same tests to GREEN.

### Task 2: Canonical chart references during rename

**Files:**

- Modify: `apps/sheets/src/domain/in-memory-workbook.ts`
- Modify: `apps/sheets/tests/workbook-transactions.test.ts`
- Modify: `apps/sheets/tests/cata-core-commands.test.ts`

**Interfaces:**

- `applySheetRename(snapshot, sheetId, newName)` maps every chart series through the exported `renameRefSheet(ref, oldName, newName)` helper.

- [x] Add RED adapter tests with target-sheet and cross-sheet chart `valuesRef`/`categoriesRef`, an unrelated reference, and an escaped apostrophe in the new name.
- [x] Add command RED proving rename advances revision once, updates exact refs, leaves resources untouched, and a duplicate-name rejection rolls back; then prove move-sheet advances revision without changing any refs.
- [x] Run adapter and core tests and confirm chart refs remain stale after rename.
- [x] Implement the minimal visual-series mapping inside `applySheetRename` and rerun both tests to GREEN.

### Task 3: Cumulative verification and commit

**Files:**

- Modify: `.superpowers/sdd/sheet-format-task-7-report.md`

**Interfaces:**

- Produces exact RED/GREEN evidence and the final gate handoff.

- [x] Run focused parser/formula/domain/core/mixed tests.
- [x] Run full Sheets, Kernel Host non-Docs tests, Sheets and Kernel Host typechecks, Rust native test/release, changed-file ESLint/Prettier, `git diff --check`, and exact provenance scan.
- [x] Update the Task 7 report with lexical, chart rename, rollback/resource, and gate evidence.
- [x] Commit the cumulative fix and verify clean status.

### Task 4: Explicit format no-op result contract

**Files:**

- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/tests/cata-format-commands.test.ts`
- Modify: `apps/sheets/tests/sheets-kernel.test.ts`

**Interfaces:**

- Every successful semantic no-op from the 14 format-tool command plane includes `result.changed:false`, preserves any tool-specific result fields, and allocates no version or revision.

- [x] Add RED runtime and real `SheetsKernel` regressions for a repeated `sheet_set_cell_style`, plus the shared no-op matrix.
- [x] Change only the Cata `noChange` result builder to merge the explicit `changed:false` field.
- [x] Rerun focused, full Sheets, Kernel Host, typecheck, Rust, formatting, provenance, and diff gates.

## Self-Review

- Spec coverage: Task 1 covers I1 shared lexing and non-misclassification; Task 2 covers I2 target/cross-sheet chart refs plus rename/move transaction behavior; Task 3 covers every requested gate.
- Placeholder scan: every behavior, file, error mode, and verification command is explicit.
- Type consistency: the plan reuses `FormulaReferenceMatch`, `WorksheetState`, `SheetVisual`, `WorkbookSnapshot`, and `SheetImageResourceStore` from the existing paths.
