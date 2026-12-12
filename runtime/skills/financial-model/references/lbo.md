# LBO recipe

Build in dependency order: assumptions → entry valuation → sources and uses → operating case → debt schedule → cash flow and cash sweep → exit valuation → sponsor returns → sensitivity → checks.

## Transaction setup

- State the entry date, purchase price basis, fees, minimum cash, rollover equity, management participation, and funding instruments.
- Reconcile sources and uses before building returns.
- Separate sponsor equity, debt tranches, seller financing, and other sources.

## Debt schedule

For each instrument, model opening balance, draws, contractual amortization, optional repayment, cash sweep priority, interest basis, rate, fees, maturity, and closing balance. Calculate interest from a clearly stated opening, average, or circular balance convention. Keep revolver capacity and minimum-cash constraints explicit.

Build an acyclic opening-balance-interest case first. Add circularity only when average-debt interest or a cash sweep materially changes the answer. Isolate it behind a labeled switch and verify convergence; keep the model usable with the switch off.

## Exit and returns

- Derive exit enterprise value from the selected exit metric and multiple.
- Bridge to sponsor equity using closing debt, cash, and other adjustments.
- Calculate proceeds by stakeholder, MOIC, IRR/XIRR, and holding period with formulas.
- Do not assume multiple expansion in the base case unless explicitly requested and disclosed.

## Sensitivity

Use formula-driven grids for the material decision pairs, usually entry multiple × exit multiple and operating performance × exit multiple. Include downside cases that stress covenant headroom, liquidity, and debt repayment rather than only returns.

## Acceptance

Require sources = uses, every debt roll-forward, cash sweep, minimum cash, exit bridge, and sponsor proceeds to reconcile. Perturb one operating driver and one financing or exit driver; confirm debt paydown, liquidity, MOIC, and IRR respond directionally and return to their original values after restoring inputs.
