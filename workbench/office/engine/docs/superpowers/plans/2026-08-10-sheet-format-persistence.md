# Spreadsheet Format Persistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement and persist all 14 SHEET-FORMAT public tools through the real `editor_sdk_compat.exe` → Kernel Host → XLSX save/close/reopen path, while preserving unrelated OOXML and rejecting unsupported mixed histories before data loss.

**Architecture:** Extend the headless `WorkbookSnapshot` with canonical, imported worksheet format state rather than treating format mutations as save-only commands. Styles/borders, hyperlinks, filters, data validations, freeze panes, and inserted images are applied to that state by exact public commands; the XLSX sidecar diffs the committed snapshot against the target and feeds the existing native OOXML writers. Sorting is a separate atomic row-permutation primitive that moves cell contents plus address-bound format metadata together. Image input validation/decoding is extracted into a pure headless service and converted to a native drawing addition. Structure/format interleaving is supported only where identity/address transforms are proven; every other combination fails closed with a deterministic serialization error.

**Tech Stack:** TypeScript 5.9, Zod, Vitest 4, JSZip/PackageEditor XLSX OOXML gateway, C++20 `editor_sdk_compat.exe`, CTest, PowerShell real-process E2E.

## Global Constraints

- Preserve the frozen `.260` names, JSON Schemas, argument aliases, enum values, and zero-based row/column coordinates. The catalog has no output schemas, so Cata's existing mutation result is an implementation contract rather than a claimed Cata-exact result shape.
- Implement exactly these 14 tools: `sheet_clear_border`, `sheet_clear_link`, `sheet_clear_range_style`, `sheet_insert_image`, `sheet_remove_filter`, `sheet_set_border`, `sheet_set_cell_style`, `sheet_set_data_validation`, `sheet_set_filter`, `sheet_set_freeze`, `sheet_set_link`, `sheet_sort_range`, `sheet_unset_freeze`, and `sheet_update_filter`.
- A successful semantic no-op returns `changed:false`, does not allocate a revision/journal entry, and is accepted by the C++ protocol normalizer.
- Never mark all 59 Spreadsheet tools, the 193-tool catalog, or differential parity verified from this batch.
- Preserve unrelated ZIP entries, relationships, tables, manually hidden rows, existing style records, formulas, merges, drawings, and unknown extension XML.
- Invalid image content, malformed validation/filter state, unsupported external resources, and unsafe mixed histories fail atomically; never return synthetic success.
- Image sources are limited to a PNG/JPEG/GIF data URI, an absolute local path, or a canonical local `file://` URI accessible to the Kernel Host. Resolve file URIs with `fileURLToPath` (including percent decoding and explicit Windows drive/UNC handling), then validate the resolved absolute path. Reject HTTP(S), relative paths, naked base64, unsupported MIME, path traversal, and a request with no usable `image`/`content`/`image_id` source.
- Use test-first RED → GREEN for every behavior change. Every implementation task gets an independent read-only review and fixes every Critical/Important finding before commit.
- Every compatibility-derived file contains the provenance marker; the final report repeats it verbatim.

---

### Task 1: Freeze the public command plane and canonical state contracts

**Files:**
- Modify: `apps/sheets/src/domain/workbook.types.ts`
- Modify: `apps/sheets/src/commands/cata-core-commands.ts`
- Create: `apps/sheets/src/commands/cata-format-commands.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/cata-core-commands.test.ts`

**Interfaces:**
- Register exactly the 14 names in `CATA_CORE_SHEET_TOOLS` and `registerCataCoreSheetCommands`.
- Add canonical worksheet state for resolved cell styles/borders, hyperlinks, one auto-filter state, data-validation rules/ranges, freeze rows/columns, and image visuals/resources.
- The C++ frozen catalog remains the JSON-Schema authority. Cata performs matching required/type checks plus the semantic constraints found only in descriptions; it must continue accepting extra properties because the `.260` schemas do not set `additionalProperties:false`.

- [ ] **Step 1: Write failing schema and registration tests**

Assert the registered set grows from 31 to exactly 45 tools; every format tool is a mutation. For each tool, cover one smallest valid request and invalid missing/type/range/enum cases copied from the frozen catalog, plus acceptance of an unknown extra property. Assert `sheet_insert_image` rejects the schema-valid-but-semantically-empty source triplet.

- [ ] **Step 2: Verify RED**

Run `npm exec -- vitest run apps/sheets/tests/cata-format-commands.test.ts apps/sheets/tests/cata-core-commands.test.ts`; confirm the 14 tools are unknown.

- [ ] **Step 3: Introduce immutable state types and registration**

Define snapshot types using stable sheet IDs and zero-based coordinates. Keep imported native identifiers such as relationship IDs or xf indexes out of the public result and behind optional persistence metadata. Add exhaustive per-name registration and mutation routing. A handler that has not yet implemented its semantic primitive must fail deterministically in tests rather than return success.

- [ ] **Step 4: Lock revision and no-op semantics**

For representative set/clear/repeat operations, assert the first state change increments the revision once and an identical repeat or absent-object clear returns success with `changed:false`, unchanged state hash, and no journal/revision envelope.

- [ ] **Step 5: Verify and commit**

Run the two focused suites and Sheets typecheck. Commit with `feat(sheets): register spreadsheet format commands`.

### Task 2: Import and persist resolved cell styles and borders

**Files:**
- Create: `apps/sheets/src/domain/sheet-format-state.ts`
- Create: `apps/sheets/src/gateway/xlsx-format-import.ts`
- Create: `apps/sheets/src/kernel/xlsx-format-save-plan.ts`
- Modify: `apps/sheets/src/gateway/xlsx-gateway.ts`
- Modify: `apps/sheets/src/gateway/xlsx-styles.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Modify: `apps/sheets/src/domain/workbook-dsl.ts`
- Test: `apps/sheets/tests/xlsx-gateway.test.ts`
- Test: `apps/sheets/tests/xlsx-styles.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`

**Interfaces:**
- Import each used cell xf into a resolved `CellFormatState`, including ARGB colors, font family/size, bold/italic/strike, single/double/none underline, number format, all `.260` alignments, wrap, and top/bottom/left/right border style/color.
- Save style changes through `CellEdit.style`/`styleReset` without rewriting untouched cells or collapsing unrelated style-table entries.

- [ ] **Step 1: Write failing native import tests**

Build an XLSX fixture with styled blank cells plus inherited row/column and direct font/fill/numFmt/alignment/border xf records. Assert reopened resolved styles distinguish absent values, explicit false, double underline, theme/RGB/ARGB colors, raw style presence, and each border edge/line style. Unsupported or opaque xf content is retained as a blocker for edits that would overwrite it.

- [ ] **Step 2: Write failing command tests**

Cover `sheet_set_cell_style` partial merge, `is_clear` clearing only supplied keys, absent/empty format no-op, `sheet_clear_range_style` full xf0 reset, `sheet_set_border` outer and inner edge placement, and `sheet_clear_border` selected/all positions. Cata's deterministic border defaults are style `1` (thin) and RGB `000000`: positions-only uses thin black, color-only uses thin with that color, style `0` clears the selected edges regardless of color, and an empty positions array is a successful no-op. Cover repeats/no-ops and reopen; keep these omitted-field defaults differential-unverified. Include formulas and values to prove formatting never changes content.

- [ ] **Step 3: Extend the canonical style model minimally**

Expand current boolean underline and limited alignment/border types only as required by `.260`. Centralize conversions between public enum integers/strings, canonical state, and OOXML. Normalize colors at the boundary and preserve alpha.

- [ ] **Step 4: Persist and reopen**

Replace the sidecar's blanket style rejection with an exact style diff. Emit cell edits only for changed addresses, use `styleReset` for full clear, and re-import the candidate to assert canonical equivalence. This also closes the existing `sheet_clear_range_all` style-persistence gap without changing its already-proven cell semantics.

- [ ] **Step 5: Verify and commit**

Run focused style/command/sidecar suites, full Sheets tests, and Sheets typecheck. Commit with `feat(sheets): persist cell styles and borders`.

### Task 3: Implement atomic multi-key range sorting

**Files:**
- Create: `apps/sheets/src/domain/sort-range.ts`
- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/src/domain/workbook-dsl.ts`
- Test: `apps/sheets/tests/sort-range.test.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

**Interfaces:**
- `sheet_sort_range` performs a stable lexicographic sort using every requested `{col, order}` key; `.260` order `0` is descending and `1` is ascending.
- The permutation applies atomically to ordinary cell values, resolved styles/borders, hyperlinks, and supported data-validation/address metadata inside the sorted rows. `has_header` pins the first row. A preflight rejects formulas until reference relocation is proven, and rejects every intersecting address-bearing construct that is not explicitly transformed.

- [ ] **Step 1: Write failing pure permutation tests**

Cover two keys, stable ties, numeric/string/boolean/blank ordering, ascending/descending, header/no-header, sparse rows, and coordinates at range bounds. Assert the original snapshot remains unchanged on invalid columns, duplicate/empty keys, unsupported `table_id`, or any formula until reference relocation is proven.

- [ ] **Step 2: Replace value-only expansion**

Create one permutation plan and apply it to full row slices in a cloned worksheet. Before mutation, inventory formulas (ordinary/shared/rich/array/spill), merges, tables and auto-filters, comments/notes, conditional-format ranges, row heights/hidden state, data validations, hyperlinks, drawings/anchors, and opaque worksheet/extension references intersecting the range. Transform only ordinary values, styles, links, and explicitly supported DV state; reject the whole request for every other intersecting construct. Move supported address-bound state with the row instead of reconstructing values through repeated `set_cell` operations.

- [ ] **Step 3: Save/reopen tests**

Sort rows containing content and styles, persist, reopen, and assert the exact address-to-state map. Add sort interleaved with a structural row operation; support it only if the mutation log/address transform can prove the final mapping, otherwise assert a deterministic fail-closed error.

- [ ] **Step 4: Verify and commit**

Run focused sort/command/sidecar tests, full Sheets tests, and typecheck. Commit with `feat(sheets): add atomic multi-key range sorting`.

### Task 4: Import and persist hyperlinks

**Files:**
- Modify: `apps/sheets/src/domain/workbook.types.ts`
- Modify: `apps/sheets/src/gateway/xlsx-gateway.ts`
- Modify: `apps/sheets/src/gateway/xlsx-hyperlinks.ts`
- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/xlsx-hyperlinks.test.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

- [ ] **Step 1: Write failing import/command tests**

Import external URL, internal location, tooltip/display, and shared relationship fixtures. Cover `sheet_set_link` replacement and `sheet_clear_link` at one cell, including no-op clears and invalid URLs/locations. A new link receives a stable `link-N` ID allocated from workbook metadata; replacement preserves the existing ID. A non-empty supplied `link_id` clears only an exact match, while a mismatch is a successful no-op; omitted/empty clears the cell's link. Keep Cata-exact ID behavior differential-unverified.

- [ ] **Step 2: Implement canonical link state**

Represent links by stable Cata ID, sheet ID, cell address, target, and display text; never retain a session-only relationship ID as identity. `display_text` omitted/empty snapshots the cell's current visible text without changing its value/formula; non-empty text is stored as hyperlink display metadata, also without replacing cell content. Extend import/save to preserve the standard `<hyperlink display>` attribute and store the stable Cata ID in the workbook format metadata part. Preserve unrelated shared relationship targets when one cell changes.

- [ ] **Step 3: Persist and reopen**

Generate extended `SheetHyperlinkEdits` with target/display, run the existing OOXML writer, then verify worksheet hyperlink nodes, relationship targets/modes, metadata IDs, display text, and reopened canonical state. Confirm set/clear around cell and structure mutations either transforms safely or fails closed.

- [ ] **Step 4: Verify and commit**

Run focused suites, full Sheets tests, and typecheck. Commit with `feat(sheets): persist spreadsheet hyperlinks`.

### Task 5: Import and persist freeze panes, filters, and data validation

**Files:**
- Modify: `apps/sheets/src/domain/workbook.types.ts`
- Modify: `apps/sheets/src/gateway/xlsx-gateway.ts`
- Modify: `apps/sheets/src/gateway/xlsx-page-setup.ts`
- Modify: `apps/sheets/src/gateway/xlsx-filter.ts`
- Modify: `apps/sheets/src/gateway/xlsx-dv.ts`
- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Test: `apps/sheets/tests/xlsx-freeze.test.ts`
- Test: `apps/sheets/tests/xlsx-filter.test.ts`
- Test: `apps/sheets/tests/xlsx-dv.test.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`

- [ ] **Step 1: Write failing native import tests**

Import standard pane selections, auto-filter range/criteria/filter columns, manually hidden rows, and DV lists/formulas/operators/ranges. Model `manualHiddenRows` and `filterHiddenRows` separately. For an existing filter without Cata ownership metadata, mark hidden-row ownership opaque and reject update/remove if it could unhide a row. Preserve unsupported filter/DV extensions opaquely or reject their mutation before save.

- [ ] **Step 2: Implement freeze commands**

Map `sheet_set_freeze` and `sheet_unset_freeze` to canonical row/column counts and save through page setup. Repeating the same state is a no-op. Test zero/maximum bounds and exact `topLeftCell`, split, state, and selection XML after reopen.

- [ ] **Step 3: Implement filter lifecycle**

Implement `sheet_set_filter`, `sheet_update_filter`, and `sheet_remove_filter` as one canonical auto-filter per worksheet. A new filter uses the non-empty supplied `filter_id` or deterministic `filter:<sheetId>`; a supplied mismatching ID on `sheet_set_filter` is an argument error, while a mismatching ID on `sheet_remove_filter` is a successful no-op. Replacement without an ID preserves the existing ID. If an imported existing filter has opaque hidden-row ownership, every operation that replaces, removes, re-ranges, or re-evaluates it—including `sheet_set_filter`—fails closed.

Treat `start_*`/`end_*` as the declared data region. Header fields must be supplied together, satisfy `start_row <= header_start_row <= header_end_row <= end_row`, and default together to `start_row`; the standard auto-filter ref begins at `header_end_row` and ends at `end_row`, while the full declared/header ranges and filter ID live in canonical state plus the metadata part. Criteria evaluation starts after `header_end_row`. `is_update_range` changes the declared range only when all four coordinates are present. For newly created filters, snapshot manual-hidden rows before evaluating supported criteria, track the resulting filter-hidden rows separately, and save their union. Persist ownership in the Cata compatibility metadata part so reopen can remove only filter-owned rows. Applying visible values may hide only filter-owned rows; removing/updating the filter must not unhide rows that were independently hidden before filtering.

- [ ] **Step 4: Implement data validation**

Implement `sheet_set_data_validation` by mapping `.260` types/operators/formulas/select options to canonical DV rules, applying `col_indexes` in preference to explicit ranges, and honoring documented ignored-row behavior; treat `NONE` as removal. Parse each range as either `SheetID$A1:B2` or an unprefixed range resolved by top-level `sheet_id`; one request may group targets across multiple sheets and commits them atomically. Column mode requires top-level `sheet_id`. Reject an empty target, an unprefixed range without top-level `sheet_id`, overlaps after exact-duplicate removal, out-of-bounds targets, x14, or unsupported rule combinations atomically.

For LIST rules, write visible option text to standard OOXML validation formula state and persist required option `id` plus optional text/background colors in one concrete workbook-related Cata compatibility metadata part (`application/vnd.cata.sheet-format-metadata+json`). The workbook relationship uses a stable Cata-specific relationship type; the part is re-imported, updated on set/NONE, copied/renamed/deleted with sheets, shifted with structure, and removed when empty. This is an implementation extension, not a Cata-exact claim.

- [ ] **Step 5: Persist, reopen, and verify**

Feed `SheetFilterState`, `SheetDvState`, and page setup to the existing writers. Save `manualHiddenRows ∪ filterHiddenRows`, plus filter ownership and LIST option metadata in the compatibility part. Re-import and compare canonical state plus exact OOXML. Add open-existing-filter/update/remove/reopen tests and structural interleaving tests for inserted/deleted rows/columns; transform ranges only where existing structure logic proves the mapping.

- [ ] **Step 6: Verify and commit**

Run all focused format-metadata suites, full Sheets tests, Kernel Host non-Docs tests, and both typechecks. Commit with `feat(sheets): persist filter validation and freeze state`.

### Task 6: Validate image input and persist native drawings

**Files:**
- Create: `apps/sheets/src/kernel/sheet-image-input.ts`
- Modify: `apps/sheets/src/domain/chart-visual.ts` or split a shared `sheet-visual.ts`
- Modify: `apps/sheets/src/commands/cata-format-commands.ts`
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Modify: `apps/sheets/src/gateway/xlsx-drawing-add.ts`
- Test: `apps/sheets/tests/sheet-image-input.test.ts`
- Test: `apps/sheets/tests/cata-format-commands.test.ts`
- Test: `apps/sheets/tests/xlsx-drawing-add.test.ts`
- Test: `apps/kernel-host/tests/sheets-filesystem-kernel.test.ts`

**Interfaces:**
- Resolve exactly one usable `image`/`content`/`image_id` source to trusted bytes, detected MIME, intrinsic dimensions, and a stable session resource ID.
- `sheet_insert_image` creates an image visual anchored at zero-based `row_index`/`col_index`. Frozen `.260` only defines optional integer width/height with default `0`; Cata's deterministic implementation rejects negatives, treats omitted/zero dimensions as intrinsic, preserves aspect ratio when exactly one positive dimension is supplied, and uses both dimensions exactly when both are positive. Safety caps are Cata resource limits, not claimed Cata semantics, and the differential gate remains planned.

- [ ] **Step 1: Write failing pure input tests**

Cover PNG/JPEG/GIF data URI, absolute local path, Windows drive `file:///` URI, and permitted UNC `file://host/share` URI. Use `fileURLToPath`, test percent-decoded paths, and validate the resolved path before reading. Also cover deterministic alias precedence/conflicts, MIME sniffing, malformed/truncated/oversized content, unsupported type, HTTP(S), relative path, path traversal, missing source, inaccessible paths, negative dimensions, zero/omitted dimensions, one positive dimension, and two positive dimensions. The validator must be usable without Electron main.

- [ ] **Step 2: Add canonical image visual state**

Keep bytes in a bounded session resource store, not duplicated into every snapshot/journal entry. Store an opaque stable ID plus anchor/dimensions in the worksheet state. Ensure replay and staged save cannot reference a resource that has already been released.

- [ ] **Step 3: Wire native drawing persistence**

Convert the visual to `SheetVisualAddition`, use the existing drawing/media/relationship writer, re-import object metadata, and verify save/reopen through Kernel Host. Preserve pre-existing drawings and relationships byte-for-byte except required touched parts.

- [ ] **Step 4: Verify and commit**

Run focused input/command/drawing/filesystem suites, full Sheets tests, Kernel Host non-Docs tests, and both typechecks. Commit with `feat(sheets): persist inserted worksheet images`.

### Task 7: Prove mixed-history serialization and fail-closed boundaries

**Files:**
- Modify: `apps/sheets/src/kernel/xlsx-gateway-sidecar.ts`
- Modify: `apps/sheets/src/kernel/xlsx-structure-save-plan.ts`
- Test: `apps/sheets/tests/xlsx-gateway-sidecar.test.ts`
- Test: `apps/kernel-host/tests/sheets-filesystem-kernel.test.ts`

- [ ] **Step 1: Enumerate address-bearing state transforms**

For insert/delete/move dimension, insert/delete range, rename/copy/delete sheet, and sort, define how styles, borders, links, filter/manual-hidden ownership, DV ranges and LIST metadata, freeze panes, image anchors, merges, notes, CF, tables, formulas, row metadata, and opaque address-bearing XML transform or cause a deterministic preflight rejection. State identities use sheet IDs until the final native plan resolves names.

- [ ] **Step 2: Add RED matrix tests**

Cover cell→format→structure, structure→format→sort, format→copy/rename, and format→save→new edit→second save. For every unimplemented combination, assert the save is rejected and the original session bytes/revision remain reusable.

- [ ] **Step 3: Implement only proven transforms**

Apply canonical address transforms once, then diff the imported intermediate workbook against the target. Do not replay raw commands on already-transformed coordinates. Extend `assertSerializedSnapshot` to compare all format metadata and visuals.

- [ ] **Step 4: Cumulative verification and review**

Run all Sheets tests, Kernel Host non-Docs tests, both typechecks, Rust gateway tests/release build, `git diff --check`, and an independent cumulative review from the pre-format base commit. Fix every Critical/Important finding and repeat until approved.

- [ ] **Step 5: Commit**

Commit with `fix(sheets): harden mixed format persistence`.

### Task 8: Expose the 14 tools through the C++ compatibility layer

**Files (compat repository):**
- Modify: `src/handlers/sheet_handlers.cpp`
- Modify: `tests/test_sheet_handlers.cpp`
- Modify: `tests/test_catalog.cpp`
- Modify: `tests/test_mcp_tools_call.cpp`

- [ ] **Step 1: Write failing descriptor tests**

Assert the descriptor set contains exactly the previous 31 plus the 14 format mutations, all route through schema validation and the production mutation function, and unknown Spreadsheet names still fail.

- [ ] **Step 2: Write failing successful-no-op protocol tests**

Construct the valid Cata no-op result: success, `changed:false`, accepted/observed revision equal, unchanged post-state hash, and no post revision/journal/revision envelope. Assert it returns the tool result and does not advance the compatibility-layer revision watermark. Continue rejecting malformed mixtures such as `changed:false` with a post revision.

- [ ] **Step 3: Implement minimal forwarding and normalization**

Expand the descriptor array to 45. Update `normalize_mutation` to accept both protocol-valid changed success and protocol-valid no-op success; keep failure normalization strict. Do not add synthetic per-tool result bodies.

- [ ] **Step 4: Verify and commit**

Build Debug, run focused sheet/catalog/MCP tests and full CTest. Commit with `feat: expose spreadsheet format tools`.

### Task 9: Real executable verification for all 14 tools

**Files (compat repository):**
- Create: `scripts/sheet_format_e2e.ps1`
- Create: `docs/compatibility/sheet-format-verification.md`
- Modify only after evidence: `docs/compatibility/cata-193-tool-coverage.json`
- Regenerate only after evidence: `docs/compatibility/cata-193-tool-coverage.md`

**Interfaces:**
- Use only public `tools/call` requests against a freshly built real `editor_sdk_compat.exe` with the current Cata Kernel Host.
- Produce native and overlay XLSX artifacts in one new reviewed directory plus a 14-row evidence table.

- [ ] **Step 1: Write the real-process script**

Create/open workbooks, seed multilingual values/formulas, exercise every format tool in isolated or deliberately interleaved scenarios, include legitimate no-ops, cross-sheet DV ranges, filter/manual-hidden ownership, one LIST rule with option metadata, and at least one `file://` image source. Save/checkpoint/close/reopen and query the public surface where available. Use `sheet_get_cell_style`, `sheet_get_cell_data`, and `sheet_get_object_list` for public proof; use exact package assertions for links, filters, DV, freeze, compatibility metadata, relationships, media, style indexes, and drawings.

- [ ] **Step 2: Inspect native OOXML precisely**

Assert style and border xf chains including omitted/default cases, hyperlink stable ID/display/relationship target/mode and mismatched-ID no-op, autoFilter ID/header/range/columns and manual-hidden-row preservation after remove/reapply, dataValidation type/operator/formulas/cross-sheet sqref, LIST metadata-part relationship/content type/lifecycle, pane attributes/selections, sorted full-row state, and drawing→relationship→media bytes/dimensions. Validate the package and prove unrelated entries/relationships are preserved.

- [ ] **Step 3: Run and diagnose RED**

Run against the Debug executable and current Cata tree. Convert every mismatch into a focused regression in the owning repository; do not weaken assertions to reach green.

- [ ] **Step 4: Record reviewed evidence**

Write artifacts under `artifacts/editor-sdk-compat-sheet-format-reviewed-20260810`, pin exact Cata and compat commits, record lengths/SHA-256 hashes, and create a 14-row report. Keep styled/unsupported mixed-history limitations explicit.

- [ ] **Step 5: Final verification and independent review**

Run full Sheets tests, Kernel Host non-Docs tests, both typechecks, Rust tests/release build, compat build + CTest, structure and format real-process E2Es, PowerShell AST validation, static contract tests, `git diff --check`, and clean-worktree checks. Obtain an independent evidence review and fix every Critical/Important finding.

- [ ] **Step 6: Update coverage only to observed scope and commit**

Promote only the gates directly proven for the 14 SHEET-FORMAT rows. Commit Cata and compat changes separately. Do not claim differential parity without a separate source-runtime oracle, and do not merge branches without explicit user direction.

## Self-Review

- Spec coverage: all 14 names map to Tasks 1-9; style/border is Task 2, sort Task 3, links Task 4, freeze/filter/DV Task 5, images Task 6, cross-system wiring Task 7, C++ Task 8, and real executable evidence Task 9.
- Independent-first sequencing: Tasks 2-6 isolate their native subsystems before Task 7 connects structure and mixed histories.
- Protocol coverage: Task 1 locks Cata no-op semantics; Task 8 makes C++ accept the same protocol-valid no-op without allocating a version.
- Persistence coverage: every mutation has save/close/reopen proof, not only in-memory command proof.
- Data-loss boundary: unsupported constructs and unsafe transforms fail before session bytes are replaced.
- Scope boundary: this plan does not implement charts, conditional formatting, pivots, revision tools, presentation tools, or promote the full 59/193 matrix.
- Oracle boundary: omitted border defaults, non-`FF` alpha handling, link/filter ID semantics, filter header semantics, image sizing semantics/safety caps, LIST metadata extension representation, formula sorting, and exact result keys use the deterministic Cata rules above but remain differential-unverified until original-runtime evidence exists.
- Placeholder scan: no TBD/TODO/unspecified implementation steps remain.

