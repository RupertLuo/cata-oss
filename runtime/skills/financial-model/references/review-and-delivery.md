# Decision-grade review and delivery

Apply this review when the workbook will support an investment committee, board, lender, transaction, fundraising, or other material decision.

## Evidence

Record each material hardcoded fact with entity, metric, period, scope, unit, currency, source, locator, and retrieval date. Distinguish user-provided assumptions from independently sourced facts. Keep the source register inside the workbook or in an adjacent review artifact requested by the user.

## Independent review

Have a reviewer other than the model author inspect the final workbook bytes and material sources. Review in this order:

1. Confirm scope, valuation/as-of date, period system, units, currency, and accounting basis.
2. Trace representative outputs backward through calculations to hardcoded inputs.
3. Inspect every applicable reconciliation and confirm failed checks cannot appear as passing.
4. Compare key assumptions and outputs with source evidence and independent reasonableness ranges.
5. Recalculate in the delivery spreadsheet engine and inspect every client-visible sheet.

## Perturbation tests

Change at least two independent material inputs one at a time. For each change, record the original input and output, changed input and output, expected direction, observed direction, affected checks, and restored values. Choose inputs from different dependency branches, such as an operating driver and a financing or valuation driver.

## Approval record

Bind the approval record to the final workbook path and SHA-256. Record author, reviewer, calculation engine, reviewed sheets, source-recheck status, perturbation results, unresolved issues, and verdict. Treat the record as evidence of the performed review, not as a substitute for inspecting formulas or presentation.

## Delivery boundary

Deliver only when deterministic validators pass, applicable financial checks pass, recalculation completes, every visible sheet has been inspected, source limitations are disclosed, and the approval record has no unresolved critical issue. State any unavailable calculation engine, unsupported feature, or pending external verification plainly.
