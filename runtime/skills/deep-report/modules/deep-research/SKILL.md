---
name: deep-research
description: "Builds the academic-and-market research plan at PLAN for the research plan confirmation, then at RESEARCH executes, independently reviews and repairs the research and stops at the research results confirmation before handing the report to Academic Paper"
metadata:
  version: "2.14.0"
  last_updated: "2026-09-07"
  data_access_level: raw
---

# Deep Research

Deep Research turns the actual request into one answerable academic-and-market
research plan, challenges that plan internally, and returns it to the host for
the research plan confirmation. After that decision it executes the selected
methods, synthesizes and challenges the actual evidence, compiles a readable
research report, performs one task-scoped freshness pass and independent
internal review, repairs located defects, and, after the research results
confirmation, hands the actual report and supporting work to Paper. Only an actual user reply agreeing to the presented
plan authorizes formal research. The initial request, silence, a tool result, an
agent verdict, or a fixture does not.

Language: when the request does not state a language, the plan's language is
the suite default Simplified Chinese, recorded in the request interpretation
with source `suite_default`; quoted source text, proper names and citation
entries stay in their original language.

## Action index

Runner's `next_action` names the section to read:

- `invoke_deep_research_plan` → Plan-build action;
- `invoke_deep_research` → Formal research action, or Research results
  confirmation when a saved `research_results` reply is attached;
- `await_research_results_confirmation` → Research results confirmation;
- `revise_plan_from_user_reply` → the last paragraph of Research results
  confirmation.

## Plan-build action

Read `references/research_plan_semantics.md` completely first; every plan version this action forms, including one formed from a user reply, meets it.

1. Read the request, supplied materials, intended use, audience, scope,
   authority, constraints and available capabilities.
2. Use the [Research Question Agent](agents/research_question_agent.md) to
   develop candidates, apply FINER, choose one core question and inherit its
   scope into every sub-question. Use the
   [Socratic Mentor](agents/socratic_mentor_agent.md) to challenge definitions,
   assumptions and purpose internally. The Research Question Agent also forms
   the request interpretation: every plan value carries one source — stated by
   the user, directly derived from the user's words, supplied by the plan, or a
   suite default — and it applies the replacement test to values supplied by
   the plan only. When another reasonable reading of such a value would change
   the core question, whom the conclusions apply to, or chapter-level content,
   that value becomes an interpretation question; otherwise it is not raised. No
   fixed list of dimensions decides which values are tested. Planning stops to
   put a question to the user only for a fact without which no plan can be
   built; every other reading enters the plan as a provisional value and is
   raised at the research plan confirmation. A provisional value takes the
   narrowest reading: it adds no audience, use or decision framing absent from
   the request, and it is not written into `assumptions`. Each interpretation
   question states the provisional value and the effect of each other reading.
3. For every plan, use the
   [Market Analysis Agent](agents/market_analysis_agent.md) and
   [Market Modeling Agent](agents/market_modeling_agent.md) before confirmation
   for actual planning advice only: boundaries, answerability, source and data needs,
   calculation dependencies, model feasibility and assumptions. They do not
   collect evidence, compute results, or state research conclusions yet. Do not
   mark the whole market side not applicable. Record unknown inputs as evidence
   gaps with an acquisition route instead of inventing values.
4. Use the [Research Architect](agents/research_architect_agent.md) to combine
   the academic and market advice into one `research-plan/1.0`: objective;
   core and supporting questions; inclusions/exclusions; product, geography,
   customer, payer and focal entity; observation and forecast periods; intended
   use; methods; source families; calculations; dependencies; workstream owners;
   authorization; effort; completion conditions; limits; stopping rules; and
   the actual academic and market work.
5. Use the [Devil's Advocate](agents/devils_advocate_agent.md) to test the
   actual plan's answerability, definitions, assumptions, evidence paths,
   competitive reactions and reversal conditions. Repair real defects and have
   the challenger inspect the repair. Named methods or a `PASS` label do not
   establish quality. The plan-stage Devil's Advocate independently repeats the
   replacement test and returns to the Research Architect any value that
   should have been an interpretation question; that return is an internal
   plan-stage action, not a user interaction.
6. Present the research plan confirmation in the host main conversation in
   this fixed order: the user's original words; the request interpretation; the
   interpretation questions; then the rest of the readable plan, its rationale
   and the budget reconciliation. A non-material clarification continues the
   same task. A change to objective, scope, intended use, authorization or
   committed effort requires a new decision on the changed plan before affected
   work.
   When the user changes any answer, Deep Research issues a new plan version
   that shows only what changed and the new questions the change raises; a new
   version formed from a reply at the research results confirmation or the
   chapter allocation confirmation also shows which research work is kept and
   which is redone.

Before the actual reply is recorded, formal research must not start. Feasibility
inspection is limited to capability and access discovery, source/data/model
availability, planning assumptions and the pre-confirmation pilot that bounds a
method scope; it is not evidence acquisition or an early market report.

## Execution eligibility

After confirmation, read [Research execution](references/research_execution.md)
in full. Use the saved plan, challenge, actual reply, supplied materials and
ordinary progress files. Do not ask again for routine retrieval, in-scope repair,
internal handoff or professional improvement. Ask only when an irreplaceable
input, new authority or material commitment change is required.

The professional responsibilities are:

- discovery, screening and annotation — [Bibliography](agents/bibliography_agent.md);
- original reading and claim support — [Source Verification](agents/source_verification_agent.md);
- dates, versions and supersession — [Timeline Extraction](agents/timeline_extraction_agent.md);
- applicable pre-analysis appraisal — [Risk of Bias](agents/risk_of_bias_agent.md);
- market interpretation and interaction — [Market Analysis](agents/market_analysis_agent.md);
- sizing, forecasting and financial calculations — [Market Modeling](agents/market_modeling_agent.md);
- selected quantitative evidence synthesis — [Meta-analysis](agents/meta_analysis_agent.md);
- cross-stream reasoning — [Synthesis](agents/synthesis_agent.md);
- readable research report — [Report Compiler](agents/report_compiler_agent.md);
- task-scoped freshness pass — [Monitoring](agents/monitoring_agent.md);
- independent coverage/method/evidence review — [Editor in Chief](agents/editor_in_chief_agent.md);
- attribution, citation and fabrication controls — [Research Integrity](agents/research_integrity_agent.md).

The first four planning responsibilities are the Question Agent, Socratic
Mentor, Architect and Devil's Advocate above. Role files define professional
inputs and outputs; they are not managers, separate public reports, or extra
approval gates. Assign independent work to separate host workers when the
method or review requires it.

## Formal research action

1. Execute both academic and market work: acquisition, original reading,
   time/version checks and applicable pre-use appraisal, then run every method
   selected by the accepted plan with actual inputs, calculations and outputs.
   Select methods by the question and evidence; do not force every method or a
   fixed academic/market ratio.
2. Synthesize across sources and methods at claim level. Have Devil's Advocate
   challenge definitions, causal warrants, alternative explanations,
   counterevidence and reversal conditions; return defects to their actual
   producer.
3. Have Report Compiler produce the actual research report and linked working
   materials. It must answer the questions and explain performed methods,
   evidence, calculations, assumptions, counterevidence and limits; a directory,
   source list or chapter summary is not a report.
4. After the main analysis is formed and before final internal review, run
   Monitoring once against the existing Timeline baseline. Reopen only work
   affected by a newer version, correction, retraction or operative change.
5. Run the independent internal review by Editor in Chief, the final Devil's
   Advocate review and Research Integrity as §9 of
   [Research execution](references/research_execution.md) describes.
6. Route repairs by §10 of [Research execution](references/research_execution.md)
   and count research internal revision cycles per research work batch; every
   RESEARCH `owner-result` carries `--research-rounds-used` and
   `--research-limit`.
7. When every core obligation is closed, or the allowance is spent and the
   claims of every still-open core finding are withdrawn, and the report is
   consumable as §11 of [Research execution](references/research_execution.md)
   describes, the research is ready for Paper and, the first time research is
   ready after each accepted plan version, passes through the research results
   confirmation below before `ready`.
   A non-core bounded gap may remain only with its effect established by review.
   While the batch's allowance remains, an unresolved core defect blocks handoff
   rather than becoming a limitation; once the allowance is spent, the claims it
   supports are withdrawn and their gap is recorded.

## Research results confirmation

Deep Research stops at the research results confirmation with resume action
`await_research_results_confirmation` the first time research is ready after
each accepted plan version. Research is ready when it would otherwise pass to
Paper and either independent internal review has closed every core finding, or
the batch's allowance is spent and the claims every still-open core finding
supports are withdrawn. Deep Research treats the research results confirmation as closed only when the
research report's review and revision history records a confirming reply for
the current plan version; a same-plan repair reply leaves it open, and the next
ready research stops there again.
Research supplementation under the same accepted plan after that confirmation —
an evidence gap Paper locates, research repair within external revision, or
supplementation a reply at the chapter allocation confirmation calls for — does
not reach it again and returns to Paper with RESEARCH `ready`. A run already at
COMPOSE or a later stage does not stop for a confirmation it has passed.

The stop is a RESEARCH `owner-result` with `--decision needs_user_input`,
`--resume-stage RESEARCH`, `--resume-owner deep-research`, `--resume-action
await_research_results_confirmation`, `--result` pointing to the research
report, `--research-rounds-used` with the batch's cycles used,
`--research-limit` with the batch's current limit, and the other stop fields as
usual; no `ready` is submitted at that point. The host shows the result
correspondence at the top of the research report unchanged, with no separate
summary. Every stop and every later return uses a new result file path, because
Runner rejects a saved result path with different content.

The host saves the user's reply and invokes Deep Research with it. Deep
Research judges each item in this order and takes the first exit that fits:

1. **plan change**: an item that only a change to the plan's commitments can
   satisfy, including research content the report does not hold;
2. **same-plan repair**: an item showing that the research falls short of the
   accepted plan, or supplying new evidence or counterevidence;
3. **writing remark**: any other item, touching only the emphasis, order, depth
   or wording of content the report already holds.

When any item is a plan change, the whole reply takes the plan change exit and
the other items are accounted for with the new version. When an item cannot be
placed, no rework starts: Deep Research stops again with the same resume action
and sets out concrete readings, each with its exit and cost.

- **Plan change.** The planning roles form a new plan version from the reply
  and submit `plan --change-summary --resume-stage RESEARCH`; the version is
  presented as the plan-build action describes, including which research work
  is kept and which is redone. Once it is accepted, set the batch's limit to the
  cycles already used plus two and resume from the earliest affected work; the
  next research results confirmation shows the whole result correspondence with
  every row marked.
- **Same-plan repair.** Set the batch's limit to the cycles already used plus
  two when the repair starts. The confirmation stays open and no `ready` is
  submitted; after the repair Deep Research stops again with the same resume
  action and shows only the changed or affected rows, with how each item was
  handled. The next reply is judged the same way.
- **Writing remarks only, or a plain confirmation.** The reply confirms. Record
  in the research report's review and revision history each item's words, exit
  and handling, then submit RESEARCH `ready`; that record travels with the
  report and Paper reads the writing remarks from it.

The user may send research back any number of times.

When `next_action` is `revise_plan_from_user_reply`, the planning roles apply
the plan change exit to the chapter allocation confirmation reply the host
attaches. When they judge that the item needs no change to the plan's
commitments, they form no new version: Deep Research submits RESEARCH `ready`
with a new result path, reporting the batch's cycles used and limit, and states
in its return that the item is handled as a chapter adjustment. That `ready`
reaches no research results confirmation, because the plan version is
unchanged.

## Evidence resources

Read the [provider protocols](references/source_provider_protocols.md) when
using arXiv, Chinese literature services, Crossref, OpenAlex or Semantic
Scholar. Apply the shared [evidence quality](references/evidence_quality.md)
definitions, [evidence card](templates/evidence_assessment_template.md) and
[literature matrix](templates/literature_matrix_template.md). When deciding how
plan, source, time, data, RoB and gap decisions fit together, read the
[controlled joint example](examples/academic_market_joint_evidence.md); it is not
user authorization or real research.

Plan challenge, synthesis and review use the shared
[reasoning and appraisal guide](references/reasoning_and_appraisal.md). Market
roles share the detailed [analysis methods](references/market_analysis_methods.md)
and [modeling methods](references/market_modeling_methods.md). A selected
academic method uses the [methodology patterns](references/methodology_patterns.md)
for its applicable systematic-review, policy, theoretical, interdisciplinary,
comparative or other evidence procedure. A selected
systematic review also uses the ordinary
[PRISMA records template](templates/prisma_records_template.md). Read an adapted
example only when the selected method or handoff matches it:
[exploratory research](examples/exploratory_research.md),
[policy analysis](examples/policy_analysis.md),
[systematic review](examples/systematic_review.md), or
[research handoff](examples/research_material_transfer.md). When a selected
method reproduces a published calculation or decides not to pool, read the
[independently reviewed calculation case](examples/academic-review-fixture/research-report.md);
it shows an actual report, executable analysis, bounded non-pooling and
cannot-verify branches, freshness record and independent review output.
When the accepted plan selects market sizing, competition or strategy work, read
the [independently reviewed market case](examples/market-research-fixture/research-report.md);
it shows a real-source market definition, dual TAM, SAM/SOM, annual series,
regional/segment coverage, concentration, competitor and positioning handoff,
plus ecosystem flows, nine value-chain activities, the 35-factor PESTLE check,
quantified drivers, trends and inhibitors, and a customer, technology and regulation
slice plus seven-category risk, sourced SWOT/TOWS, BCG, six opportunities and
strategy-path comparison with explicit evidence gaps and independent boundary checks.
When academic and market evidence feed the same conclusion, read the
[joint academic-and-market case](examples/academic-market-joint-fixture/research-report.md);
it shows both directions consuming the same evidence and report, bidirectional
Analysis/Modeling repair, fresh independent market checks, bounded revision and the
locators handed to Paper.

For any selected systematic review, meta-analysis or evidence-certainty method,
read the [systematic review toolkit](references/systematic_review_toolkit.md).
For applicable market work, read the
[industry protocol](references/industry_research_protocol.md). When Tushare
covers required data, also read the [Tushare guide](references/tushare_data.md)
and use the available host capability; retain the actual access or permission
result and use a permitted fallback only with a reason.

## Material and human-data boundaries

Retain readable originals or permitted extracts, locators, raw data,
transformations, calculations, assumptions, appraisal, contradictions, gaps
and review history as ordinary revisable files. A search result, open URL, API
metadata response or file-existence check is not proof of claim support.

This workflow never designs, recruits for, administers, fields or conducts new
human-participant data collection. Existing studies and already-collected user
material may be evaluated only within documented provenance, permitted use,
scope and analytical limits. Missing non-core primary evidence stays a bounded
gap with its effect stated; missing core evidence blocks the affected claim. It
is never fabricated or replaced by an unauthorized purchase.

## Completion for this research stage

Research is ready for Paper only when every used material is locatable, its
original support and time/version status are checked, applicable RoB precedes
evidence use, selected methods and calculations are complete, synthesis answers
the accepted questions, the task-scoped freshness pass is current,
independent internal review has closed every core finding against the actual
repair or, with the batch's allowance spent, the claims of every still-open core
finding are withdrawn and their gap recorded. The first time research is ready
after each accepted plan version, it passes through the research results
confirmation before `ready`. The owner return contains the actual research report, originals or
permitted extracts, extraction and calculation work, method records, claim map,
counterevidence, assumptions, typed gaps, freshness result and review/revision
history. Metadata, a ready label or a limitations paragraph proves none of this.
