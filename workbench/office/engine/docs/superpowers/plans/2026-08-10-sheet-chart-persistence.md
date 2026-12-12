# SHEET-CHART Cata Compatibility Implementation Plan

> **For implementation:** REQUIRED SKILLS: use `superpowers:test-driven-development` task by task and `superpowers:verification-before-completion` before every completion claim. Use `superpowers:systematic-debugging` for any unexpected failure.

**Goal:** Implement and persist `sheet_add_chart`, `sheet_get_charts`, `sheet_update_chart`, and `sheet_delete_chart` through the real `editor_sdk_compat.exe` → Cata Sheets kernel → XLSX save/close/reopen path, matching the frozen Cata `.260` schema and preserving unrelated OOXML.

**Architecture:** Add a Cata-specific command adapter over one extended canonical Cata chart visual. First complete the independent domain/type, OOXML import/write, and C++ forwarding systems; then connect them through the snapshot sidecar and real executable. Public chart identity is persisted separately from internal package locators. Queries read canonical state; mutations change canonical state atomically; the XLSX gateway computes native chart add/edit/delete plans from imported-versus-target snapshots.

**Tech stack:** TypeScript 5.9, Zod, Vitest 4, Rust `roxmltree`/ZIP sidecar, XLSX DrawingML/ChartML OOXML, C++20, CMake/CTest, PowerShell real-process E2E.

## Global constraints

- The frozen `resources/editor_sdk.tools.v0.0.0.260.json` catalog is the JSON-Schema authority. Its chart type is a JSON string; accept documented camel-case names and decimal enum values encoded as strings.
- Implement exactly the four SHEET-CHART tools in this batch. Do not claim SHEET-CF, all 59 Spreadsheet tools, all 193 tools, or original differential parity.
- All compatibility-derived source and evidence files carry the exact provenance marker at the end of this plan.
- Use RED → GREEN → REFACTOR. Before writing production code for each task, run its focused failing test and record the expected failure reason.
- A semantic no-op returns `changed:false`, creates no revision/journal envelope, and leaves the state hash unchanged.
- Never report success for a renderer-only or memory-only chart. Every mutation must survive save, close, reopen, and query.
- Preserve unrelated ZIP entries, chart extension XML, embedded workbook links, styles/color parts, drawings, images, shapes, relationships, and content types.
- Invalid range/type/options, duplicate or ambiguous IDs, unsafe imported topology, unsupported anchors, hidden sources, and unsafe mixed history fail atomically.
- Implement every `.260` chart type not explicitly rejected by the schema. An in-scope type may have family-specific cardinality constraints, but may not silently degrade to another type.
- The 22 explicitly rejected types remain deterministic argument/domain errors:
  `clusteredBar3D`, `surface`, `surface3D`, `boxWhisker`, `column3D`, `funnel`,
  `paretoLine`, `regionMap`, `sunburst`, `treemap`, `waterfall`, `stackedBar3D`,
  `percentStackedBar3D`, `stackedColumn3D`, `percentStackedColumn3D`,
  `stackedArea3D`, `percentStackedArea3D`, `histogram`, `bubble3D`,
  `wireframeSurface`, `wireframeSurface3D`, and
  `stackedAreaAndClusteredColumnCombo`.
- Do not add a Microsoft Office automation dependency.

---

### Task 1: Freeze the public chart contract and RED command plane

**Files:**
- Create: `apps/sheets/src/commands/cata-chart-commands.ts`
- Modify: `apps/sheets/src/commands/cata-core-commands.ts`
- Create: `apps/sheets/tests/cata-chart-commands.test.ts`
- Modify: `apps/sheets/tests/cata-core-commands.test.ts`

**Interface:**
- Register `sheet_get_charts` as a query.
- Register add/update/delete as mutations.
- Validate required field shape and zero-based inclusive ranges in Cata while continuing to accept unknown extra properties because the frozen schemas do not set `additionalProperties:false`.
- Keep semantic chart validation in the new module, not in the generic core-command file.

- [ ] **Step 1: Write failing registration tests**

  Assert the registered Cata sheet set grows by exactly four names, has one new query and three new mutations, and still rejects an unknown `sheet_chart_*` name.

- [ ] **Step 2: Write failing schema-mirror tests**

  Add the smallest valid request for all four tools. Cover missing required fields, wrong scalar/object types, inverted/out-of-grid ranges, partial update range objects, negative location values, empty IDs, accepted extra properties, and optional `file_id` passthrough.

- [ ] **Step 3: Verify RED**

  Run:

  `npm exec -- vitest run apps/sheets/tests/cata-chart-commands.test.ts apps/sheets/tests/cata-core-commands.test.ts`

  Confirm all four tools are unknown and no placeholder handler returns success.

- [ ] **Step 4: Register fail-closed handlers**

  Add exhaustive registration and validation. Until later tasks supply semantic operations, valid calls must raise a deterministic `SHEET_CHART_NOT_IMPLEMENTED` diagnostic rather than mutate or return synthetic data.

- [ ] **Step 5: Verify and commit**

  Run the focused tests and `npm run typecheck -w @genoffice/sheets`. Commit: `feat(sheets): register Cata chart commands`.

### Task 2: Define the canonical chart type and option model

**Files:**
- Create: `apps/sheets/src/domain/cata-chart-types.ts`
- Modify: `apps/sheets/src/domain/chart-visual.ts`
- Modify: `apps/sheets/src/domain/workbook.types.ts`
- Modify: `apps/sheets/src/shared/desktop-api.ts`
- Modify: `apps/sheets/src/preload/index.ts`
- Test: `apps/sheets/tests/chart-state-edit.test.ts`
- Test: `apps/sheets/tests/visual-schema.test.ts`
- Create: `apps/sheets/tests/cata-chart-types.test.ts`

**Interface:**
- Preserve existing renderer fields while adding a lossless typed descriptor for Cata chart family, subtype, grouping, dimensionality, markers/smoothing, and combo axis topology.
- Add presence-aware option state for chart space, plot area, title, legend, axes, labels, series, data points, and trendlines.
- Extend anchors with `kind: oneCell|twoCell|absolute` and optional width/height EMU extents without breaking existing two-cell consumers.
- Keep package locators (`chartPath`, `drawingPath`, `drawingIndex`, relationship target) in optional persistence metadata, separate from public `drawingId`.

- [ ] **Step 1: Write failing exhaustive mapping tests**

  Build a table of all 62 documented names/numbers. Assert the exact 22 rejected types; every remaining entry round-trips name → descriptor → public name without alias collision. Cover case-insensitive option enums and invalid numeric strings.

- [ ] **Step 2: Write failing model/schema tests**

  Assert one/two/absolute anchors parse without losing native coordinates, optional fields remain absent, empty/transparent fills remain distinguishable from omission, and unknown imported option fragments can be retained as opaque persistence metadata.

- [ ] **Step 3: Implement minimal immutable types and converters**

  Centralize type lookup, color normalization, enum normalization, pixel↔EMU checked conversion, and presence-aware option helpers. Do not add OOXML serialization here.

- [ ] **Step 4: Preserve current renderer behavior**

  Adapt existing chart renderer helpers to the extended model. Run current chart-state, pivot-chart, visual schema, and Univer synchronization tests to prove no regression.

- [ ] **Step 5: Verify and commit**

  Run focused tests and Sheets typecheck. Commit: `refactor(sheets): extend canonical chart model`.

### Task 3: Build stable chart identity and lossless Rust import

**Files:**
- Modify: `apps/sheets/native/xlsx-engine/src/visuals.rs`
- Modify: `apps/sheets/src/shared/desktop-api.ts`
- Modify: `apps/sheets/src/preload/index.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: Rust tests colocated in `apps/sheets/native/xlsx-engine/src/visuals.rs`
- Test: `apps/sheets/tests/xlsx-gateway.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

**Interface:**
- Imported chart `drawingId` is non-empty `xdr:cNvPr/@name` when available.
- Missing names receive a deterministic fallback based on sheet ID, drawing path, anchor index, and relationship target.
- Public ID is not the current load-order `visual-N` locator.
- Parse anchor kind/extents and field presence for every option the writer can safely round-trip.

- [ ] **Step 1: Write failing Rust identity tests**

  Fixture cases: named chart, XML-escaped Unicode name, missing name, duplicate names, one-cell/two-cell/absolute anchors, interleaved image/shape anchors, and reordered sheets. Assert deterministic IDs and unchanged drawing indexes.

- [ ] **Step 2: Write failing chart metadata tests**

  Cover every supported plot element, bar direction/grouping, markers/smoothing, stock and combo topology, title/legend/axis/label presence, series/data references, point colors, trendlines, chart-space/plot-area style, and unknown `extLst` retention metadata.

- [ ] **Step 3: Extend Rust DTOs and TS parsing**

  Parse names and native locators independently. Do not synthesize optional style defaults. Flag duplicate names in sheet-level import metadata so mutations can reject ambiguity while queries still enumerate each chart.

- [ ] **Step 4: Verify reopen stability**

  Reopen the same fixture twice and a semantically identical package with reordered ZIP entries. Assert public IDs, types, references, options presence, and anchors are stable.

- [ ] **Step 5: Verify and commit**

  Run `npm run native:test -w @genoffice/sheets`, the focused TS suites, and Sheets typecheck. Commit: `feat(sheets): import stable chart identity and metadata`.

### Task 4: Implement pure data-range and series construction

**Files:**
- Create: `apps/sheets/src/domain/cata-chart-series.ts`
- Modify: `apps/sheets/src/domain/chart-visual.ts`
- Test: `apps/sheets/tests/cata-chart-series.test.ts`

**Interface:**
- Consume canonical sheet values and an inclusive 0-based range.
- Produce explicit business series, source references, caches, inferred flags, and a family validation result.
- Reject hidden source rows/columns and numeric-looking plain strings in value vectors.

- [ ] **Step 1: Write failing ordinary-family tests**

  Cover explicit and inferred header/category flags, rows-versus-columns orientation, quoted worksheet names, formulas with numeric cached values, blanks, booleans, errors, sparse areas, and the 2,000-cell safety boundary or the final documented replacement bound.

- [ ] **Step 2: Write failing family tests**

  Cover single-series pie/doughnut, 3/4/4/5-series stock layouts, scatter X/Y pairing, bubble X/Y/size grouping, radar, marker/smooth variants, and combo per-series type/axis assignment.

- [ ] **Step 3: Implement one deterministic builder**

  Store inferred flag decisions on the chart so `get` and later update do not reinterpret the source. Build formula references and caches together. Return structured domain errors without partially changing the snapshot.

- [ ] **Step 4: Verify and commit**

  Run the new suite plus chart-state tests and typecheck. Commit: `feat(sheets): build Cata chart series`.

### Task 5: Implement canonical add/get command semantics

**Files:**
- Modify: `apps/sheets/src/commands/cata-chart-commands.ts`
- Modify: `apps/sheets/src/domain/in-memory-workbook.ts`
- Modify: `apps/sheets/src/domain/chart-visual.ts`
- Test: `apps/sheets/tests/cata-chart-commands.test.ts`
- Test: `apps/sheets/tests/cata-chart-series.test.ts`

**Interface:**
- `sheet_add_chart` creates a canonical visual with caller ID, normalized type, resolved series, exact source range, options, and a one-cell anchor.
- Default location is two columns right of the data range, zero offsets, 480×288 pixels.
- `sheet_get_charts` returns canonical chart entries only and omits absent options and two-cell dimensions.

- [ ] **Step 1: Write failing add tests**

  Cover valid minimal/default add, full location, Unicode ID/title, duplicate ID, hidden sources, invalid family cardinality, every rejected type, representative allowed types, and add followed by identical/changed IDs.

- [ ] **Step 2: Write failing query tests**

  Cover empty sheet, multiple charts, imported plus session charts, `SheetID$A1:B2`, one-cell width/height, two-cell omission, options presence, duplicate imported names, and query purity/no revision.

- [ ] **Step 3: Implement atomic commands**

  Build a cloned canonical visual first, then append it once validation succeeds. Query maps canonical state without mutating or normalizing it in place. Return the existing Cata mutation receipt shape; do not claim a Cata-exact result body because the catalog has no output schemas.

- [ ] **Step 4: Lock no-op/revision behavior**

  Add attempts are never no-ops because duplicate IDs fail. Queries create no revision. Verify failure rollback preserves snapshot/state hash.

- [ ] **Step 5: Verify and commit**

  Run focused commands, core commands, runtime revision tests, and typecheck. Commit: `feat(sheets): add and query worksheet charts`.

### Task 6: Extend native OOXML chart creation independently

**Files:**
- Modify: `apps/sheets/src/gateway/xlsx-drawing-add.ts`
- Create or modify: `apps/sheets/src/gateway/xlsx-chart-build.ts`
- Modify: `apps/sheets/src/shared/desktop-api.ts`
- Test: `apps/sheets/tests/xlsx-drawing-add.chart-types.test.ts`
- Test: `apps/sheets/tests/visual-add-edit.test.ts`
- Create: `apps/sheets/tests/xlsx-chart-build.test.ts`

**Interface:**
- Serialize every allowed `.260` descriptor without degrading its family/subtype.
- Write caller ID to `xdr:cNvPr/@name`.
- Added Cata charts use `xdr:oneCellAnchor` with `xdr:ext` width/height.
- Emit source formulas and caches together.

- [ ] **Step 1: Write failing package tests**

  For each allowed chart type, assert the exact plot nodes, grouping/barDir/marker/smooth/3-D nodes, series topology, axes and secondary axes, stock/bubble/scatter structure, and relationship/content-type graph. Assert all 22 rejected types never reach the serializer.

- [ ] **Step 2: Write failing style-option tests**

  Cover chartSpace/plotArea fill/border, rounded corners, style 1–48, title, legend, axes, scale/orientation/units, gridlines, data labels, text style, series colors/types/axes, trendlines, and pie/doughnut data points.

- [ ] **Step 3: Refactor the builder by family**

  Keep namespace-safe XML construction and existing package allocation checks. Use small family builders sharing series/cache/style helpers. Escape all text/attributes and retain bounded integer/float validation at the boundary.

- [ ] **Step 4: Verify package validity**

  Reparse every emitted XML part, assert all relationship targets exist, content-type registrations are unique, shape IDs do not collide, and sibling visuals remain unchanged.

- [ ] **Step 5: Verify and commit**

  Run drawing/chart/add-edit suites, `git diff --check`, and typecheck. Commit: `feat(sheets): write Cata chart OOXML`.

### Task 7: Implement presence-aware chart update and surgical OOXML patching

**Files:**
- Modify: `apps/sheets/src/commands/cata-chart-commands.ts`
- Modify: `apps/sheets/src/domain/chart-visual.ts`
- Modify: `apps/sheets/src/gateway/xlsx-chart.ts`
- Modify: `apps/sheets/src/gateway/xlsx-drawing-edit.ts`
- Test: `apps/sheets/tests/cata-chart-commands.test.ts`
- Test: `apps/sheets/tests/chart-state-edit.test.ts`
- Test: `apps/sheets/tests/xlsx-chart.test.ts`
- Test: `apps/sheets/tests/visual-add-edit.test.ts`

**Interface:**
- Update is a nested patch; omitted values remain bit-for-bit/canonically unchanged.
- `dataPoints` is whole-array replacement.
- `data_range` or orientation changes rebuild references and caches atomically.
- Location patches preserve anchor kind where possible; size changes on safe two-cell anchors compute extent then convert to one-cell.

- [ ] **Step 1: Write failing pure patch tests**

  Cover one field from every option group, nested partial objects, explicit false/empty transparent fill, series prefix patching, family-specific ignored/invalid extra series, label precedence, trendline replacement, type conversion, source change, and empty patch rejection.

- [ ] **Step 2: Write failing anchor update tests**

  Cover partial origin/offset/size patches on one-cell, position-only two-cell patch, safe two-cell→one-cell sizing, unavailable row/column metrics, absolute anchor, negative/overflow values, and identical patches returning `changed:false`.

- [ ] **Step 3: Extend canonical patch merge**

  Compute a complete candidate chart before replacing the visual. Re-run family validation after type/source/series changes. Preserve opaque imported metadata separately from interpreted option fields.

- [ ] **Step 4: Extend surgical ChartML patches**

  Patch requested nodes only. Preserve unknown siblings, `extLst`, external-data relationships, colors/style parts, and omitted attributes. When safe topology conversion is impossible, throw before package writes are committed.

- [ ] **Step 5: Verify and commit**

  Run all focused command/state/chart/drawing suites and typecheck. Commit: `feat(sheets): update worksheet charts safely`.

### Task 8: Implement canonical and OOXML chart deletion

**Files:**
- Modify: `apps/sheets/src/commands/cata-chart-commands.ts`
- Modify: `apps/sheets/src/gateway/xlsx-drawing-edit.ts`
- Test: `apps/sheets/tests/cata-chart-commands.test.ts`
- Test: `apps/sheets/tests/visual-add-edit.test.ts`
- Test: `apps/sheets/tests/xlsx-save-edits.test.ts`

**Interface:**
- Unknown/ambiguous public ID fails.
- Existing-file charts use native locators; session-added charts are removed from target canonical state before serialization.
- Cascade removal deletes only unreferenced chart graph parts.

- [ ] **Step 1: Write failing command tests**

  Cover delete existing, delete session-added before first save, delete then get, unknown ID, duplicate imported ID, wrong sheet, and rollback on failure.

- [ ] **Step 2: Write failing package graph tests**

  Cover two charts in one drawing, chart plus image/shape, reused relationship rejection, chart-local rels, content-type override, styles/colors parts, empty drawing, and malformed/unsafe targets.

- [ ] **Step 3: Implement minimal deletion**

  Remove canonical state first in the mutation transaction. On save, remove anchor, relationship, chart part, chart rels, and chart content-type override only when unreferenced. Preserve siblings and accept a valid empty drawing part.

- [ ] **Step 4: Verify and commit**

  Run focused command/drawing/save suites and typecheck. Commit: `feat(sheets): delete worksheet charts safely`.

### Task 9: Connect canonical chart diffs to the sidecar save pipeline

**Files:**
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Modify: `apps/sheets/src/kernel/xlsx-structure-save-plan.ts`
- Modify: `apps/sheets/src/kernel/sheets-revision-codec.ts` if snapshot validation requires it
- Modify: `apps/sheets/src/main/workbook-save-transaction.ts` only if the existing save request cannot carry the plan
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Test: `apps/sheets/tests/xlsx-structure-save-plan.test.ts`
- Test: `apps/sheets/tests/xlsx-streaming-save.test.ts`
- Test: `apps/sheets/tests/save-two-phase-state.test.ts`

**Interface:**
- Replace the blanket “visual changes unsupported” rejection with an exact chart planner.
- Diff imported intermediate versus target canonical state by internal persistence identity, not display order.
- Produce additions, chart edits, anchor edits, and removals in safe order.

- [ ] **Step 1: Write failing add/update/delete round-trip tests**

  Execute each public mutation on an imported snapshot, save through the sidecar, reopen, and compare canonical ID/type/range/options/anchor state. Include two sequential saves and add→update→delete before one save.

- [ ] **Step 2: Implement an exact chart save plan**

  Preflight the whole diff before writing. Apply existing-file chart and anchor edits before removals/additions so drawing indexes still reference imported document order. Add new parts last. Reopen the candidate and compare semantic chart state before replacing the original file.

- [ ] **Step 3: Preserve atomic recovery**

  Inject failures at chart XML, drawing relationship, content type, reopen verification, and file replacement stages. Assert original bytes/session snapshot remain reusable and no partial candidate becomes authoritative.

- [ ] **Step 4: Verify and commit**

  Run sidecar/structure/streaming/two-phase suites, native tests, and typecheck. Commit: `feat(sheets): persist canonical chart changes`.

### Task 10: Prove mixed chart/cell/format/structure histories

**Files:**
- Modify: `apps/sheets/src/kernel/xlsx-structure-save-plan.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Modify: `apps/sheets/src/domain/sheet-sort-range.ts` if chart anchors/source ranges need supported transforms
- Test: `apps/sheets/tests/xlsx-structure-save-plan.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Test: `apps/sheets/tests/cata-chart-commands.test.ts`

- [ ] **Step 1: Write the RED interleaving matrix**

  Cover chart with cell value/style edits, insert/delete/move rows/columns, insert/delete ranges, sort, rename/copy/delete sheet, filter/hidden changes, and chart delete in the same save. Test both chart-first and structure-first order.

- [ ] **Step 2: Implement proven transforms**

  Transform source references and anchors exactly once in final coordinates. Rename formula sheet references with apostrophe escaping and case-insensitive matching. Sheet deletion fails while a surviving chart references it; deleting the chart in the same atomic target permits deletion. Reject every unproven absolute anchor or opaque external-reference transform.

- [ ] **Step 3: Assert preservation**

  Compare unrelated chart/drawing parts and ZIP entries before/after. Verify formats, filters, validations, images, and frozen panes continue to round-trip with chart changes.

- [ ] **Step 4: Cumulative Cata verification and commit**

  Run full Sheets tests, office-runtime tests, native tests/release build, typecheck, lint, formatting check, provenance scan, and `git diff --check`. Fix every Critical/Important review finding. Commit: `fix(sheets): harden mixed chart persistence`.

### Task 11: Expose the four tools in the C++ compatibility layer

**Files in the `editor-sdk-compat` integration worktree:**
- Modify: `src/handlers/sheet_handlers.cpp`
- Modify: `tests/test_sheet_handlers.cpp`
- Modify: `tests/test_catalog.cpp`
- Modify: `tests/test_mcp_tools_call.cpp`

- [ ] **Step 1: Write failing descriptor tests**

  Assert the descriptor array grows from 45 to 49 entries in exact stable order; `sheet_get_charts` is a query and the other three are mutations. Replace the existing assertion that `sheet_add_chart` remains unclaimed.

- [ ] **Step 2: Write forwarding and normalization tests**

  Use frozen-schema-valid minimal/full inputs. Assert unchanged forwarding, schema rejection before dispatch, query metadata rejection, changed mutation envelope validation, valid no-op acceptance for identical update, and strict failure normalization.

- [ ] **Step 3: Verify RED**

  Build/run the focused `sheet_handlers`, `catalog`, and `mcp_tools_call` tests; confirm the descriptors are absent.

- [ ] **Step 4: Add only descriptors**

  Reuse the existing generic query/mutation dispatch and result normalizers. Add no chart semantics or synthetic result bodies to C++.

- [ ] **Step 5: Verify and commit**

  Build Debug, run focused tests and full CTest. Commit: `feat: expose spreadsheet chart tools`.

### Task 12: Build the real-executable SHEET-CHART harness

**Files in compat repository:**
- Create: `scripts/sheet_chart_e2e.ps1`
- Create: `scripts/tests/test_sheet_chart_e2e_contract.py`
- Create after evidence: `docs/compatibility/sheet-chart-verification.md`
- Modify after evidence only: `docs/compatibility/cata-193-tool-coverage.json`
- Regenerate after evidence only: `docs/compatibility/cata-193-tool-coverage.md`

- [ ] **Step 1: Write static harness-contract tests**

  Require real executable startup, public `/mcp` JSON-RPC calls, all four exact names, save/close/reopen, query assertions, package inspection, artifact hashing, nonzero exit on failure, and no internal test-only route.

- [ ] **Step 2: Write the real process scenario**

  Create/open an XLSX, seed multilingual/numeric/formula data, add charts, query, update title/type/source/options/location, save, close, reopen/query, delete, save, close, reopen/query. Include legitimate update no-op, duplicate/unknown IDs, hidden-source rejection, one/two-cell imported anchors, and interleaved cell/format/structure operations.

- [ ] **Step 3: Cover representative families visibly**

  Generate at least column, line, pie/doughnut, scatter, stock, and combo charts. The exhaustive type matrix is package/reopen-tested; representative families also receive rendered visual evidence.

- [ ] **Step 4: Inspect OOXML precisely**

  Assert stable `cNvPr` names, one-cell extents, source formulas/caches, plot nodes, axes, labels, styles, drawing/chart relationships, content types, sibling preservation, and complete delete cascade. Validate every relationship target and reopen through the real executable.

- [ ] **Step 5: Run RED and convert mismatches to focused tests**

  Run against the current Debug executable. Any mismatch becomes a regression test in its owning subsystem; do not weaken the E2E assertion.

### Task 13: Final evidence, coverage promotion, and review

**Repositories:** Cata integration worktree and compat worktree.

- [ ] **Step 1: Produce reviewed artifacts**

  Store only the final native and overlay XLSX plus required rendered images under a new `artifacts/editor-sdk-compat-sheet-chart-reviewed-20260810` directory. Record byte lengths, SHA-256 hashes, and exact Cata/compat commits.

- [ ] **Step 2: Run fresh full gates**

  Cata:

  - `npm exec -- vitest run apps/sheets/tests`
  - `npm run test -w @genoffice/office-runtime`
  - `npm run native:test -w @genoffice/sheets`
  - `npm run native:build -w @genoffice/sheets`
  - `npm run typecheck -w @genoffice/sheets`
  - repository lint/format/provenance and `git diff --check`

  Compat:

  - `powershell -ExecutionPolicy Bypass -File scripts/test.ps1 -Configuration Debug`
  - full `ctest --test-dir build -C Debug --output-on-failure`
  - Python static harness-contract tests
  - PowerShell AST parse for `sheet_chart_e2e.ps1`
  - real `sheet_chart_e2e.ps1` against `build\Debug\editor_sdk_compat.exe`
  - existing structure and format real-process regression harnesses

- [ ] **Step 3: Self-review the complete diff**

  Review from the pre-chart base for data loss, schema drift, unsupported overclaims, ID ambiguity, wrong relationship cleanup, optional-field synthesis, non-atomic save, and missing provenance. Fix every Critical/Important finding and rerun affected/full gates.

- [ ] **Step 4: Update evidence and coverage only to observed scope**

  Write a four-row verification report. Promote only `cpp_handler_gate`, `cata_primitive_gate`, `unit_gate`, and `save_reopen_gate` for the four SHEET-CHART rows after evidence exists. Leave `differential_gate=P` and overall status `planned` unless original Cata runtime comparison is later captured.

- [ ] **Step 5: Commit and hand off**

  Commit Cata and compat evidence changes separately. Confirm both worktrees are clean and report exact commits, tests, artifact paths/hashes, remaining limitations, and next batch (`SHEET-CF`). Do not merge without explicit user authorization.

## Self-review

- Scope coverage: Tasks 1–12 map all four chart tools from schema through C++, canonical state, OOXML, save/reopen, and real process.
- Independent-first sequencing: domain/type mapping (Task 2), import (Task 3), series construction (Task 4), native creation (Task 6), update/delete gateways (Tasks 7–8), and C++ forwarding (Task 11) are developed independently before the final public wiring/E2E.
- Type coverage: all 62 documented names are table-tested; the exact 22 rejected types cannot reach serialization; all remaining types require add/get/save/reopen evidence.
- Identity coverage: public `drawing_id`, internal visual ID, chart path, and drawing locator are separate and tested across reopen/reorder.
- Patch coverage: presence-aware nested patches, array replacement exceptions, opaque preservation, and semantic no-ops are explicit.
- Anchor coverage: one-cell, two-cell, absolute, pixel↔EMU conversion, partial updates, and `.260` query omission rules are explicit.
- Persistence coverage: add/update/delete all have package graph and reopened canonical assertions; memory-only success is forbidden.
- Mixed-history coverage: chart sources/anchors are tested with cell, format, and structural histories; unproven transformations fail closed.
- Protocol coverage: Cata and C++ query/mutation/no-op envelopes are tested independently.
- Oracle boundary: output shapes and remaining implementation-defined defaults are not called Cata-exact because the catalog has no output schemas and no original-runtime oracle has been executed.
- Placeholder scan: no TODO/TBD implementation decision remains.

