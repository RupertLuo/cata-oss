# Three-statement recipe

Build in dependency order: assumptions → income statement → working-capital and fixed-asset schedules → debt and equity schedules → balance sheet → cash-flow statement → summary → checks.

## Period system

- Put historical actuals before forecast periods and mark the boundary visibly.
- Use one calendar and unit convention across every statement and schedule.
- Anchor the first projected period to the last historical closing balances.

## Income statement

Drive revenue from operating assumptions such as volume, price, customers, or recurring revenue. Drive costs from explicit margins or operating drivers. Calculate EBITDA, depreciation and amortization, EBIT, interest, tax, and net income through formulas. Keep sign conventions consistent from statements through schedules.

## Supporting schedules

- Calculate receivables, inventory, and payables from revenue or cost bases and labeled day assumptions.
- Roll fixed assets from opening balance + capital expenditure − disposals − depreciation.
- Roll debt by instrument from opening balance + draws − mandatory repayment − optional repayment.
- Roll retained earnings from opening balance + net income − distributions ± explicit equity adjustments.

## Statement links

- Link balance-sheet cash to cash-flow closing cash; never use cash as an unexplained balancing plug.
- Link interest to the debt schedule and depreciation to the fixed-asset schedule.
- Reconcile cash flow from net income through non-cash items and working-capital movements.
- If an interest/cash-sweep loop is material, first build an acyclic case using opening debt. Add an isolated, documented iteration switch only when the requested model requires circularity.

## Acceptance

Require assets = liabilities + equity, opening-to-closing cash reconciliation, retained-earnings roll-forward, and every supporting schedule roll-forward to pass for every period. Perturb at least one operating driver and one financing driver; confirm the affected statements and summary outputs move in the expected direction and all checks still pass.
