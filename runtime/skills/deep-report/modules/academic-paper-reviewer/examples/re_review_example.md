# Example: risk-driven re-review, equivalent repair and withdrawal

This fictional example continues a prior review. It uses ordinary files: original
and revised manuscripts, original opinions/synthesis, old/new sources, model and
figures. The authors' change note only points to locations.

## Original findings and first scope

- F1: a monthly CAC denominator was compared with annual LTV. Completion requires
  a consistent period plus synchronized finance table, Figure 4, abstract and
  recommendation. Root owner: Deep Research then Academic Paper.
- F2: a paragraph used an ambiguous synonym. Completion proposed replacing it with
  the Reviewer's preferred term. Root owner: Academic Paper.
- F3: a source definition affected one appendix label only. Completion requires
  matching the original definition and checking its sole dependency.

The first revised manuscript changes the CAC calculation but leaves Figure 4 and
the recommendation on old values. Although the code diff is small, the model
change is central. Scope expands to all five seats. Their independent rechecks
find F1 only partly repaired and the synthesis returns `REPAIR`; the author claim
"fixed" is not closure. Pipeline already started external cycle one before the
root repair owner ran. A tool timeout during R2 is resumed in the same context and
does not create a verdict, end the active cycle, or start another one.

## Second revision and independent rechecks

The second revision uses annual CAC and annual LTV, supplies inspected operands,
updates the five-year model, Figure 4, abstract, scenario risk and recommendation,
and explains why the same break-even condition still holds. R1 independently
recomputes the values; Coherence checks all dependent text/figures; R2 checks
input definitions; R3 checks recommendation boundaries; DA reruns the strongest
cost challenge. All five find F1 repaired with no regression.

For F2, Coherence reads the governing domain source and shows both the manuscript's
term and the proposed term are accepted equivalents in this context. The unchanged
text is an evidence-backed equivalent repair: the original finding imposed a
preference, not a requirement. The synthesis preserves the original opinion and
withdraws F2 with that evidence instead of demanding a meaningless edit.

F3 changed only the appendix label and has no dependency elsewhere after a full
search. R2 alone rechecks it and finds the definition repaired. This local scope is
professional risk judgment, not a hidden light route.

## Synthesis

All required rechecks are present. F1 is repaired across actual inputs, model and
dependent manuscript surfaces; F2 is refuted and withdrawn; F3 is repaired; no
new regression or unresolved dissent remains. Outcome: `PASS`. Pipeline started
cycle two before its root repair work; entering re-review only reports that active
number. The earlier timeout starts nothing new. Reviewer returns the professional
result with work ended but does not certify final DOCX or PDF rendering.
