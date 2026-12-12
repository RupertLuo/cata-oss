# Tabular data contract v1

The generator accepts `version: 1`, `title`, `asOf`, `basis`, `coverage`, `columns`, `rows`, and `sources`. `basis` is `consolidated`, `standalone`, or `notApplicable`; coverage is `complete` or `partial`, with an explanation in `coverageNote`. These fields describe the supplied sample, not a vendor's entire universe.

Columns carry unique `id`, `label`, `unit`, and `currency` (use `null` when not monetary). Rows carry `label`, `period`, and `cells` keyed by column ID. Do not combine incompatible periods or currencies into one series; normalize explicitly and retain conversion sources. Values are in the displayed unit, never silently rescaled.

Every cell has a globally unique `id`, numeric `value` or null, and `kind`:

- `fact`: non-null values require `sourceRefs` pointing to declared source IDs.
- `calculation`: requires `formula`, recursively formed as `{op: add|subtract|multiply|divide, args: [...]}`, with exactly two arguments. Leaves are `{ref: "cell-id"}` or `{constant: number}`. Cycles and unknown references fail. A missing input propagates to null, including division by zero. Supplied values must equal a deterministic recomputation within 1e-8.
- `assumption`: requires `reason`. The HTML identifies each input by row, period, metric, and unit, with the longer reason in an expandable explanation. Changes stay local across chart/table/source tabs; affected calculations are recomputed and remain marked as calculations. The follow-up proposal carries the current identified values for user review. If the complete proposal exceeds the host limit, it is not silently truncated. Reset or reopening restores the original values; generated HTML/CSV/JSON remain unchanged. Assumptions are never represented as sourced facts.

Sources have unique `id`, `title`, `retrievedAt`, and `locator`. `locator` is a source URL or an immutable artifact reference/digest plus page/table/row detail. Include the original quote when it helps verification. A URL without a reliable in-document anchor is labeled as a source link, not precise highlighting. Never replace a source's old snapshot with a newer file under the same citation.

When the host supports `cata-evidence`, a structured spreadsheet citation may use `source: {type: "artifact", path, digest, table: {sheet?, row, column?}}`. The row and column are one-based coordinates in the original file, including header and blank rows, not indices of filtered or re-sorted chart data. Use the exact worksheet name for multi-sheet files. A single-sheet CSV may omit `sheet`. Do not combine `page` and `table`. Retain the version-1 evidence title, period, unit, currency and optional quote outside `source`.

For a cell citation, quote its complete displayed value. For a row citation, quote one or more contiguous complete cells, preserving their order. The reader verifies the actual snapshot bytes and matches normalized cell contents before indicating a quote match; a missing sheet, out-of-range coordinate, ambiguous sheet, or mismatched quote degrades without highlighting another location. The host owns preview limits and reports whether the source position was verified; opening a file alone does not prove that a quoted value was matched. This is read-only source navigation, not a command to edit Office cells.

Run `python scripts/financial_chart.py input.json output.html`. The script writes HTML, adjacent CSV and normalized JSON, then prints a versioned inline reference with the actual HTML digest. Unknown references, duplicate cell IDs, malformed values, inconsistent formulas and unreported coverage fail before delivery. It does not fetch data or certify source truth.
