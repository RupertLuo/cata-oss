# Systematic Review Toolkit — Selected Evidence-Synthesis Methods

Use the ordinary [PRISMA review records](../templates/prisma_records_template.md)
to retain accepted method decisions and the actual completed flow.

## Purpose and entry

Read this guide completely when the accepted plan selects a systematic review,
study bias assessment, evidence certainty assessment, or meta-analysis. Which
procedures that reading then owes follows the accepted plan's pooled-comparison
intent — whether it produces a combined effect estimate or a ranked comparison
between options; the method's name does not settle it, and the entry triage
below settles which route applies. Apply the selected procedures within
[research execution](research_execution.md); unselected methods create no work.

**Entry triage.** The whole procedure in §1 is the default: record-by-record
independent double title/abstract screening, double full-text screening,
result-level independent extraction, result-level risk of bias and evidence
certainty. Only a plan that explicitly states it produces neither a combined
effect estimate nor a ranked comparison designs an evidence-mapping review
(§1a) instead, reported under scoping-review conventions; a plan that says
nothing about pooling or ranking has not made that statement and owes §1. The
size of whichever route applies is limited by the declared bounded method
scope the accepted plan states for each obligation, not by how large the
search results turn out to be. This paragraph decides the route; the sections
below apply that decision and do not re-decide it.

An evidence-mapping review is a different method for a different question, not
a reduced systematic review and not a scale remedy. Choosing it follows from
the plan's declared absence of pooling intent, not a wish to spend less.

A standalone bias or quantitative task uses its supplied study set and states
that boundary rather than claiming a new systematic search. A method name or a
completed table cannot establish execution.

Use the accepted plan, Blueprint, actual approval, existing sources and progress.
Preserve their scope and effort. The research owner assigns retrieval/screening,
[risk of bias](../agents/risk_of_bias_agent.md), and
[quantitative synthesis and certainty](../agents/meta_analysis_agent.md) work
with the actual input files and requested results. Roles can run inline when
independence is unnecessary; independent screening and review use separate host
subagent contexts. Preserve their original judgments before reconciliation.

This adapts the fixed source's scoping, investigation, appraisal, synthesis,
reporting and revision sequence. The accepted plan supplies the prospective
method decisions; registration and publication administration add no gate.

## 1. Conduct the selected review

The steps below are the default procedure; an evidence-mapping review follows
§1a instead, which maps each of them onto its own design. The entry triage
above settles which one applies. Use the relevant [Cochrane Handbook](https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current)
chapters as methodological references, checking the version actually consulted.
This workflow covers existing evidence and non-human computation.

### Planning and searching

1. Read the question, units/population, intervention or exposure where relevant,
   comparator, outcomes, time points, eligible designs, dates and languages.
   Before screening, resolve consequential ambiguity and specify extraction,
   synthesis, bias/certainty methods, independence and reconciliation. Record
   later refinements and their rationale; material changes return to Pipeline
   for a new research plan confirmation.
2. Execute the planned searches in complementary sources suitable for the
   field, including supplied material and relevant opposing evidence. Retain
   each actual source/platform, date, complete query, limits, returned records
   and accessible result count. Search gaps within scope. An unavailable total
   is unknown, not zero; inspectable records and access limits bound coverage.
3. Preserve the retrieved records before deduplication. Match identifiers and
   inspect ambiguous title/author/version matches. Record each removed record,
   retained counterpart and reason. Link multiple reports of one study without
   treating distinct reports or repeated outcomes as independent studies.

Finish this step when the planned searches have actual saved results, duplicate
decisions are reversible from the records, and remaining access/coverage gaps
have an explicit effect and next action. Search guidance:
[Chapter 4](https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current/chapter-04).

### Screening and extraction

4. Have two independent host screeners apply the same eligibility criteria
   first to titles/abstracts, then to retrieved full texts. Neither sees the
   other's decisions before completing that stage. Retain both decisions,
   disagreements, reconciliation reasons and unresolved cases. Uncertain
   abstracts advance to full text; failure to retrieve a report remains
   distinct from an eligibility exclusion.
   If required independence is unavailable, preserve completed work and report
   the missing step; a second persona in the same context cannot supply it.
5. Record exclusions against actual criteria, with full-text source locations
   and reasons. Reconcile records screened, reports sought/not retrieved,
   assessed/excluded reports and included studies. Identify studies awaiting
   clarification and studies included in the review but absent from a synthesis.
   Missing usable outcome data alone must not silently remove an otherwise
   eligible study from an intervention review.
6. Extract the design, sample/unit, setting, intervention/comparator, outcome
   definition, time, raw results, uncertainty and source locations for each
   included study. Preserve denominators, units, analysis population, adjusted
   versus unadjusted estimates and dependence between reports/results. Retain
   supplied and derived values separately; record missing information and
   contradictory tables. Independently check the outcome data and material
   transformations against originals; reconcile discrepancies before pooling.

Finish when every screened record has a disposition and every included study
has readable evidence, extraction and outstanding limitations. Retain genuine
unresolved cases without presenting the selected method as complete. See
[Chapter 5](https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current/chapter-05)
for extraction and handling multiple sources of study information.

### Appraisal, synthesis and return

7. Send the included studies, selected results and complete source content to
   the bias owner (§3–4). Send its evidence-based judgments and checked data to
   the synthesis owner (§5–6), who determines which results can be combined,
   performs the justified calculations or alternative synthesis, and assesses
   certainty. Explain tools that do not fit this research and how its actual
   limitations were evaluated; absence of a suitable tool is not a PASS.
8. Integrate the full method work into the research report and independently
   review it using §7. Missing steps return to their owner. Corrected inputs
   require recalculation and reassessment of affected conclusions, followed by
   actual rereading. Continue through the existing research handoff; no new
   method approval or separate completion protocol is introduced.

## 1a. Evidence-mapping review

Use this design where the entry triage routes to it. It systematically
searches and records the available comparative evidence and its gaps:
planning, searching, deduplication and record keeping follow §1's steps 1–3
unchanged, because the map's value is the completeness and traceability of
what was found.

Screening is satisfied by single screening with second-reviewer adjudication of
uncertain records; this replaces §1's step 4. Retain the screener's decision,
each adjudicated record and its reason. Exclusions and the record/report/study
flow are reconciled as in §1's step 5, against this design's criteria.
Charting replaces the result-level extraction of §1's step 6: record for
each included study its question, population/unit, compared options, outcomes
reported, design and source location, at the level the map needs to show where
evidence exists and where it is missing. A direction with no eligible study is
a finding of the map, not an outstanding obligation. §1's step 7 is not owed:
the map carries no pooled effect estimate, ranked comparison or certainty
rating, and its text must not imply one, so the bias and synthesis owners of
§3–§6 receive no work. §1's step 8 applies unchanged — integrate the method
work into the research report, review it independently under the §7 records
and review section, return missing steps to their owner, and continue through
the existing research handoff.

Report the design as an evidence map under scoping-review conventions rather
than as a systematic review, and state that design in the report. §2 still
governs what the report must expose, read against this design: the two
screening stages its information-sources-and-selection row asks for are
satisfied by the single screening with its adjudications, its appraisal and
individual-results row by the charted entries, and its synthesis-and-certainty
row is not owed. The applicable reporting checklist is
[PRISMA-ScR](https://www.prisma-statement.org/scoping) rather than PRISMA
2020. In §7, the screening record holds the single decision plus each
adjudicated record, the charted entries stand in for the extraction record,
and the bias, synthesis and certainty records are not owed. Findings are
stated as what evidence exists, its shape and its gaps.

## 2. PRISMA reporting

[PRISMA 2020](https://www.prisma-statement.org/prisma-2020) is reporting guidance,
not a quality score. For a selected systematic review, describe actual searches,
selection, extraction, appraisal, synthesis and limitations in readable prose.
An evidence-mapping review reports the same content under the substitutions
§1a states, with PRISMA-ScR as its checklist.
Use its applicable reporting items and explain omissions. Avoid claiming full
compliance from a checklist alone. The main report should expose:

| Report content | Supporting work to link |
|---|---|
| Question, scope and performed methods | Accepted plan and explained amendments |
| Information sources and selection | All executed search strategies, deduplication and both screening stages |
| Included studies and exclusions | Characteristics, full-text exclusions with reasons, reconciled record/report/study flow |
| Appraisal and individual results | Original locations, extraction, result-specific bias judgments |
| Synthesis and certainty | Pooling decision, calculations or structured alternative, sensitivity, outcome certainty |
| Interpretation and limitations | Contradictions, missing evidence, method deviations and their effects |

Include complete queries for all searched databases, registers and websites,
with filters and limits; a single example query is insufficient. The
[expanded checklist](https://www.prisma-statement.org/s/PRISMA_2020_expanded_checklist-yc78.pdf)
and [PRISMA-S](https://www.prisma-statement.org/prisma-search) provide details.
Flow totals derive from saved decisions, including separate counts for records,
reports and studies. An illustrative flow diagram does not replace that work.

## 3. RoB 2 — randomized intervention results

Read the [Risk of Bias Agent](../agents/risk_of_bias_agent.md) for instrument
selection, result specification, signaling questions, independent checking and
return criteria. Obtain the applicable
[official RoB 2 tool and guidance](https://www.riskofbias.info/welcome/rob-2-0-tool),
including cluster or crossover variants where appropriate. Preserve the exact
version and result being assessed; a whole-paper quality badge is insufficient.

## 4. ROBINS-I and other study designs

ROBINS-I concerns non-randomized studies of interventions, not every
non-randomized design. The bias owner selects a suitable instrument or explains
why none fits and evaluates the specific limitations with located evidence.
Check the [official ROBINS-I V2 page](https://www.riskofbias.info/welcome/robins-i-v2)
and chosen guidance at use: the November 2025 release was identified as a draft
for follow-up/cohort studies. Versions change domains and algorithms; record
the selected version and avoid mixing its questions with an older scoring rule.

## 5. Quantitative synthesis and heterogeneity

The [Meta-Analysis Agent](../agents/meta_analysis_agent.md) owns feasibility,
effect extraction, model choice, computation, sensitivity and non-pooling
synthesis. Its input includes the actual data and bias judgments, not only
summaries. Return pooled results only for a defensible shared question and
compatible estimates, with dependence handled explicitly.

Heterogeneity interpretation considers effect directions and magnitudes,
measurement, design and context alongside Q, I² and tau². Statistical thresholds
alone do not establish comparability or choose a model. Report uncertainty and
small-study limits; few studies can make heterogeneity estimates unstable.
Consult [Chapter 10](https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current/chapter-10)
for the actual analysis and justify any unavailable statistic rather than
inventing it. An unsuitable pool returns a reasoned alternative synthesis, not
an empty quantitative-results section.

## 6. GRADE and certainty of evidence

Assess certainty for each selected outcome/claim, including outcomes without a
pooled estimate. Determine applicability before choosing GRADE; use a suitable
approach and stated limits for other evidence types. The synthesis owner reads
[Chapter 14](https://www.cochrane.org/authors/handbooks-and-manuals/handbook/current/chapter-14)
and records the chosen approach, starting point, judgments and resulting level.

For GRADE, explain risk of bias, inconsistency, indirectness, imprecision and
missing-result/publication bias against the contributing evidence. Explain
applicable upgrading considerations. Make any rating change explicit and avoid
double-counting the same limitation. The conventional observational starting
point and the ROBINS-I-integrated approach differ; state which is used and why.
Reasons depend on the outcome, evidence contribution and meaningful decision
thresholds, not a majority of studies or a mechanical I² cutoff. Preserve
judgments that do not change the level when they materially affect interpretation.

Finish with an outcome summary that links the estimate or alternative finding,
contributing studies, full appraisal, rating reasons and implications. Missing
evidence remains uncertainty; an inconclusive result is not evidence of no effect.

## 7. Working records, report, review and consumption

Use ordinary files in the task workspace. These compact templates describe
needed information, not a mandatory format, filename, row count or new schema.
Adapt columns to the study design and keep actual evidence in every judgment.

| Record | Information to preserve |
|---|---|
| Search and deduplication | Source/date/query/limits; returned record and source location; retained duplicate counterpart and decision reason |
| Screening | Record/report/study identity; stage; each independent decision; eligibility reason/location; reconciliation and final disposition |
| Extraction | Study/result; variable/value/unit/denominator/time; original locator; transformation; independent check and missing data |
| Bias | Study/result; tool/version or inapplicability; required answers/evidence; domain/overall judgment and effect on use |
| Synthesis | Outcome/comparison; included and omitted data; pooling rationale; method/software/version/options; actual outputs and sensitivity |
| Certainty | Outcome; evidence base; approach/starting level; each reason and rating change; final certainty and implication |
| Review and repair | Report version; located defect and evidence; responsible work; correction or unresolved limitation; independent recheck |

The compiler reads these records and the calculations, presents their material
findings in the report, and links all supporting files. Distinguish source facts,
computed values, assumptions and inference. Report planned steps not performed
and their consequences; citing this toolkit does not perform them.

Independent internal reviewers receive the accepted plan, report, originals,
screening decisions, extraction, appraisal, calculation inputs/code/output and
certainty reasoning. They open the full relevant inputs, reconcile selection
counts, check exclusions, trace judgments and rerun material calculations.
They test omitted steps, wrong denominators/effect direction, incompatible
pooling, hidden dependence and conclusions stronger than the evidence. Findings
locate the defect and its effect, rather than requiring a fixed number of issues.

Repair evidence at retrieval/extraction, judgments at their method owner and
claims in synthesis/reporting. Recompute affected estimates and sensitivity
results; the independent reviewer checks the new files against the original
finding. A supported decision not to pool can complete the selected assessment;
unperformed required screening, wrong material arithmetic or an unjustified
core conclusion cannot be cured by a generic limitations paragraph.

Return the complete readable materials and review history with the research
report.
The consumer opens the returned report, original-content locations, full method
records, code/data/results and review/repair files. Missing inputs return to
research; ordinary supplementation retains approval and reopens affected review.
The same material supports later Paper work without claiming that composition
or five-seat final review has already occurred.

## 8. Software and execution

Before calculating, inspect the task environment and existing tools, installed
versions and their official documentation. Reuse a suitable mature computation
library; standard-library arithmetic is appropriate for simple extraction and
denominator checks. Do not implement a general meta-analysis library to avoid
checking available tools. A needed unavailable computation remains pending until
an appropriate tool is available or a professionally justified alternative fits
the accepted question. Tool absence alone does not make pooling scientifically
inappropriate.

| Candidate capability | Official reference and selection concern |
|---|---|
| R `metafor` | [Model reference](https://wviechtb.github.io/metafor/reference/rma.uni.html); choose the model, variance estimator and inference suited to the data |
| Python `statsmodels.stats.meta_analysis` | [combine_effects](https://www.statsmodels.org/stable/generated/statsmodels.stats.meta_analysis.combine_effects.html); confirm installed-version API, required variances and output inference |
| Existing reference manager or screening tool | Retain original records and independent decisions in a readable export; a tool's label does not establish their quality |

Preserve input data, executable commands or script, software version, options,
output and reasons for exclusions/transformations in the workspace. Run the
calculation, then check a key estimate independently against originals and the
specified formula or another established implementation. Record any numerical
disagreement and resolve its cause before reporting. Successful execution alone
does not establish correct extraction, a suitable model or reliable conclusions.
