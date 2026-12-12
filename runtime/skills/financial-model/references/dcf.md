# DCF recipe

Build in dependency order: assumptions → operating forecast → unlevered free cash flow → discount rate → terminal value → enterprise-to-equity bridge → per-share value → sensitivity → checks.

## Forecast

- Forecast a period long enough to reach a defensible steady state; disclose shorter or longer horizons.
- Calculate unlevered free cash flow as EBIT × (1 − tax rate) + D&A − capital expenditure − change in net working capital.
- Separate historical facts, forecast drivers, and derived values.

## Discount rate

Show risk-free rate, equity risk premium, beta, cost of equity, pre-tax and after-tax cost of debt, capital weights, and WACC. Date market inputs and source every hardcoded input. Match nominal/real, pre/post-tax, currency, and period conventions between cash flows and discount rate.

## Terminal value and bridge

- Support the perpetual-growth or exit-multiple method requested; show both only when comparison is useful.
- For perpetual growth, require WACC greater than terminal growth and explain the selected growth rate.
- Discount explicit cash flows and terminal value to the valuation date.
- Bridge enterprise value to equity value with dated debt, cash, minority interest, investments, pension, leases, and other material adjustments.
- Reconcile equity value per share to diluted shares outstanding.

## Sensitivity

Create a formula-driven two-axis grid around the base WACC and terminal-growth or exit-multiple assumptions. Make the base case identifiable. Confirm corner cases and the center cell by direct calculation; do not paste static sensitivity values.

## Acceptance

Require the enterprise-to-equity bridge and per-share reconciliation to pass. Perturb revenue growth and WACC independently; confirm enterprise value, equity value, and the sensitivity grid respond directionally and return to their original values after restoring inputs.
