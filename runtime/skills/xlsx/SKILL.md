---
# Boundary: Catalyst workbook artifact Skill; owns XLSX file mechanics and QA, not business judgment, data sourcing, storage, or UI.
name: xlsx
description: >-
  Create, inspect, edit, repair, or validate Excel workbooks and CSV/TSV data when
  the primary input or deliverable is a spreadsheet file. Use for .xlsx, .xlsm,
  .csv, and .tsv tasks, including formulas, formatting, tables, charts, cleanup,
  and workbook conversion. Do not use when a spreadsheet is only an intermediate
  source for a Word document, presentation, database, or web report.
---

# XLSX

Use deterministic Python code for workbook construction and editing. This Skill is the shared artifact layer for higher-level Skills such as `financial-model`, `comps-analysis`, and `dd-checklist`; those Skills own business content and their own workbook profile.

## Execution contract

1. When available, load workspace dependencies once and use the returned managed Python executable. Do not install packages or probe several Python environments.
2. Use `openpyxl` to inspect or modify an existing workbook. Use `openpyxl` or `xlsxwriter` to create a new workbook. Do not use a spreadsheet gateway, shell-driven desktop automation, or an unpinned global runtime.
3. Put all generation logic in one task-local Python builder. Keep the builder beside task working files, not inside this Skill package, and write the final workbook directly to the caller's artifact directory.
4. If a calling Skill supplies an `assets/xlsx-profile.yaml`, treat it as the workbook contract. If it extends `catalyst-financial-model`, also read `assets/financial-model-profile.yaml` from this package.
5. For existing files, preserve the source workbook's formulas, styles, tables, charts, names, validation, hidden state, and VBA payload unless the requested edit requires changing them. Save a new file by default.
6. Run `scripts/validate_xlsx.py` against the final path. A workbook is complete only when the validator succeeds and every requested visible sheet/range has been inspected in an available spreadsheet surface.

Read [authoring-and-qa.md](references/authoring-and-qa.md) before writing workbook code. It contains the default style system, implementation patterns, formula rules, and QA checklist. Read the calling Skill's profile only when one exists; do not enumerate unrelated package files.

## Required behavior

- Hardcode source inputs only. Derived values must be formulas that reference cells.
- Put units in headers, keep periods chronological, and use consistent number formats.
- Add source URLs or human-readable source notes to hardcoded research inputs.
- Preserve identifiers with leading zeroes as text.
- Avoid merged cells in data tables; reserve merges for sparse title bands when necessary.
- Set freeze panes and filters on long tables, size columns for readable content, and use wrapped text with adequate row height.
- Use comments or a Sources sheet for provenance; never hide business assumptions in code.
- Formula recalculation is a spreadsheet-application concern. Set automatic/full recalculation metadata, validate formula structure, and state clearly when calculated values were not evaluated by a spreadsheet engine.

## Cata formula recalculation

When delivering formulas in Catalyst Desktop, use the managed Cata file runner before claiming that formulas have been evaluated. The public environment names are `CATALYST_NODE_PATH`, `CATALYST_XLSX_RUNNER_PATH`, and `CATALYST_XLSX_SIDECAR_PATH`; inspect only these entries rather than dumping the environment. All three must name existing absolute files. Do not guess paths or substitute an installed Office application.

Run the managed Node executable with the runner's `capabilities` command first. Invoke it as an argument array (for example with Python `subprocess.run`) and set `ELECTRON_RUN_AS_NODE=1` for the child, because the managed Node executable can be Electron. After authoring, compute SHA-256 from the final source XLSX bytes and run:

`<managed-node> <managed-xlsx-runner> recalculate --input <source.xlsx> --input-sha256 <actual-source-sha256> --output <new-recalculated.xlsx>`

The runner uses Cata's own IronCalc engine. It writes a new file and reports source/output digests, formula coverage and typed results as JSON. Check the process exit status and report before using its output. Validate the new XLSX with this Skill's validator and independently check the task's important formulas; deliver that recalculated file. Preserve the original template and input workbook. Do not populate formula caches from Python estimates or formatted display strings. Unsupported formulas, missing cells, import errors, timeouts and failed saves are failures, not successful recalculation.

If the managed runner is absent or fails, keep the editable workbook and state that Cata formula evaluation has not been completed. Do not invoke Microsoft Excel, Numbers, AppleScript, LibreOffice, soffice or unoconv as a fallback. Structural validation and Python arithmetic do not establish that workbook formulas evaluated in Cata. The file runner does not render DOCX/PPTX or perform page-level visual review.

## Completion boundary

Return the actual workbook path and summarize sheets changed, formulas or ranges added, validation result, and any recalculation limitation. Do not claim success for a CSV renamed to `.xlsx`, a workbook that cannot be reopened, or a specification without an actual file when the user requested a workbook.
