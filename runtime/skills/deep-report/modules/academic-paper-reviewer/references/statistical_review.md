# Statistical and calculation review

Use this reference for consequential numbers in academic, technical and Market
work. It supplements the selected method; it is not a universal checklist.

## Audit sequence

1. Locate the claim and exact statistic, model, table or figure supporting it.
2. Verify population, analytic sample, numerator, denominator, unit, currency,
   period, configuration, transformations, exclusions, weighting, missing values,
   rounding and assumptions.
3. Confirm the calculation/test matches the design and claim. Inspect effect
   measure, uncertainty, dependence, multiplicity, diagnostics and interpretation.
4. Independently recompute with suitable software or understood code. Rerunning
   the author's unchanged script is not independent; never execute formula text.
5. Compare prose, table, figure, summary, recommendation and conclusion. Save
   ordinary notes with inputs, assumptions, method, result and affected surfaces.

Missing input is unknown, not zero. If family, tail, df identity, N, scale support,
weighting, rounding or SD convention changes the result and is unknown, state
`cannot verify`, name the premise and explain which claim is unsupported.

## Tests and estimates

Check family, statistic, degrees of freedom and tail. F and chi-square use upper
tails; t and z need a licensed two-tailed or directional upper/lower-tailed
interpretation. Corrected,
weighted, resampled and clustered procedures need corresponding inputs.

Keep effect size, p-value, interval and practical importance distinct.
Non-significance does not prove equivalence. Do not impose universal sample-size,
fit-index, significance, power or variance-inflation cutoffs; apply method-specific
standards. Check interval construction, precision, missingness, dependence,
multiplicity and whether exclusions alter the estimand.

## Bounded exact checks

[The pure calculation module](../tools/statistical_checks.py) provides:

- `p_from_test_statistic` for t, z, F and chi-square probabilities;
- `grim` for exact rounded-mean reachability on an integer scale;
- `grimmer` for exact joint mean/SD reachability; and
- `n_from_df` for a named test-specific df identity.

When the rounding rule is unstated, `grim` and `grimmer` return a result only when
half-up, half-even and truncation reach the same conclusion; otherwise they return
`cannot verify`.

GRIM/GRIMMER mismatches prompt inspection of transcription, aggregation,
weighting, exclusions, precision and conventions; they do not establish
fabrication. Search-budget exhaustion is `cannot verify`, not approximation.
Use suitable software for procedures outside this bounded module.

## Market calculations

Inspect source responses and original disclosures before arithmetic. Check amount
and currency dates; share denominators; CAGR interval counts; historical/forecast
boundaries; monthly versus annual CAC, LTV, churn and payback; revenue, margin,
tax, working-capital, discount-rate and terminal assumptions; risk-matrix bounds;
scenario dependencies; and source/policy versions. Propagate corrections to
forecasts, financials, figures, summary, risks, advice and conclusion.

Framework scores are ordinal unless evidence says otherwise. A conditional
scenario is not an observed causal effect or forecast-accuracy claim.

## Calculation note

Write plain prose: claim/location; source operands and definitions; procedure;
explicit assumptions; independent result; reported comparison; and downstream
effect. The note does not itself create a finding, severity or professional
outcome; the responsible seat interprets it.
