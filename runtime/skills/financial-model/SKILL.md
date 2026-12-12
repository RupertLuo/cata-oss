---
# Boundary: Financial-modeling Skill; owns finance logic, model architecture, assumptions, and checks, not workbook I/O, source retrieval, storage, or UI.
name: financial-model
description: >-
  Build or review auditable Excel financial models, including three-statement,
  DCF, LBO, merger, operating forecast, debt schedule, scenario, and sensitivity
  models. Use when the requested spreadsheet is a decision model whose formulas,
  assumptions, valuation logic, and tie-out checks are central. Use the xlsx Skill
  for workbook file mechanics; do not use this Skill for ordinary trackers, data
  cleanup, or simple spreadsheet formatting.
---

# Financial model

This Skill owns financial reasoning and model design. Its declared `xlsx` dependency owns workbook construction, editing, formatting mechanics, and structural QA.

## Workflow

1. Define the decision, audience, valuation date, reporting periods, currency, units, accounting basis, and requested model type. Ask only for missing inputs that materially change model architecture.
2. Read [model-contract.md](references/model-contract.md), the `xlsx` Skill, and any user template. Then read only the matching recipe: [three-statement.md](references/three-statement.md), [dcf.md](references/dcf.md), or [lbo.md](references/lbo.md). Read [review-and-delivery.md](references/review-and-delivery.md) for investment-committee, board, lender, or other decision-grade delivery. Use the user template as the visual and structural authority unless the user requests a redesign.
3. Establish source-backed historical inputs and a separate assumptions block. Record source, period, retrieval date, units, and currency for each hardcoded research input.
4. Design the dependency graph before writing formulas: inputs → operating drivers → statements/schedules → valuation/returns → sensitivities → checks → summary.
5. Use the `xlsx` code-first workflow to create or edit the workbook. Derived values must remain cell formulas; material constants belong in labeled assumption cells.
6. Build checks alongside each schedule. A model is not complete until its balance, cash-flow, sources-and-uses, debt, retained-earnings, sign, and valuation bridge checks that apply to the requested model all pass.
7. Run the `xlsx` structural validator, then run `scripts/validate_model.py` with the actual input, calculation, output, and checks Sheet roles. Inspect every client-visible sheet and recalculate in an available spreadsheet engine. If recalculation is unavailable, explicitly mark calculated outputs as pending spreadsheet-application review.

## Model behavior

- Separate historical actuals from forecasts and make the boundary visible.
- Keep periods chronological and consistent across linked sheets.
- Use transparent driver formulas. Do not hardcode calculated outputs or copy static values into summary pages.
- Keep scenarios and sensitivities controlled by labeled cells; base, upside, and downside cases must be distinguishable and traceable.
- Avoid circular references by default. If a financing model genuinely needs iterative calculation, disclose it and isolate the circularity switch.
- Do not hide incomplete logic behind `IFERROR`, zeroes, or blank output cells.
- Treat valuation, return, and covenant outputs as decision support, not investment advice.

## Recalculate and trace model outputs

Follow the XLSX Skill's managed Cata recalculation workflow after writing formulas. Independently compare key output cells with the financial assumptions and arithmetic, then cite the final recalculated workbook's actual digest and exact sheet/row/column. Link calculated amounts to their formula cells, and reported facts to the original source page or data cell. Do not link a computed valuation to a source document that does not contain that valuation. If the host advertises `inlineEvidenceLinksV1`, use its `cata-evidence:` numeric-link contract; never infer citations by matching repeated number strings. Keep every fact, assumption and calculation labeled, and state any formula evaluation or source-location limitation.

## Completion boundary

Return the actual `.xlsx` path, model type, valuation/as-of date, assumptions that remain user-supplied or unverified, calculation/review status, and the result of model checks. Do not declare a model complete when any applicable check fails, formulas were replaced by static values, or recalculation status is unknown and undisclosed.

## 图表、底表与来源共视

需要在对话内检查财务模型的图表或情景时，按当前宿主声明的能力使用 interactive-visualization Skill。将同一份经过校验的数据同时用于图表、CSV 底表和来源说明；明确事实、计算与假设、期间、单位、币种、合并/单体口径及覆盖范围。缺失值保留为 null，不补成 0；情景变化重新计算依赖项，暂存状态不冒充已保存模型。原生 Excel 交付仍由 xlsx 执行并重算验收。
