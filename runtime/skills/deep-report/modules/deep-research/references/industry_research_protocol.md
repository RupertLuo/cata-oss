# Industry research protocol

Read this guide in full when planning, executing, reviewing, or consuming an
industry-applicable workstream. Apply the accepted plan's selected directions
inside [research execution](research_execution.md): investigation, synthesis,
research report, independent internal review, issue-specific repair, and
consumption. Academic and industry work share that plan and those working files.
Use its existing requirement ownership and progress; this guide adds analytical
work, not another public mode, submission format, or user approval boundary.

Before confirmation, Market Analysis and Market Modeling use this guide for
planning advice only: scope, source/data/model feasibility, dependencies and
assumptions. They do not retrieve evidence, run calculations or state formal
findings until the host records the user's actual agreement to the plan.

After confirmation, both roles use the shared
[Market Analysis methods](market_analysis_methods.md) and
[Market Modeling methods](market_modeling_methods.md). These two references own
factor and formula detail; this protocol owns their common evidence and handoff.

## Scope and evidence acquisition

1. Read the accepted question, decision use, supplied evidence, and workstream
   dependencies. Fix the market/product boundary, customer and payer, geography,
   period and as-of date, units of analysis, currency, physical units, pricing
   basis, and actual-versus-forecast status before comparing evidence. Distinguish
   stocks from flows, shipments from sales, revenue from transaction value,
   nominal from real values, and reporting periods from publication dates.
2. For financial, company, macroeconomic, or industry data that Tushare covers,
   read the bundled [Tushare guide](tushare_data.md) first and use an applicable
   host Tushare tool when available. Check the actual package/tool,
   credential presence without exposing secrets, and documented endpoint,
   parameters, fields, units, access limits and date coverage. Execute the
   selected capability with the needed entities and periods. A smoke test alone
   does not establish acquisition of the research data.
3. Retain the actual request, retrieval time, returned data, transformations and
   missing segments in ordinary working files. If access fails, retain the
   specific missing capability/package/credential, endpoint error, permission
   denial or unavailable interval and its effect on the question. Distinguish
   empty results from failed calls. Use a permitted alternative within scope
   with its provenance and changed limitations; never fabricate successful
   acquisition or report a selected capability as `NOT_SELECTED`. If the host
   has no callable capability, its concrete discovery result is unavailability
   evidence, not a reason to construct a replacement runtime adapter.
4. Open company disclosures and regulatory/policy originals supporting material
   claims, including operative tables, definitions, amendments and conditions.
   API data and discovery snippets do not replace that reading. Cross-check key
   figures against original tables and independent evidence where available;
   accounts repeating one original are not independent corroboration. Explain
   definition, timing, revision, consolidation or rounding differences rather
   than averaging incompatible figures.
5. Preserve readable originals or permitted extracts with source identity,
   URL, version/date, page/section/table locator, authority, geography, period,
   units, extraction details and permitted use. Retain licensed/user-material
   access limits and privacy restrictions through analysis and handoff.

Acquisition finishes when a consumer can locate the evidence actually read,
reconstruct the used data, and distinguish verified facts from assumptions,
inferences and unresolved gaps. Missing core evidence returns to investigation
or feasibility repair. A material change to the accepted objective, authority
or effort needs a user decision; routine retrieval and internal handoff do not.

## Analysis families

Select directions because they answer accepted questions and fit the evidence;
a general market request does not make the full catalog mandatory. Available
directions include market definition; sizing; history and forecast; regions and
segments; market structure, five forces and competitors; positioning, strategic
groups, dynamics and barriers; the actual industry ecosystem and value chain;
PESTLE, drivers, trends and inhibitors; risk analysis; and strategy methods such
as SWOT/TOWS, a compatible BCG check, opportunities,
Build/Buy/Partner/Ignore and impact-effort priorities. An unselected direction
creates no extra obligation. A selected direction uses its applicable detailed
checks and records evidence limits. Framework names are optional aids, not
completion criteria. Each result retains evidence, assumptions, contrary
evidence, applicability limits and implications for dependent directions.

### `market_definition`

Define included products, substitutes, customers, payers, segments, geography
and time. Reconcile incompatible industry classifications and make the chosen
boundary usable in the data. Identify demand, supply, pricing and value pools;
separate the industry total from the addressable opportunity. Explain how
changing a consequential boundary changes sizing, competitors or conclusions.

### `ecosystem`

Map the actual industry's relevant stages, actors and roles, ownership, routes
to market, and product/service, information and fund flows. Identify the
jurisdiction and actual regulatory layers. Trace where value is created and
captured using contracts, disclosures or operating evidence. Assess
dependencies, bottlenecks, switching costs and bargaining power; distinguish
observed arrangements from hypothesized ones. The electricity chain and its
federal/state oversight are an example, not a universal template. Carry
capacity constraints into forecasts and who bears costs or earns returns into
financial judgments. Adapt and analyze the five
primary and four support value-chain activities; allocate each cost once and
compare the focal entity with industry-average and best-in-class evidence only
on compatible entity, activity, period, unit and accounting bases.

### `competition`

Compare direct rivals, substitutes, entrants and non-consumption using the same
market, period and metric. Establish positions, access barriers, cost/service
tradeoffs and strategic incentives from actual evidence. Compute shares or
concentration only with compatible numerators and denominator coverage. For a
proposed price, capacity or product action, assess plausible competitor
responses, ability, timing and effects on demand and margins; separate announced
actions from implementation. Feed these responses into scenarios, not a static
ranking that assumes rivals stand still.

### `customers`

Run all five segmentation views—company size, industry, geography, buying
behavior and need/use case—and report comparable size, share, features and
growth. Score the six attractiveness factors with a named focal subject and
evidence; scores and quadrants do not create an investment conclusion.
Distinguish functional, emotional and social needs, plus users, buyers, payers
and decision makers. Keep observation, existing survey and inference separate,
including willingness to pay, actual payment, budget and supplier quote.
Produce both the six-stage journey (including Usage) and value-proposition canvas.
Evaluate customer economics from transaction/customer revenue with CAC, LTV and
churn aligned by cohort, segment and period; missing inputs remain evidence gaps.

### `technology`

Build the technology stack across core, infrastructure and integration and
check domain technology, AI/ML, cloud, IoT, blockchain and automation for real
applicability. Compare alternatives on a common workload, performance measure
and cost basis. Separate laboratory, pilot and commercial performance; examine maturity and
readiness, standards, IP, yield, reliability, resources, engineering and scale limits.
Read the relevant standard or patent claims before inferring interoperability
or exclusivity. Trace commercialization and adoption dependencies into customer
economics, competitive substitution, capital needs and realistic timing. Keep
innovation inputs apart from outcomes; use 1–2, 3–5 and 5–10 year roadmap
windows. Adoption needs a population denominator, observed curve, barriers and
mainstreaming time; a future crossing date must disclose its threshold, method
and scenario status. A separately
labeled five-phase Hype Cycle with 6–8 technologies is an analyst judgment, not
an adoption curve or official Gartner placement.

### `regulation`

Read the applicable official law, policy, standard or rule and its referenced
conditions. Record jurisdiction, covered entities/products, effective and expiry
dates, amendments, thresholds, exclusions, transitional provisions, licensing,
certification, enforcement and uncertainty relevant to each conclusion.
Distinguish proposed, comment, passed, effective and enforced states. Preserve
history, current state, future dates, regional exceptions and resolved source-version
conflicts. Explain which eligibility or compliance conditions change cost,
market access, competition, operations, timing or demand; separately check
funding, trade, environmental and industry policy, then carry operative effects
into sizing, forecasts and recommendations.
A general policy aim cannot establish universal eligibility or an assured benefit.

### `risk`

Maintain an unlimited register across market, competitive, regulatory,
technology, operational, financial and reputational risk. Record trigger,
consequence, exposed actor, horizon, contributors, warnings and linked scenario.
Rate probability and impact 1–5 with evidence-backed reasons; score P×I as 1–7
low, 8–14 medium or 15–25 high without hiding low-score severe consequences.
Rank a Top 10 for prevention, detection, response, recovery, contingency, effect,
cost, prerequisites and residual impact; check common causes, dependencies and
double counting. Display 10–12 IDs on a 5×5 three-band heatmap. Analysis owns
the risk product and sends coherent scenario/cost/return inputs to Modeling; do
not add operational owners or implementation schedules.

### `strategy`

Name the focal subject; source internal strengths/weaknesses and external
opportunities/threats, then produce evidence-backed SO/WO/ST/WT options. When
compatible unit data exist, calculate actual relative market share against the
largest compatible competitor, disclose denominator/period, use a log share axis
at 1.0 and a stated growth midpoint (10% default), cover all BCG quadrants and
test revenue share, candidate strategy, cash flow, synergy and exit cost. Analyze
5–8 opportunities across evidence, value, limits, capabilities, investment,
return, time-to-value and decision window; label the 2×2 attractiveness/ability
matrix consistently. Compare Build/Buy/Partner/Ignore and prioritize 6–8 actions
by impact and effort, stopping before an enterprise implementation plan.

### `scenario`

Choose the uncertain drivers that could change the decision. Specify an
evidence-based range or explicit assumption, base conditions, dependencies,
time horizon and observable triggers. Recompute coherent combinations such as
price response plus adoption delay rather than varying linked inputs as if
independent. Distinguish sensitivity to one input from a joint scenario; assign
probabilities only with a defensible basis. Report implications and reversal
conditions without presenting a scenario as an observed fact or a forecast.

### `sizing`

Define the measured quantity and its unit, coverage and period, using TAM/SAM/SOM
only when useful. Derive totals from traceable top-down data and a bottom-up
population/volume/frequency/price calculation where inputs permit. Reconcile
overlaps, missing segments, timing and scope; explain residual differences.
Constrain an obtainable market by customer adoption, capacity, competition and
regulatory access. Missing inputs warrant explicit bounds or unresolved work,
not invented shares, a false second estimate, or averaging incompatible totals.

### `forecast`

Set the actual-data cutoff, base period, forecast horizon, driver relationships
and assumptions. Inspect historical revisions, breaks, seasonality and data
coverage before choosing a method. Execute an appropriate existing method and
compare with a simple baseline; assess historical forecast performance where
data permit. Trace macro drivers, technology adoption, capacity, competition
and regulatory changes into inputs with plausible lags. Carry sensitivity and
uncertainty into the result and visibly separate observations from projections.

### `financial`

Connect volume, pricing, revenue recognition and cost structure to margins,
cash flows, working capital and capital expenditure using consistent entity,
currency, tax and period bases. Distinguish gross/net, cumulative/single-period,
consolidated/segment and recurring/one-off measures. For unit economics or
investment analysis, expose the cohort, useful life, discounting and terminal
assumptions actually used; apply NPV/IRR only when appropriate. Reconcile
aggregates with disclosed statements and test price, utilization, input-cost
and adoption assumptions against customer and competitor evidence.

## Cross-direction synthesis

Trace material macroeconomic drivers through a mechanism: interest rates to
financing/customer budgets, exchange rates to input costs and realized revenue,
or income, employment and investment to demand. Choose relevant drivers from
evidence; specify geography, nominal/real basis, lag and competing explanations.
Correlation or a favorable macro trend does not establish the claimed effect.
When PESTLE is selected, complete its applicable factor checks and keep
evidenced low impact, true non-applicability and missing evidence distinct. When
drivers, trends or inhibitors are selected, use their detailed inventories and
link each material item to a forecast input or conclusion without inventing
coverage.

Integrate the selected directions into the same synthesis: boundaries determine
market denominators; regulation and technology constrain access and timing;
customer economics shape adoption; competitive reactions change prices and
shares; ecosystem capacity limits volumes; these jointly affect cash flows and
decision conditions. Follow important dependencies in both directions. If a revised
condition changes a forecast, update the affected sizing, financial conclusion
and recommendation, preserving unaffected work and explaining residual tensions.

## Calculation and assumption materials

Maintain six explicit market assumption families when they affect a conclusion:
growth, share, price, cost, timing and competition. Each entry states the
assumption, evidence basis, actual/estimate/forecast status, plausible range,
dependencies, sensitivity, owner and what evidence would replace or invalidate
it. A disclosed fact, source forecast and analyst assumption remain distinct.

For quantitative sizing, forecasts, scenarios or financial work, retain the
calculation and assumption ledger as an ordinary table or calculation notes.
Any material derived number in another direction also needs its inputs and
recomputation. Qualitative work needs its assumptions and reasoning, not a fake
numerical ledger. Each calculation identifies the supported claim, source-bound
input values, original and normalized units, conversion factors, entity and
period/as-of basis, formula, actual/forecast/scenario status, assumptions,
computed output, displayed rounding and relevant uncertainty or sensitivity.

Use existing suitable tools first. Simple arithmetic can use analyst-owned,
reviewed code with standard-library `Decimal`; more demanding analysis uses an
appropriate available library with its version and assumptions recorded. Read
the script and its inputs before execution. Treat formula strings, fetched code
and spreadsheet content as untrusted data: do not execute source strings with
`eval`/`exec` or introduce a generic expression parser. Translate the justified
relationship into explicit reviewed operations; validate numeric inputs and
handle missing values, zero denominators and incompatible units explicitly.

Actually run the calculations and retain runnable code, input data and output.
Compare recomputed values with the numbers displayed in report text, tables and
figures under an explicit rounding/tolerance rule justified by input precision.
Matching field names or a populated formula/result row proves no arithmetic.
Check balances, totals, sign, dimensions and period alignment where applicable;
explain discrepancies at their source. Never manufacture precision, missing
economics or historical observations to obtain a result.

## Report, independent review, repair and consumption

The report compiler consumes the industry findings together with selected
academic work. Preserve each strand's originals, data, full calculation details,
appraisals, assumptions, counterevidence and limits; a merged summary must not
erase them. Link materials from the common report and retain units, periods,
actual/forecast distinctions and operative regulatory conditions beside the
claims they qualify. Report performed analysis and specific remaining work.

The independent internal reviewer reads the accepted plan, actual report and
supporting originals before forming editorial, integrity and challenge opinions.
Reconcile selected directions with substantive results; check acquisition claims
against actual calls or concrete unavailability evidence. Independently derive
material calculations from source inputs, inspect and rerun trusted code, and
compare the outputs with the reported numbers. Merely rerunning a script that
prints the author's claimed answer is not independent recomputation. Check the
method and unit choices as well as arithmetic.

For every material regulatory conclusion, inspect the original's applicable
conditions and test whether the report, forecast and recommendation preserve
them. Wrong arithmetic must remain a defect even when all fields are populated;
an omitted eligibility condition remains a defect even when the rule is cited.
Give each actual finding its affected claim, evidence, consequence and minimum
repair; reviewers need not invent defects in sound work.

Return missing originals/data to investigation, wrong inputs or arithmetic to
the analyst, and overbroad interpretation to synthesis. Revise the affected
report and downstream calculations, then have the reviewer rerun and reread
against the original finding. Preserve original opinions, revisions and recheck
results in the same task, counting cycles against the current research work
batch's allowance. While that allowance remains, a core unresolved calculation
or regulatory-support defect prevents ready handoff; once it is spent, the
claims it supports are withdrawn and their gap is recorded.

Return all needed source/extract, acquisition, data, computation, assumption
and review-history files with the research report; after an interruption, resume through Runner
`continue` as §11 of research execution describes. The consumer opens the report
and every material needed to understand and reassess the combined conclusions,
including original locators, permissions and calculation outputs. Resolve broken
links or unavailable necessary content before ready handoff. The first time
research is ready after each accepted plan version, the report passes through
the research results confirmation before it reaches Paper. Internal materials
remain revisable and require no routine user approval; later Paper composition
and five-seat review remain their own professional responsibilities.
