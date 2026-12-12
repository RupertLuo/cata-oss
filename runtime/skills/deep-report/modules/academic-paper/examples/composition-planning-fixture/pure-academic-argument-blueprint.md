# Argument Blueprint — fixed-source method reproduction

## Central thesis

At the locked `metafor` version, the two public 2×2 rows reproduce the displayed log
risk ratios and variances, but that arithmetic cannot support a clinical effectiveness conclusion or establish that the studies should be pooled.

## Claim 1

- **Question/section**: Can §§1–3 reproduce the locked README's two row-level
  `yi`/`vi` results at commit `7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319`?
- **Claim**: With the recorded group direction and non-zero 2×2 counts, both log risk
  ratios and sampling variances reproduce the README to four decimals.
- **Evidence**: README data/direction/results locators, `R/escalc.r` formula and the
  independent full-precision recomputation.
- **Reasoning**: identical fixed inputs, direction and formula yield the displayed
  four-decimal values, supporting algorithm reproducibility.
- **Conditions/qualifier**: strong only for these two rows, this commit, `measure="RR"`
  and the recorded treated/control direction.
- **Assumptions/limits**: source identity and counts are correct; neither row has a zero
  cell. This does not establish clinical comparability or general package correctness.
- **Strongest counterargument**: matching output could hide a reversed group mapping.
- **Response**: README.md#L85-L98 fixes the mapping; reversal would change the sign.
- **Writing work**: place exact inputs and full-precision results in Appendix A and keep
  the formula plus four-decimal comparison in §2–3.

## Claim 2

- **Question/section**: Does the §3 mechanical common effect support a clinical
  effectiveness conclusion in §4?
- **Claim**: It does not; the combined number demonstrates arithmetic only because the
  evidence package lacks the premises for clinical selection, appraisal and pooling.
- **Evidence**: only two of thirteen README rows, no original-study design record,
  non-significant Q with one degree of freedom, and RoB/GRADE marked not assessable.
- **Reasoning**: mechanical inverse-variance output does not supply selection,
  comparability, bias or complete-evidence premises; it cannot support a clinical
  effectiveness conclusion.
- **Conditions/qualifier**: the numeric `log RR=-1.3250034422448758` is reproducible,
  while any clinical meaning remains unsupported unless a separately accepted evidence
  synthesis establishes PICO, independence, bias and complete selection.
- **Assumptions/limits**: `k=2` gives weak heterogeneity information; sample overlap,
  outcome differences or selective row choice can defeat pooling interpretation.
- **Strongest counterargument**: the pooled interval excludes one, proving benefit.
- **Response**: reject the inference because the two-row selection and pooling
  assumptions are not established; retain only the method demonstration.
- **Writing work**: present the common effect as a labeled method demonstration and keep
  the missing premises, counterargument and reversal condition adjacent in §4.

## Logical flow and strength

Fixed source → formula → reproduced values → interpretation boundary. The
reproducibility claim is strong for the locked inputs; all clinical claims are outside
the evidence and remain explicitly unsupported.
