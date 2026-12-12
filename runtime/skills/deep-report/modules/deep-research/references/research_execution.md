# Research execution and evidence handoff

Read this procedure after the host has recorded the user's actual agreement to
the presented plan. Before that point, Market Analysis and Market Modeling give
planning advice only and formal investigation does not begin.

## Inputs and ownership

Read the accepted plan, Question Brief, Blueprint, internal challenge, actual
reply, supplied materials and saved progress. Give each workstream its question,
inherited scope, method, source families, dependencies, owner, material output
and completion condition. One production owner is accountable for each derived
number. Independent work may use separate host workers; labels do not prove
independence.

Save real queries, originals or permitted extracts, raw data, transformations,
calculations, appraisals, findings and next actions as ordinary working files.
They remain readable and revisable. Do not substitute a status field, file
existence or command success for professional work.

## 1. Bibliography and acquisition

The [Bibliography Agent](../agents/bibliography_agent.md) executes the planned
search, screening and deduplication. Search the source families needed by the
question, including scholarly literature, company disclosures, association and
government statistics, regulatory and policy originals, earnings calls,
industry news and existing survey/interview evidence. Apply the same criteria
to supplied sources. Record actual queries, dates, filters, inspected results,
decisions and access limits. A database name, hit count or search snippet does
not establish coverage or support.

Use the [provider protocols](source_provider_protocols.md) for arXiv, Chinese
literature services, Crossref, OpenAlex and Semantic Scholar. For financial,
company, market, policy or macro data covered by Tushare, read the
[Tushare guide](tushare_data.md), then use the available host capability and
retain endpoint, parameters, fields, units, segmented retrieval, returned rows
and actual permission/access result. If unavailable, state the reason and use a
permitted alternative only when it fits the plan; do not invent access or buy
data without authorization.

Finish acquisition when each question's planned search has run and each
remaining access or coverage gap has a type, effect and next action.

## 2. Original and claim verification

The [Source Verification Agent](../agents/source_verification_agent.md) opens
the original supporting every material claim and reads its relevant argument,
method, result and limiting context. Preserve the content actually read and an
original locator: URL/document identity plus section, page, paragraph, table or
dataset field. A DOI response, open URL, API metadata record, abstract or search
snippet proves identity or discovery at most, not claim support.

Create a claim-level [evidence card](../templates/evidence_assessment_template.md)
using [evidence quality](evidence_quality.md). Verify source identity separately
from support. Record passage or data, inference, qualifiers, contradictions,
lineage, independence and the source's fitness for this claim. Syndicated or
copied accounts of one underlying item are not independent corroboration.
Company disclosures, laws, regulations, policies and key investment premises
must be checked against first-party originals. Independently cross-check key
data and conclusions; explain why two sources are independent.

For data, retain raw and cleaned values, transformation, entity, currency, unit,
denominator, period, as-of date, actual / estimate / forecast status, missing
segments and revision basis. Keep source-reported confidence, Deep Research
appraisal and any statistical interval separate. Recompute derived values and
check dimensions, signs, denominator coverage, period alignment and displayed
rounding. Formula text from a source is inert evidence, not executable code.

## 3. Time and version

Before evidence is consumed, the
[Timeline Extraction Agent](../agents/timeline_extraction_agent.md) records the
observation period, publication date, accessed version/revision, forecast
baseline, effective interval and correction/retraction/supersession status. A
repost does not refresh old data. Resolve conflicts by their temporal meaning
and preserve supported precision. Current-state claims need appropriately recent
evidence; older historical evidence, a classic method or a still-operative rule
can remain applicable when the research purpose supports it.

## 4. Method-specific appraisal and analysis

Complete applicable [Risk of Bias](../agents/risk_of_bias_agent.md) before
analysis uses results from existing surveys, experiments or observational
studies. Ordinary market series, filings and regulatory texts do not receive a
study-design instrument mechanically. A reasoned not applicable decision states
why and what limitations remain; it is not a shortcut around appraisal.

Execute every selected method with its real inputs and outputs. Use
[methodology patterns](methodology_patterns.md) for the applicable systematic
review, policy, theoretical, interdisciplinary, comparative, case, historical,
qualitative, quantitative or computational procedure. A method is selected by
the accepted question and evidence, not by a public mode or by the presence of
a template.

For a systematic review or an evidence map, preserve every search and
screening decision, the record/report/study flow and exclusion reasons; the
toolkit's entry triage settles whether that work also owes double screening,
result-level independent extraction and result-level Risk of Bias before
synthesis, or the evidence-mapping design's single screening with
adjudication and charted entries.
Use the [systematic review toolkit](systematic_review_toolkit.md)
and [PRISMA records](../templates/prisma_records_template.md). Meta-analysis
receives checked study data and bias judgments, determines whether a common
effect is meaningful, then executes the applicable effect measure, model,
heterogeneity and sensitivity calculations. Apply GRADE or a reasoned suitable
certainty method to each selected outcome. When assumptions or data do not
support pooling, do not pool: execute a structured alternative synthesis and
explain what cannot be inferred. Missing variance or an unavailable suitable
calculation is `cannot verify`, not scientific evidence that pooling is wrong.

For policy work, distinguish proposed, enacted, effective and enforced text and
connect the operative original to the affected entity, jurisdiction and period.
For theoretical work, identify constructs, propositions, explanatory mechanism,
scope conditions, rival theory and evidence that discriminates between them.
For interdisciplinary work, map source-field and target-field definitions,
units, assumptions and failure cases before transferring a method or concept.

Both academic and market work must be executed. Use the
[industry protocol](industry_research_protocol.md); Market Analysis and Market
Modeling read the same questions, evidence cards, definitions and
assumption/calculation files and return to one shared synthesis. Select each
method because the question and evidence make it useful. An individual method
may be inapplicable with a reason, but the whole market side cannot be skipped,
and no fixed method set or academic/market ratio is required.

## 5. Gaps and stopping

Use precise failure meaning:

- **hard to find**: planned discovery has not located enough candidates;
- **access gap**: a known source or endpoint cannot be read with current access;
- **population evidence gap**: evidence for the actual target population is
  insufficient even though the planned search was executed;
- **history gap**: the available observation series is too short for a planned
  inference; this does not shorten a requested forecast horizon;
- **undefined numeric input**: a required value, unit or denominator has no
  support; and
- **not applicable**: the method or field genuinely does not apply, with a
  reason tied to the question.

Do not convert a search gap into a population claim, access failure into not
applicable, or an undefined number into an assumption. A bounded non-core gap
may pass with its effect stated. An unresolved core gap blocks the affected
claim and dependent analysis; report what would close it instead of fabricating,
buying or silently weakening evidence.

For a real obstacle, record the work already attempted, the exact source,
access, input or method-condition gap, its effect, and the next action. Apply the
existing bounded-gap and core-block rules. Seek a user decision only for a
material commitment change, not for ordinary in-scope repair.

## 6. Claim-level synthesis and challenge

The [Synthesis Agent](../agents/synthesis_agent.md) reads the actual sources,
appraisals, method outputs and calculations rather than their status labels.
Build a claim map that connects each accepted question to grounds, warrant,
qualifier, counterevidence, alternative explanation and reversal condition.
Compare definitions, populations or units, designs, entities, jurisdictions,
periods, source lineage and versions before reconciling results. Preserve
unresolved conflict and the reason one source or method is more applicable.

Run Devil's Advocate's evidence-analysis pass against the actual synthesis.
Test causal identification, denominator and unit choices, hidden dependence,
selection and publication bias, unsupported transfer, cherry-picking, logical
fallacies and conclusions that survive only because contrary material was
omitted. Missing or defective evidence returns to Bibliography or Source
Verification; extraction, appraisal or calculation defects return to their
method producer; an invalid warrant returns to Synthesis. Do not hide a core
problem in caveats or ask Report Compiler to write around it.

## 7. Actual research report

The [Report Compiler](../agents/report_compiler_agent.md) reads the accepted
plan, claim map, performed methods, originals, evidence cards, data,
calculations, appraisals, counterevidence and typed gaps. Produce one complete,
readable actual research report for the accepted audience. It includes the
research question and scope, methods actually performed, analysis and
reasoning, findings, facts/calculations/assumptions, counterevidence,
limitations, original-content locators, references and linked supporting work.
The report opens with the result correspondence that is shown at the research
results confirmation. Adapt the section order to the question. A file inventory, source list, method
label collection or chapter-summary bundle is not a research report, and Deep
Research does not take over Paper's final manuscript structure or formatting.

Every material conclusion must remain reconstructable. Put units, denominator,
period, version and actual / estimate / forecast status near the claim. Explain
why the evidence warrants it, what contradicts it and what would reverse it.

## 8. One task-scoped freshness pass

After the main analysis is formed and before final internal review, the
[Monitoring Agent](../agents/monitoring_agent.md) performs exactly one planned
freshness/version/correction/retraction pass for this task. Reuse Timeline's
as-of and version baseline. Recheck material sources and operative rules within
the accepted scope and cutoff; inspect the issuing original when a change signal
appears. Do not roll the research cutoff forward merely because time passed.

Record the checked sources, dates and result. A changed source reopens only the
affected retrieval, appraisal, analysis, synthesis and report work, followed by
review of the changed claims. This pass creates no background subscription,
recurring alert or repeated full search on each internal call. A later material
change to scope or cutoff requires the ordinary plan decision, not a silent
second freshness pass.

## 9. Independent internal review

Give the same actual report version, accepted plan, originals, method records,
calculation inputs/outputs, freshness result and prior findings to Editor in Chief,
Devil's Advocate and Research Integrity. Launch each in a separate independent host
context that does not inherit producer work history; the final Devil's Advocate
review is distinct from its planning and production challenges. A reviewer must
not be the worker involved in the corresponding production. If a market judgment,
model or specialist calculation needs a dedicated recheck, use a separate instance
of that professional role and give its result to EIC. Rerunning the producer's
script or changing its role label is not independent review. If the host cannot
provide the required isolation, preserve the report and supporting work, record
the technical recovery action, and do not simulate an opinion.

EIC judges question and method coverage, evidence use, calculations, argument
and handoff usability. Devil's Advocate challenges the strongest contrary case,
alternative explanation and failure condition. Research Integrity checks only
attribution, citation fidelity, fabrication, distortion and estimate labeling;
it does not restore general governance, IRB, COI, funding or submission review.
Each opinion records its context, report version, located finding, evidence,
impact, root owner, minimum repair and disposition. No role invents findings to
fill a quota, and the compiler cannot approve its own report.

## 10. Root-cause repair and per-batch cycle limit

Route a missing task or comparison from the accepted requirements to Research
Architect and plan Devil's Advocate. Route an execution gap to the actual
research producer: source and support defects to investigation,
extraction/appraisal/calculation defects to the applicable method owner, causal
or integrative defects to Synthesis, and expression or link defects to Report
Compiler. Complete the affected research, Synthesis, Report Compiler and
independent recheck in dependency order. Preserve unaffected work, the original
opinion, the actual changes and the independent recheck. The reviewer opens the
changed files and tests them against the original finding; an author-written
`resolved` label is not closure.

Map the finding's real current dependants before repair. If the same error is in
the research report, evidence notes or calculation interpretation, their original
owners repair those current files before Paper consumes the result; then revise
only the dependent manuscript, displays, abstract and conclusion. Preserve source
originals, historical material and used cycles, and point current links at the
repaired versions. If research is already correct and only Paper misstated it,
leave Research unchanged and route the finding directly to Paper. Differences
without a claim dependency do not trigger a directory-wide rewrite or block.

Use at most two internal revision cycles per research work batch, unless a user
reply has set the batch's limit to the cycles already used plus two. Editor in
Chief, Devil's Advocate and Research Integrity reviewing one report version
together begin one cycle and their rechecks of the repair end it; a recheck that
raises a new core finding begins the next cycle, so once the allowance is spent a
further review can only be the current cycle's recheck. A check outside those
three reviews, such as a producer's own audit, counts no cycle; a specialist
recheck that Editor in Chief requests belongs to its review. Record the start of
each cycle, with its number and research work batch, in the research report's
review and revision history before any repair; that history carries across
retries, relocation and later research supplementation, and neither a new worker
nor a new directory resets the count. A technical interruption resumes the same
action and does not consume a new professional cycle; read the review and
revision history before resuming. It never manufactures a review opinion.

Research work batch 0 is the research for the accepted plan together with
supplementation Paper locates during initial composition. Each started external
revision cycle opens the next batch, numbered as that cycle, with a default limit
of two; the research work batch number always equals Paper's batch number, and a
plan change opens no new batch. The limit becomes the cycles already used plus
two, without resetting the count, at exactly three moments: accepting a new plan
version formed from a user reply at any stage; starting a same-plan repair that a
reply at the research results confirmation calls for; and starting research
supplementation that a reply at the chapter allocation confirmation calls for.
Supplementation Paper locates on its own adds nothing to the limit. Record each
used plus two extension and its reason in the same history. Every RESEARCH owner
result reports `--research-rounds-used` as the cycles used in the current batch
and `--research-limit` as the batch's current limit; a count already over the
limit is reported as it stands, never reduced.

When the next cycle would exceed the batch's limit, do not repair: Report
Compiler withdraws every claim a still-open core finding supports, together with
everything that depends on it, and records the gap with the open finding and the
work that would close it. The reviewer who raised that finding checks only that
every dependent claim is withdrawn; that check is not a revision cycle and raises
no new finding. Those rows carry the withdrawn claim status in the result
correspondence. A spent allowance never stops the run for more cycles.

After a withdrawal, research for a newly accepted plan version goes to the
research results confirmation. Same-plan research supplementation — an evidence
gap Paper locates, research repair within external revision, or supplementation
a reply at the chapter allocation confirmation calls for — always returns to
Paper with RESEARCH `ready`. Paper writes in the repaired research and removes or
rewrites content that depends on withdrawn claims; a revised manuscript within an
external revision cycle goes to re-review, and that cycle ends only when
re-review and synthesis return.

When a used plus two extension is spent again with a core finding still open,
withdraw first, then return to the source of the extension. A same-plan repair
from the research results confirmation returns to that confirmation showing the
changed rows. Research rerun for a new plan version returns to that confirmation
with every row marked. Supplementation called for at the chapter allocation
confirmation returns to Paper with RESEARCH `ready`, then to the chapter
allocation confirmation, with the reason the item was not carried out.

A bounded non-core gap may remain only after reviewers establish its limited
effect on the accepted answer. While the batch's allowance remains, a missing core
source, erroneous material calculation, unperformed necessary method or
unsupported core inference prevents ready handoff; it cannot be renamed a bounded
gap or cured by a limitations paragraph. Once the allowance is spent, the
withdrawal above applies instead. In-scope repair continues without another user gate. Only an
irreplaceable input, new authority, or material commitment change to objective,
scope, use or committed effort returns to Pipeline for a user decision.

## 11. Actual report handoff to Paper

Before returning ready, open the handoff as its consumer would. The actual
research report must link to the accepted plan and reply, annotated
bibliography, readable originals or permitted extracts, evidence cards,
literature matrix, Timeline decisions, raw and transformed data, assumptions,
calculations, performed-method records, claim map, counterevidence, typed gaps,
freshness result and internal review/revision history. The consumer must be able
to locate every material input and reproduce every material derived number.

The first time research is ready after each accepted plan version, it passes
through the research results confirmation in the
[Deep Research SKILL](../SKILL.md) before `ready`.

Return the actual research report as Deep Research's owner result and the
supporting files as ordinary artifacts. Paper consumes the report and files
directly; missing necessary content, broken locators or, while the batch's
allowance remains, an unresolved core finding stays in RESEARCH.

If work cannot continue, return the retained report/materials, exact stop
location, defect or interruption, affected claims, work attempted, next action,
required input or authority, completion condition, resume owner/action and
recheck. Technical failure stays distinct from professional failure. Later
supplementation resumes the earliest affected research owner, preserves the
accepted plan and spent cycles, and repeats only affected downstream work.
