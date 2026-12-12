# Spreadsheet Structure Persistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist all 13 SHEET-STRUCTURE public tool effects through the real `editor_sdk_compat.exe` → Kernel Host → XLSX save/close/reopen path without silently losing unrelated OOXML.

**Architecture:** `SheetsKernel` records successful structural mutation commands with their post-revision and passes the pending ordered mutations to the injected serializer. `XlsxGatewaySheetsSidecar` converts sheet topology, full-row/full-column, sizing, and visibility commands to the existing `SheetEditPlan` and `SheetStructuralOps` gateway contracts; rectangular range shifts and dimension moves are materialized as an exact final cell overlay after the native structural pass. The importer is extended so reopened snapshots expose sheet visibility and row/column metadata, and unsupported styled rectangular moves fail closed until style relocation is proven.

**Tech Stack:** TypeScript 5.9, Vitest 4, JSZip/PackageEditor XLSX OOXML gateway, PowerShell real-process E2E, C++ `editor_sdk_compat.exe` public MCP surface.

## Global Constraints

- Preserve the frozen `.260` public schemas and tool names.
- Never mark all 59 Spreadsheet tools verified from this 13-tool batch.
- Unsupported workbook constructs must return a deterministic error; never silently drop them.
- Preserve unrelated ZIP entries and existing cell style indexes.
- Use test-first RED → GREEN for every behavior change.
- Every new compatibility-derived file contains the provenance marker; the final report repeats it verbatim.

---

### Task 1: Import structural workbook metadata

**Files:**
- Modify: `apps/sheets/src/gateway/xlsx-gateway.ts`
- Test: `apps/sheets/tests/xlsx-gateway.test.ts`

**Interfaces:**
- Consumes: `readBasicWorkbook(buffer: Buffer)` and `WorkbookSnapshot`.
- Produces: reopened `WorksheetState.hidden`, `rowHeights`, `colWidths`, `hiddenRows`, and `hiddenColumns` from native OOXML.

- [ ] **Step 1: Write failing importer tests**

Add a fixture with `<sheet state="hidden">`, `<row r="2" ht="24" customHeight="1" hidden="1">`, and `<col min="2" max="3" width="18" customWidth="1" hidden="1"/>`; assert `readBasicWorkbook` returns `hidden: true`, row height `2: 24`, column widths `B/C: 18`, hidden row `2`, and hidden columns `B/C`.

- [ ] **Step 2: Verify RED**

Run `npm exec -- vitest run apps/sheets/tests/xlsx-gateway.test.ts` and confirm the new metadata assertions fail because the importer currently returns only names and cells.

- [ ] **Step 3: Implement minimal parsing**

Add helpers with these exact signatures and call them while building each worksheet snapshot:

```ts
function parseSheetHidden(sheetElement: string): boolean | undefined
function parseWorksheetDimensions(worksheetXml: string): Pick<
  WorksheetState,
  'rowHeights' | 'colWidths' | 'hiddenRows' | 'hiddenColumns'
>
```

Expand `<col min/max>` ranges into column labels, accept only finite positive widths/heights, and omit empty maps.

- [ ] **Step 4: Verify GREEN**

Run the focused gateway test and `npm run typecheck -w @genoffice/sheets`.

- [ ] **Step 5: Commit**

Commit with `feat(sheets): import structural worksheet metadata`.

### Task 2: Preserve ordered mutation context at the kernel boundary

**Files:**
- Modify: `apps/sheets/src/kernel/sheets-kernel.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/sheets-kernel.test.ts`

**Interfaces:**
- Produces:

```ts
export interface SheetsPendingMutation {
  readonly postRevision: number
  readonly tool: string
  readonly arguments: { readonly [key: string]: JsonValue }
}

save(
  sessionId: string,
  snapshot: WorkbookSnapshot,
  pendingMutations?: readonly SheetsPendingMutation[],
): Promise<Uint8Array>
```

- [ ] **Step 1: Write failing kernel tests**

Use a recording fake sidecar. Execute two structural mutations, save, and assert the sidecar receives both tools in revision order. Replay the first mutation command and assert it is not logged twice. Commit the save and assert subsequent saves no longer receive committed mutations.

- [ ] **Step 2: Verify RED**

Run `npm exec -- vitest run apps/sheets/tests/sheets-kernel.test.ts`; confirm the fake sidecar receives no mutation context.

- [ ] **Step 3: Implement minimal mutation log**

Capture `beforeSnapshot`, execute the mutation, and append only `outcome === 'success' && changed === true` results. Pass a cloned log to `sidecar.save`. On `commitStagedSave`, remove entries whose `postRevision <= staged.snapshot.revision`. Journal replays return before capture and therefore remain single-entry.

- [ ] **Step 4: Verify GREEN**

Run the focused kernel tests and Sheets typecheck.

- [ ] **Step 5: Commit**

Commit with `feat(sheets): retain structural save context`.

### Task 3: Persist sheet topology, full dimensions, sizes, and visibility

**Files:**
- Create: `apps/sheets/src/kernel/xlsx-structure-save-plan.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/xlsx-structure-save-plan.test.ts`
- Test: `apps/kernel-host/tests/sheets-filesystem-kernel.test.ts`

**Interfaces:**
- Consumes: the mutation log plus pre-save and target snapshots.
- Produces:

```ts
export interface KernelStructureSavePlan {
  readonly sheetPlan?: SheetEditPlan
  readonly structuralOps: readonly SheetStructuralOps[]
  readonly requiresCellOverlay: boolean
}

export function buildKernelStructureSavePlan(
  before: WorkbookSnapshot,
  after: WorkbookSnapshot,
  mutations: readonly SheetsPendingMutation[],
): KernelStructureSavePlan
```

- [ ] **Step 1: Write failing planner tests**

Cover `sheet_add_sheet`, `sheet_copy_sheet`, `sheet_delete_sheet`, `sheet_rename_sheet`, `sheet_move_sheet`, `sheet_set_sheet_visible`, row/column `sheet_insert_dimension`, row/column `sheet_delete_dimension`, `sheet_set_dimension_size`, and `sheet_set_dimension_visible`. Assert exact `SheetEditPlan` order/source names and zero-based `StructuralOp` indexes.

- [ ] **Step 2: Verify RED**

Run the new test and confirm the planner module is missing.

- [ ] **Step 3: Implement the planner**

Derive sheet topology from stable sheet IDs in `before/after`; use mutation arguments only for duplicate source and ordered dimension operations. Convert pixel row sizes to the snapshot's point values only once; emitted row sizes use points and column sizes use character widths. Reject unknown tools in the SHEET-STRUCTURE mutation set.

- [ ] **Step 4: Wire the gateway sidecar**

Call `applyCellEditsToXlsx` with the planned structural operations and sheet plan. Re-import the intermediate buffer, compute final-name-based cell differences, and apply a second style-preserving cell overlay so cell commands accumulated around structural commands reach the exact target snapshot.

- [ ] **Step 5: Add filesystem save/reopen tests**

Through `KernelRegistry`, perform sheet add/rename/reorder/hide plus row/column insert/delete/size/hide, checkpoint, close, reopen, and assert queries plus native `workbook.xml`/worksheet attributes.

- [ ] **Step 6: Verify GREEN**

Run planner, filesystem, full Sheets tests, and both affected typechecks.

- [ ] **Step 7: Commit**

Commit with `feat(sheets): persist workbook structure edits`.

### Task 4: Persist rectangular range shifts and dimension moves

**Files:**
- Modify: `apps/sheets/src/kernel/xlsx-structure-save-plan.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

**Interfaces:**
- `requiresCellOverlay` is true for `sheet_insert_range`, `sheet_delete_range`, and `sheet_move_dimension`.

- [ ] **Step 1: Write failing round-trip tests**

For row- and column-axis rectangular insert/delete plus row- and column-dimension moves, seed sparse cells, execute the public command, save/reopen, and assert the exact final address/value map. Add a styled-source case and require a deterministic `sheets_serialize_failed` error until source style relocation is implemented.

- [ ] **Step 2: Verify RED**

Run the focused sidecar tests; confirm saves currently reject all non-cell snapshot changes.

- [ ] **Step 3: Implement exact overlay behavior**

After the supported structural pass, diff intermediate and target cells by final sheet name. Clear cells absent from the target and write target cells with `patchCellKeepingStyle`. Before materializing a range/move overlay, inspect affected source/destination cells; if a style index would move to a different address, throw `styled rectangular structure changes are not yet supported` rather than retaining the wrong destination style.

- [ ] **Step 4: Verify GREEN**

Run focused tests and the full Sheets suite.

- [ ] **Step 5: Commit**

Commit with `feat(sheets): persist range and dimension moves`.

### Task 5: Real executable verification for all 13 tools

**Files:**
- Create in compat repository: `scripts/sheet_structure_e2e.ps1`
- Create in compat repository: `docs/compatibility/sheet-structure-verification.md`

**Interfaces:**
- Uses only public `tools/call` requests against `editor_sdk_compat.exe`.
- Produces two saved XLSX artifacts and a tool-by-tool evidence table without promoting the 59-tool suite.

- [ ] **Step 1: Write the real-process script with assertions**

Create a workbook, seed cells/formulas, exercise each of the 13 tools in isolated or non-conflicting scenarios, save/checkpoint/close/reopen, query exact results, and inspect native sheet order/state, row/column attributes, shifted addresses, formulas, and package validity. Compare unrelated template entries after decompression.

- [ ] **Step 2: Run and diagnose RED**

Run against the Debug executable and current Cata tree. Any public contract, coordinate, or persistence mismatch becomes a focused failing regression before implementation changes.

- [ ] **Step 3: Reach GREEN and record evidence**

Run the script into `artifacts/editor-sdk-compat-sheet-structure-reviewed-20260810`. Record exactly which tools have public-process evidence and which styled range edge remains gated.

- [ ] **Step 4: Full verification**

Run Kernel Host typecheck/tests, Sheets typecheck/full tests including Rust, C++ `scripts/test.ps1`, both Spreadsheet E2Es, `git diff --check`, and read-only code review.

- [ ] **Step 5: Commit**

Commit Cata changes and compat script/report separately. Do not merge branches without explicit user direction.

## Self-Review

- Spec coverage: all 13 SHEET-STRUCTURE tools map to Tasks 3-5; reopen metadata is Task 1; ordered semantics and replay are Task 2; unsupported styled rectangular moves fail closed in Task 4.
- Placeholder scan: no TBD/TODO/unspecified implementation steps remain.
- Type consistency: `SheetsPendingMutation`, `KernelStructureSavePlan`, `SheetEditPlan`, and `SheetStructuralOps` names match existing gateway types or are introduced before use.
- Scope boundary: this plan does not implement SHEET-FORMAT, chart, conditional-format, pivot, or revision batches and does not promote the 59-tool matrix.
