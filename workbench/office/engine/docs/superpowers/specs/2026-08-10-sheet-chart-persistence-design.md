# SHEET-CHART Cata Compatibility Design

Date: 2026-08-10  
Status: approved approach; implementation pending  
Scope: `sheet_add_chart`, `sheet_get_charts`, `sheet_update_chart`, `sheet_delete_chart`

## 1. Decision

Implement the four Cata `.260` spreadsheet-chart tools as a thin public-command adapter over an extended Cata canonical chart model and the existing XLSX drawing/chart gateways.

The public tools must not edit OOXML directly. They mutate/query the same canonical state consumed by the renderer and save pipeline. The save pipeline remains the only component that materializes those changes into worksheet drawing parts, chart parts, relationships, and content-type registrations.

The C++ compatibility process owns schema validation, query/mutation routing, and kernel-result normalization only. Chart semantics and OOXML are owned by `@genoffice/sheets`.

## 2. Goals

- Claim all four SHEET-CHART handlers without `-32601` or synthetic success.
- Match the frozen `editor_sdk.tools.v0.0.0.260.json` input contract.
- Preserve a caller-supplied `drawing_id` across save and reopen.
- Keep command state, renderer state, and saved XLSX state consistent.
- Support the `.260` chart-type envelope, including family-specific series rules.
- Implement partial-update semantics without erasing omitted or opaque imported OOXML.
- Delete charts without damaging sibling charts, images, shapes, or unrelated package parts.
- Prove behavior through the real `editor_sdk_compat.exe` public path and package reopen.

## 3. Non-goals

- Do not implement the 22 chart types that the `.260` schema explicitly rejects.
- Do not claim differential parity with a reference implementation without captured reference-runtime evidence.
- Do not turn the C++ layer into an XLSX editor.
- Do not rebuild an imported chart part wholesale when a surgical patch is sufficient.
- Do not treat renderer-only or memory-only state as successful persistence.

## 4. Authoritative public contract

The frozen `.260` catalog is authoritative for argument validation. `file_id` is accepted by the public API and resolved by the session layer; it is not forwarded as a chart-model property.

### 4.1 `sheet_add_chart`

Required:

- `sheet_id`
- `chart_type`
- `data_range.start_row`, `start_col`, `end_row`, `end_col`, all 0-based and inclusive
- `drawing_id`

Optional:

- `title`
- `first_row_as_header`
- `first_column_as_category`
- `use_column_as_series`
- `location.row_index`, `col_index`, `horizontal_offset`, `vertical_offset`, `width`, `height`
- `options`

The command fails before mutation when the sheet or range does not exist, indices are inverted or out of bounds, the ID conflicts on that sheet, the range intersects hidden rows or columns, a required numeric series cannot be formed, or the requested chart/options combination is unsafe.

### 4.2 `sheet_get_charts`

Required: `sheet_id`.

The query returns one entry per chart on that sheet. Each entry contains:

- `drawing_id`
- `sheet_id`
- `chart_type`
- `title`
- optional `data_range`, formatted as `SheetID$A1:B2`
- optional `location`
- optional `options`, containing only values present in canonical/imported state

The query must not synthesize optional style defaults and must not mutate state or revisions.

### 4.3 `sheet_update_chart`

Required: `sheet_id`, `drawing_id`.

All other fields are patches. An omitted field keeps its prior value. A supplied nested object patches only supplied children. Empty patch requests are rejected rather than reported as changed.

`dataPoints` is an exception: when supplied for a series it is a whole-array replacement, matching the `.260` description. A shorter `series` array patches corresponding leading series and leaves later series unchanged. Extra entries are ignored only for the families where `.260` explicitly specifies that behavior; otherwise incompatible cardinality fails closed.

### 4.4 `sheet_delete_chart`

Required: `sheet_id`, `drawing_id`.

Unknown or ambiguous IDs fail. Successful deletion removes the chart from canonical state immediately and records sufficient save metadata to remove its OOXML graph.

## 5. Chart type compatibility

`chart_type` is a JSON string in the frozen schema. The command layer accepts the documented camel-case name and its decimal enum encoded as a string. It normalizes both into a typed Cata chart descriptor that preserves:

- plot family;
- grouping/stacking;
- bar direction;
- 2-D versus 3-D form;
- marker/smoothing behavior;
- primary/secondary-axis membership for combos;
- stock, scatter, bubble, pie-of-pie, and bar-of-pie family semantics.

The following `.260` types fail explicitly:

- `clusteredBar3D`, `surface`, `surface3D`, `boxWhisker`, `column3D`
- `funnel`, `paretoLine`, `regionMap`, `sunburst`, `treemap`, `waterfall`
- `stackedBar3D`, `percentStackedBar3D`
- `stackedColumn3D`, `percentStackedColumn3D`
- `stackedArea3D`, `percentStackedArea3D`
- `histogram`, `bubble3D`
- `wireframeSurface`, `wireframeSurface3D`
- `stackedAreaAndClusteredColumnCombo`

All other named values in the `.260` description are in scope. Support is considered complete only when add, get, update, save, and reopen agree for that type or the operation fails under a documented family-specific constraint.

## 6. Stable chart identity

The existing `visual-N` identifier is load-order-dependent and cannot implement `drawing_id`.

The persisted public identity is the chart graphic frame's `xdr:cNvPr/@name`:

- a newly added chart writes the caller's `drawing_id` as the name;
- XML escaping is applied at serialization boundaries;
- command validation enforces a non-empty bounded string and uniqueness within the sheet;
- imported charts use their non-empty `cNvPr/@name` as `drawing_id`;
- when an imported chart has no usable name, the parser exposes a deterministic fallback derived from sheet identity, drawing part path, anchor index, and chart relationship target;
- duplicate imported names are reported as ambiguous and cannot be updated/deleted until addressed; no arbitrary first match is selected.

The internal visual locator remains separate from the public ID. Existing-file writes continue to use `(drawingPath, drawingIndex)` and `chartPath` so renaming or reordering unrelated shapes cannot silently target the wrong part within one open session.

## 7. Data-range and series semantics

The command layer reads the rectangular source range from the canonical sheet snapshot and builds explicit series plus OOXML references/caches.

- `first_row_as_header=true`: first row supplies series names and is excluded from data.
- `first_column_as_category=true`: first column supplies category/X labels and is excluded from ordinary value columns.
- `use_column_as_series=true`: each remaining column is a business series.
- `use_column_as_series=false`: each remaining row is a business series.
- Omitted flags use deterministic family-aware inference, and the inferred decisions are stored so get/reopen do not reinterpret the same chart differently.
- References use the actual worksheet name with correct apostrophe escaping; public `data_range` uses the stable sheet ID form required by `.260`.
- Numeric series require true numeric cells or numeric formula results. Numeric-looking plain strings are not silently promoted.
- The entire range is rejected if it intersects a hidden row or hidden column.

Family rules:

- Pie, pie-of-pie, bar-of-pie, and doughnut use only business series 0; point colors live under `series[0].dataPoints`.
- Stock variants require their fixed 3/4/4/5 value-series layouts.
- Scatter variants group X/Y columns into business series.
- Bubble groups X/Y/size columns into business series.
- Ordinary bar/column/line/area/radar families map one public series entry to one chart series.
- Combo charts retain a per-series subchart type and primary/secondary axis assignment.

## 8. Location and anchor semantics

Public positions and dimensions are pixels; OOXML marker offsets and extents are EMUs. Conversion uses 9,525 EMU per CSS pixel with checked integer arithmetic.

The canonical anchor gains an explicit kind and optional extent:

- `oneCell`: preserves origin plus `width`/`height`; get returns both dimensions.
- `twoCell`: preserves from/to markers; get returns the trustworthy origin and omits width/height as required by `.260`.
- `absolute`: readable, but updates fail closed unless the full conversion can preserve position and size.

For add, missing location fields use a documented default: origin two columns to the right of the data range, zero offsets, 480×288 pixels. Added Cata charts use a one-cell anchor so supplied width/height round-trip exactly.

For update, each supplied location field patches independently. Updating size on a one-cell anchor patches extents. Updating size on a two-cell anchor converts to a one-cell anchor only after computing the existing rendered extent from canonical row/column metrics; otherwise it fails without mutation.

## 9. Options model

The canonical model is extended so it can represent the `.260` option vocabulary without forcing defaults into query results:

- `chartSpace`: fill, border, rounded corners, built-in style 1–48;
- `plotArea`: fill and border;
- `title`: visible, text, overlay, text style;
- `legend`: visible, position, overlay, text style;
- `xAxis`, `yAxis`, `secondaryYAxis`: visibility, labels, ticks, number format, gridlines, text/title style; value axes also carry scale, orientation, major unit, and minor unit;
- plot-level `dataLabel`;
- per-series type, axis, color, data label, trendlines, and data points.

Colors accept the documented six- or eight-digit hexadecimal forms with an optional `#`; alpha is ignored where `.260` says it is ignored. Enumerated strings are normalized case-insensitively. Invalid values use the documented fallback only where `.260` promises one; all other invalid combinations fail validation.

On imported files the parser records field presence independently from interpreted values. `sheet_get_charts` therefore returns only observable settings. Unknown extension elements and unsupported style fragments remain opaque and survive unrelated updates.

## 10. State and persistence flow

```text
MCP/JSON Schema
  -> C++ SheetHandlers (validate, classify, forward)
  -> Sheets kernel Cata chart command
  -> canonical chart visual + revision journal
  -> renderer reads the same canonical visual
  -> save request carries chart add/edit/delete intent
  -> XLSX chart/drawing gateways patch the package
  -> reopen parser reconstructs canonical state and drawing_id
```

The mutation is atomic at both kernel and save boundaries. Validation or OOXML failure leaves the prior snapshot/package intact and emits no successful revision.

Mixed history with cell, structure, and format commands is supported. Structural edits must continue updating chart source references and anchors. Sheet rename must update quoted chart formula references case-insensitively. Sheet deletion must fail while any surviving chart references it unless the chart is deleted in the same atomic save.

## 11. OOXML responsibilities

### Add

- Allocate a collision-free `xl/charts/chartN.xml`.
- Create or reuse the worksheet drawing part.
- Write a one-cell chart anchor and stable `cNvPr` name.
- Add worksheet→drawing and drawing→chart relationships as needed.
- Register chart and drawing content types exactly once.
- Emit family-appropriate plot, series, caches, axes, labels, styles, and formulas.

### Update

- Patch only requested chart nodes and anchor fields.
- Preserve unknown chart children, extension lists, embedded workbook links, colors/style parts, and unrelated relationships.
- Perform safe family conversion only when series/axis topology can be represented; otherwise fail closed.
- Rebuild references and caches together when `data_range` or orientation flags change.

### Delete

- Remove the selected anchor.
- Remove its drawing relationship when no remaining anchor uses it.
- Remove the chart part, its relationships part, and its content-type override.
- Preserve shared or sibling visual parts.
- Remove an empty drawing graph only when doing so is safe; leaving a valid empty drawing is acceptable and must not be reported as residual chart content.

## 12. Result normalization and errors

C++ descriptors classify `sheet_get_charts` as a query and the other three tools as mutations. Arguments are forwarded unchanged after frozen-schema validation.

Query results must carry no mutation metadata. Successful mutations must obey the existing spreadsheet revision envelope, journal, state-hash, and no-op rules. Domain failures use stable, actionable messages for invalid type, incompatible options, hidden sources, malformed ranges, duplicate/unknown IDs, unsupported anchors, or unsafe imported topology.

The public result contract is tested at the kernel boundary and through the real executable. C++ must not reshape a valid Cata payload beyond the common kernel normalization already used by SHEET-FORMAT.

## 13. Verification and release gates

Implementation follows TDD. Minimum evidence:

1. Frozen schema and C++ descriptor tests for the exact four names and query/mutation counts.
2. Command validation tests, including all rejected `.260` types and family-specific invalid inputs.
3. Canonical-model tests for series inference, orientation, IDs, patch merging, and anchors.
4. OOXML unit tests for add, update, delete, relationship cleanup, content types, namespace safety, and opaque-node preservation.
5. Rust reopen tests for stable ID, type, source references, options presence, and one-/two-cell locations.
6. Mixed-history tests with cell values, formatting, structural edits, rename, and save/reopen.
7. Real `editor_sdk_compat.exe` scenario: create/open workbook, seed data, add chart, query, update, save, reopen/query, delete, save, reopen/query.
8. Package inspection proving expected chart/drawing parts and absence after delete.
9. Rendered before/after evidence for at least column, line, pie/doughnut, scatter, stock, and combo families.
10. Full existing Sheets, office-runtime, Rust, C++/CTest, typecheck, lint, formatting, and provenance gates.

Coverage rows may promote `cpp_handler_gate`, `cata_primitive_gate`, `unit_gate`, and `save_reopen_gate` only from captured passing evidence. `differential_gate` remains `P` until the original Cata executable is exercised against equivalent fixtures.

## 14. Expected file ownership

Cata worktree:

- new `cata-chart-commands.ts` and command tests;
- extensions to `chart-visual.ts`, workbook snapshot/wire schemas, revision codec, and visual sync;
- extensions to XLSX chart add/edit/delete gateways and Rust visual parsing;
- real-package and compatibility scenario fixtures.

C++ compatibility worktree:

- four `SheetHandlerDescriptor` entries and forwarding/normalization tests;
- catalog/coverage expectations;
- real executable harness and reviewed evidence documentation.

No dependency on Microsoft Office automation is introduced. The implementation remains headless and operates on the Cata model plus XLSX OOXML package parts.
