# Market Modeling methods

Use the market definition, verified originals and common data dictionary from
the accepted plan. Preserve source values separately from transformations and
label every value actual, estimate, worked example or forecast. Every output
records entity, currency, nominal/real basis, unit, denominator, period, as-of
date, formula, source IDs, assumptions, rounding and uncertainty.

## TAM: two independent paths

Calculate and reconcile both paths by default:

```text
top-down TAM = verified target-market total after inclusion/exclusion adjustments
bottom-up TAM = customer count × annual revenue per customer
annual revenue per customer = annual volume per customer × realized price
gap % = (bottom-up TAM - top-down TAM) / top-down TAM
```

Use compatible geography, period, currency, units and customer definition. Do
not force the answers to match: decompose the gap into timing, coverage,
customer duplication, price mix, taxes/fees, channel and rounding. If either
path lacks a material input, stop that result as a core evidence gap rather
than replacing it with an invented assumption.

## SAM and SOM

SAM applies evidenced serviceable filters to TAM, such as geography, segment,
channel, regulation and product fit. SOM applies the focal entity's capacity,
distribution, adoption, competition and time horizon to SAM. Always give
conservative, base and optimistic SOM with the capability constraint and
attainment horizon that make each scenario possible.

The following values are a **worked example, not market facts**:

```text
TAM = 25B
SAM = 25B × 40% × 60% = 6B
SOM conservative = 6B × 5% = 300M
SOM base         = 6B × 10% = 600M
SOM optimistic   = 6B × 15% = 900M
```

Separate worked TAM example: 100,000 eligible-world customers × 2 units/year ×
CNY 1,200 gives a CNY 240 million TAM. If one geography contains 40% and 75%
meet an operative eligibility condition, SAM is CNY 72 million. If capacity
and channels can serve 8,000 customers, SOM is at most
`8,000 × 2 × 1,200 = CNY 19.2 million` before competition and adoption. These
are arithmetic examples; every percentage in real research needs a source or
owned assumption.

## History, growth and forecast

History and forecast each contain 5–10 annual observations unless more source
history is retained to avoid discarding evidence. If verified history is
shorter, keep all actual observations and disclose the start/proxy; do not
shorten the forecast. Each annual series includes size, YoY, actual/forecast
status, assumptions, drivers and inhibitors.

For `n` annual observations there are `n - 1` compounding intervals:

```text
YoY_t = value_t / value_(t-1) - 1
CAGR = (ending value / beginning value)^(1 / intervals) - 1
```

Market share = compatible focal numerator / covered market denominator. YoY growth
uses the prior compatible annual observation.

Correct interval example: 2023–2025 are observations, 2025 is the base, and
2026–2028 are forecasts; 2025 to 2028 has three growth intervals. Preserve
vintages so later revisions do not masquerade as model accuracy.

CAGR is not meaningful with a zero or negative base, a non-positive ending
value, or non-positive intervals. Report the
boundary and use annual absolute changes or a pre-specified alternative; never
silently change the base. Keep nominal and real series separate and use one
currency conversion date or period consistently.

Build a transparent baseline from volume/customer, price and mix. Convert
drivers and inhibitors into explicit, source-linked assumptions. Conservative,
base and optimistic forecasts vary coherent assumption sets, not one arbitrary
percentage. State scenario triggers, dependencies and reversal conditions.
Use each cost component once across the nine value-chain activities and keep
unallocated cost as an evidence gap. Company, industry-average and best-in-class
benchmarks are computable only when activity, entity scope, period, currency,
unit and accounting basis match; do not substitute a parent-company total or a
different margin definition.

## Shares, concentration and ratings

Market Analysis calculates shares, coverage, HHI, CR4, CR8, simple growth and
1–10 ratings using the common denominator and cited anchors. Modeling consumes
those reviewed outputs in linked sizing and forecasts; it does not recalculate
or own them. Retain the full competitor population even when the report shows
only the Top 10, and never normalize observed shares to 100% when coverage is
incomplete. A separate reviewer recomputes material sizing, concentration,
growth and rating inputs from the shared originals.

## Financial linkage and handoff

Link the accepted market forecast to the focal entity through explicit share,
price, volume, capacity, cost and timing assumptions. Revenue, profit, cash
flow or return calculations are added when the accepted question selects
financial work. Produce five annual forecast years by default, preceded by the
compatible actual base. Every row carries entity, currency, period and separate
actual / estimate / forecast / scenario status for revenue, growth, gross
margin, EBITDA and EBITDA margin. Return raw inputs, calculation rows, outputs
and scenario implications in the same shared research materials used by
Analysis; do not create a separate model package, formula engine or state
framework.

Reconcile two revenue paths. The revenue-driver path separates beginning and
new customers or volume, entry and exit/churn, in-year recognition timing,
price and share. The growth-recursion path applies a separately sourced or owned
annual growth input to prior-period revenue; it must not algebraically reuse the
driver path's factors. Preserve both results and their difference; fix a
unit, scope, timing or formula error rather than forcing a match. When a
deliberate method or timing difference remains, explain it and name which path
feeds the financial outputs. Market
Analysis owns the business conditions and simple calculations; Market Modeling
is the only production-model owner. Inputs and implications flow both ways, and
the model supplies conditions and results rather than making the recommendation.

## Financial calculations when selected

- Revenue = recognized volume × net realized price, adjusted for mix, timing,
  returns and channel treatment.
- Gross profit = revenue − cost of goods/services; gross margin = gross profit /
  revenue. EBITDA = revenue − cost of goods/services − cash operating expenses;
  EBITDA margin = EBITDA / revenue. Define cost inclusions, accounting basis and
  period; do not substitute revenue for gross contribution.
- Free cash flow = operating cash flow − capital expenditure, with working
  capital, tax and one-offs explicit.
- `NPV = Σ CF_t / (1 + r)^t`, with `t`, the discount rate and beginning/end-of-
  period timing explicit. IRR requires a valid cash-flow pattern and a mature
  available numerical routine, not a new solver. Report every admissible IRR
  when there are multiple solutions and report `no_solution` when none exists;
  if candidates are stored for a dependency-free reproducer, retain and check
  the solver's solution count as well as each candidate's zero-NPV residual.
- Start from transaction or customer revenue, not an incompatible market or
  company total. CAC, LTV, churn and revenue use the same cohort, segment,
  contribution basis, acquisition definition and period.
  `CAC = acquisition spend / new paying customers` for the named cohort and
  acquisition window.
  CAC payback months = CAC / (monthly ARPU × gross margin). On annual inputs,
  monthly gross profit is annual ARPU × gross margin ÷ 12, equivalently
  `CAC / (annual ARPU × gross margin) × 12`.
  A simple subscription LTV of
  `monthly ARPU × gross margin / monthly churn` is valid only when churn is
  stable and the geometric-lifetime assumption is defensible; otherwise model
  cohort contribution cash flows. Convert annual churn by
  `monthly churn = 1 - (1 - annual churn)^(1/12)`; dividing annual churn by 12
  changes the retention model and is not an equivalent conversion.
  `LTV/CAC > 3` is strictly greater than 3 when selected: equality fails and the
  gap must be reported. It is a customer-economics diagnostic, not a universal
  investment rule or gate.
- ROI = (return - investment) / investment over a
  named horizon and counterfactual. Payback is the first period cumulative
  undiscounted cash flow becomes non-negative; report `unrecovered` if it never
  does and show NPV when time value matters. Project payback is separate from
  CAC payback. EBITDA is not cash flow: retain investment, operating cash flow,
  capital expenditure, working capital, tax, terminal value and cash timing as
  applicable.
- Valuation multiples require consistent enterprise/equity numerator, fiscal
  period, currency, accounting basis and a positive meaningful denominator.
  Zero or negative investment denominators make ROI meaningless; zero or
  negative earnings denominators make the corresponding multiple meaningless.

Conservative, base and optimistic cases change coherent growth, share, price,
cost and timing assumptions together. Each case reports annual revenue, gross
profit, EBITDA, investment and cash return, and preserves at least year-5
revenue, year-5 EBITDA, served share and ROI for comparison. Keep a one-input
sensitivity table separate from these joint scenarios: state each tested range,
hold the other inputs at the named base and explain the result. Calculate
break-even revenue = fixed cost / contribution margin and units/customers =
fixed cost / contribution per unit only when fixed and variable cost behavior
is supportable; otherwise state why break-even is undefined.

Worked payback: CAC 1,200; annual ARPU 2,400; gross margin 75%. Monthly gross
profit is `2,400 × 0.75 / 12 = 150`, so payback is eight months. Multiplying
annual ARPU by 12 would be a unit error.

Worked return: a CNY 100 initial cost followed by CNY 60 and CNY 70 benefits has
undiscounted ROI `(130 - 100) / 100 = 30%` and payback during year two. NPV must
discount the dated benefits; the 30% ROI is not an IRR.

## Correction examples and worksheets

If focal revenue is CNY 120 million and the current compatible market total is
CNY 300 million, share is 40%. A superseded CNY 240 million denominator would
produce 50% and must not be used because it gives a stronger result. If the
numerator is net revenue but the denominator is gross transaction value, the
calculation is undefined until the bases are reconciled.

Reject zero denominators, incompatible currencies/periods, duplicated entities,
stocks divided by flows, actuals mixed with forecasts and precision beyond the
inputs. Preserve the rejected calculation, cause, corrected inputs/output and
downstream claims that require repair.

| Assumption | Growth/share/price/cost/timing/competition | Basis and source | Range | Dependencies | Sensitivity | Replacement evidence | Owner |
|---|---|---|---|---|---|---|---|

| Calculation/claim | Inputs and source IDs | Units and denominator | Formula | Period/status | Output/rounding | Independent recomputation | Difference/repair |
|---|---|---|---|---|---|---|---|
