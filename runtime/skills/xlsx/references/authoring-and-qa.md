# Workbook authoring and QA

This reference defines spreadsheet mechanics. A calling business Skill may override layout, sheet names, colors, and checks through its own profile.

## Choose the library once

- Existing `.xlsx` or `.xlsm`: use `openpyxl`; for `.xlsm`, load and save with `keep_vba=True`.
- New workbook with rich formulas, tables, formats, and charts: either `openpyxl` or `xlsxwriter` is acceptable. Prefer the library already used by the task builder.
- CSV/TSV cleanup: parse with Python's `csv` module or `pandas`, then write a real workbook only when `.xlsx` is the requested deliverable.

Do not switch libraries mid-task just to obtain a cosmetic feature. Do not round-trip an existing workbook through a dataframe because that destroys formulas and workbook objects.

## Minimal build pattern

Use one coherent builder with named functions such as `load_inputs`, `build_workbook`, `apply_styles`, `add_checks`, and `save`. Keep cell coordinates and style tokens centralized. Save once after all modifications, then reopen and validate the produced file.

For `openpyxl`, set recalculation metadata when formula values must refresh in Excel:

```python
workbook.calculation.fullCalcOnLoad = True
workbook.calculation.forceFullCalc = True
workbook.calculation.calcMode = "auto"
```

Do not report formula results as verified merely because formula strings were written. `openpyxl` does not calculate formulas.

## Default presentation

Use these defaults only when the user, template, or calling profile provides no stronger direction:

- Arial 10–11 pt for Latin text; Microsoft YaHei where a separate CJK font can be assigned.
- White body cells; dark navy title band; restrained blue-gray section and header fills.
- One accent color plus semantic status colors. Avoid decorative gradients and dense border grids.
- Bold section headers, thin bottom borders under column headers, and right-aligned numbers.
- Currency, percentage, multiple, date, and integer formats must be semantic rather than manually decorated strings.
- Freeze the table header, enable filters, and set print area/fit-to-width for client-facing sheets.

For a table, compute column widths from headers and representative values, cap very long narrative columns, turn on wrapping, and increase row height where wrapped content would clip.

## Formula and source rules

- Separate assumptions/source data from formulas and outputs.
- Reference assumption cells instead of embedding material constants in formulas.
- Guard genuine zero-denominator cases with an explicit business rule; do not blanket-wrap every formula in `IFERROR` because it hides defects.
- Use stable sheet names and quote names containing spaces.
- Avoid external workbook links unless the user explicitly requires them and the final workbook documents them.
- Store source title, URL, retrieval date, reporting period, units, and currency near each hardcoded research block or in a Sources sheet.

## Editing safety

Before editing, inspect sheet names, visibility, used ranges, formulas, merged ranges, tables, names, validations, charts, frozen panes, filters, and workbook protection. Make the smallest scoped change. After saving, compare the intended sheets/ranges and confirm unrelated formulas and workbook objects remain present.

## Final QA

1. Open the saved file with `openpyxl` using `data_only=False`.
2. Run `scripts/validate_xlsx.py --input <absolute-path>` from the materialized `xlsx` package.
3. Check required sheet names and order against the calling profile.
4. Search formulas and cached values for `#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?`, and `#NUM!`.
5. Confirm hardcoded inputs, formulas, units, number formats, sources, filters, freeze panes, print settings, and checks.
6. Inspect every customer-visible sheet in an available spreadsheet editor or renderer. If none is available, disclose that visual QA and formula recalculation remain pending rather than inventing a substitute.

