---
name: academic-paper
description: "Turn reviewed research into a complete Markdown manuscript through structure, argument, professional drafting, citations, internal assessment and revision, then at FORMAT produce the reviewed manuscript as Markdown, editable DOCX and LaTeX PDF."
metadata:
  version: "3.3.1"
  last_updated: "2026-09-03"
  data_access_level: raw
---

# Academic Paper

Academic Paper owns report composition. Its current public integration takes
Deep Research's reviewed report and ordinary supporting files through accepted
requirements, literature positioning, chapter structure, argument construction,
full-text drafting and independent internal assessment and revision.
Pipeline organizes host calls and records progress; Paper makes the professional
writing decisions. This is one stage of the existing research workflow.

Language: write in the accepted plan's language; when the plan uses the suite
default, that is Simplified Chinese. Quoted source text, proper names and
citation entries stay in their original language.

## Action index

Runner's `next_action` names the section to read:

- `invoke_academic_paper` → Research-to-writing action until the writing plan
  reaches the chapter allocation confirmation; Chapter allocation confirmation
  when a saved `chapter_allocation` reply is attached; Professional drafting
  action once the writing plan is confirmed;
- `await_chapter_allocation_confirmation` → Chapter allocation confirmation;
- `revise_manuscript` → Professional drafting action;
- `invoke_academic_paper_format` → Professional formatting action;
- `repair_source_for_format` → Formatting source repair in
  [composition writing](references/composition_writing.md#formatting-source-repair).

## Research-to-writing action

Read [composition planning](references/composition_planning.md) completely when
receiving research, revising a writing plan, or returning from supplementation.
Execute its shared evidence and repair rules through the actual professional roles:
[Intake](agents/intake_agent.md),
[Literature Strategist](agents/literature_strategist_agent.md),
[Structure Architect](agents/structure_architect_agent.md),
[Argument Builder](agents/argument_builder_agent.md), and
[Socratic Challenger](agents/socratic_challenger_agent.md). Each role reads its
required actual materials and returns its own professional result; shared guidance,
role names and successful commands do not establish that work.

Consume the accepted plan and actual authorization context, the current reviewed
research report, references, original-content locations, methods, data and
calculations, counterevidence, limitations and review history. Open the materials
needed to assess and reuse each planned claim. Inherit audience, language, use,
scope, source permissions and effort. Ordinary structure
and configuration decisions belong to Paper and add no user approval gate. The
chapter allocation confirmation below is the only user confirmation point in
Paper's work.

Produce a readable Markdown writing plan, one complete Challenge Report as its
professional adequacy assessment, and Paper's integration record. The plan supplies
literature positioning, section purposes, substantive body allocations under
[composition planning](references/composition_planning.md)'s body target rule,
question-to-evidence mapping, claim-evidence-reasoning chains,
counterarguments, limitations, reusable passages and the argument work still
needed for drafting. Preserve supporting files and ordinary working versions. Run
one complete challenge on the actual combined plan and Argument Blueprint. The
original responsible roles repair its findings from the actual materials, and the
Paper owner integrates the readable plan, supported corrections and unresolved
conditions for Draft Writer. A second independent challenge, recheck or `PASS`
label is not a drafting prerequisite; the one limited recheck below belongs only
to a chapter adjustment. A genuine core research gap still follows
the existing Deep Research supplementation and return conditions.

Keep this planning work inside the Academic Paper owner call; it is not a Pipeline
stage or file-presence gate. After supplementation, read the new report and
underlying evidence, revise the affected structure and argument, and assess the
revised plan against the original finding. In-scope repair preserves the user's
substantive approval and unaffected work.

## Chapter allocation confirmation

Only the Paper owner stops at the chapter allocation confirmation, with resume
action `await_chapter_allocation_confirmation`. Paper stops when the one complete
planning challenge's findings are repaired and integrated and the writing plan
would otherwise pass to Draft Writer, the first time composition reaches that
point after each research results confirmation. Paper treats the
chapter allocation confirmation as closed only when the writing plan records a
confirming reply after the latest research results confirmation; otherwise the
next complete writing plan stops there again. When the
planning challenge calls for research supplementation, Paper stops once that
supplementation has returned and been integrated.

The stop is a COMPOSE `owner-result` with `--decision needs_user_input`,
`--resume-stage COMPOSE`, `--resume-owner academic-paper`, `--resume-action
await_chapter_allocation_confirmation`, `--result` pointing to the writing plan,
`--paper-batch` and `--paper-rounds-used` unchanged from before the stop, and no
`--work-ended`. The host shows the chapter correspondence at the top of the
writing plan unchanged, with no separate summary. After the reply Paper continues
the same writing work in the same batch; the stop spends no Paper internal
revision cycle. Every stop and every later return uses a new result file path, because
Runner rejects a saved result path with different content.

The host saves the user's reply and invokes Paper with it. The Paper owner judges
each item in this order and takes the first exit that fits:

1. **plan change**: an item that only a change to the plan's commitments can
   satisfy, including content the research report does not hold;
2. **same-plan research supplementation**: an item supplying new evidence or
   counterevidence, or showing that a placed result does not hold;
3. **chapter adjustment**: an item that changes only how content the report
   already holds is arranged in the chapter correspondence, such as chapter order,
   merged or split chapters, the central thesis and reader's path, body
   allocations, chapter titles or where a result is placed;
4. **writing remark**: any other item; it leaves the chapter correspondence
   unchanged and passes to drafting.

When any item is a plan change, the whole reply takes the plan change exit. When
an item cannot be placed, no rework starts: Paper stops again with the same resume
action and sets out concrete readings, each with its exit and cost.

- **Plan change.** For a plan change, return a COMPOSE `repair` that resumes Deep
  Research at RESEARCH with resume action `revise_plan_from_user_reply`. Pass
  `--resume-stage RESEARCH` and `--resume-owner deep-research`, keep
  `--paper-batch` and `--paper-rounds-used` as they were before the stop, and omit
  `--work-ended`. It does not use `needs_user_input`, which would stop the run for
  the user again. The Paper batch, the batch's used Paper rounds and the used
  external review rounds stay unchanged. When Deep Research judges that the item
  needs no change to the plan's commitments and returns RESEARCH `ready`, Paper
  handles the item as a chapter adjustment.
- **Same-plan research supplementation.** Return the existing COMPOSE `repair` with
  `--resume-stage RESEARCH`, `--resume-owner deep-research` and the resume action
  already used for research supplementation. After integrating the returned
  research, Paper stops again at the chapter allocation confirmation with the same
  resume action and shows the chapter correspondence again.
- **Chapter adjustment.** The original responsible roles make it and Socratic
  Challenger performs one limited recheck, as
  [composition planning](references/composition_planning.md#chapter-allocation-confirmation)
  describes; Paper then stops again with the same resume action.
- **Writing remarks only, or a plain confirmation.** The reply confirms. Paper
  records in the writing plan how each writing remark is carried out or why it is
  not, and drafting starts from the confirmed writing plan.

The user may adjust the chapter correspondence any number of times.

## Professional drafting action

On `invoke_academic_paper` once the writing plan is confirmed, on
`revise_manuscript`, or on return from drafting-related supplementation, read
[composition writing](references/composition_writing.md) completely first and
execute it through the actual professional roles:
[Draft Writer](agents/draft_writer_agent.md),
[Visualization](agents/visualization_agent.md),
[Abstract](agents/abstract_bilingual_agent.md),
[Citation Compliance](agents/citation_compliance_agent.md),
[Internal Assessment](agents/internal_assessment_agent.md), and
[Revision Coach](agents/revision_coach_agent.md). When the manuscript has figures,
Visualization reads the full
[statistical visualization standards](references/statistical_visualization_standards.md)
and the [VLM figure verification guide](references/vlm_figure_verification.md);
for Market work it also reads the [Market visual generation guide](references/market_visual_generation_guide.md).

Return one COMPOSE `owner-result` containing the actual Writing Plan, complete
manuscript, Citation Assessment, Manuscript Assessment and issue-to-change history.
Pass `--paper-batch` with the current Paper work batch, `0` initially or the `1`
or `2` opened by Pipeline's explicit external-revision start, and that batch's
`--paper-rounds-used`. When the batch is sufficient, the second recheck has
returned, or the professional result has no executable repair, also pass
`--work-ended`, `--manuscript` for the complete manuscript, and `--assessment` for
its distinct actual assessment. Runner then hands the real `ready`, `blocked`, or
research-rooted `repair` result and its unresolved findings to REVIEW.

A genuine research gap that still needs work in this batch remains a stopped COMPOSE
`repair` without `--work-ended`, using the existing Deep Research owner and action.
`pending`, `technical_failure`, and `needs_user_input` never use `--work-ended`;
they keep the same batch and rounds used and resume the same Paper action.

## Completion boundary

A handed-off manuscript is complete prose with its actual Paper judgment, assessment
and unresolved findings after the batch's professional work ended. The fixed five-seat
Reviewer receives the COMPOSE handoff at Runner's `invoke_academic_paper_reviewer`
for its independent initial review and synthesis; Paper handoff does not close those findings or
establish external readiness. Its located external findings return through
Pipeline's saved external-revision start and the same writing and supplementation
procedures. Read original opinions, the
synthesis and submitted manuscript before modifying the affected argument. Save
a new manuscript version and short issue-to-change explanation, retain unaffected
content and preserve the separately used research and Paper internal budgets.
After independent internal assessment, Reviewer determines the fixed-seat scope
and independently rechecks the actual changes. Paper's own assessment does not
replace that re-review. Return the reviewed work to Pipeline's format and final
delivery actions.

## Professional formatting action

On `invoke_academic_paper_format` or recovery of an incomplete FORMAT result, read
[report formatting](references/report_formatting.md) completely and invoke the
[Formatter](agents/formatter_agent.md). Give it the actual professional result and
end basis, unresolved findings, the exact current complete Semantic source and all
linked materials, accepted format and citation requirements, and the successful
document Preflight result. Formatter
receives its selected routes and complete host capability history, including
retained failures. Formatter owns production and full-output inspection;
Pipeline only records its return.

Use the existing `../../scripts/deliver_report.py` conversion entry with the tools,
exact `font_selection`, template, CSL, and Word routes already selected by
Preflight; Formatter must not reopen the default font search. Produce the
actual readable Markdown, editable DOCX, and LaTeX formal PDF. Keep TeX and the
Word pagination PDF as internal materials. Reopen the DOCX, compare all three
formats to the complete source, render the exact final DOCX and formal PDF, and
inspect every page image. A fixed sample, a filename, or partial-page inspection
does not establish format readiness.

Pure font, representation, pagination, or compilation failure resumes FORMAT
with completed work retained. Conversion distortion must be repaired until it
matches the Semantic source. Formatter follows the two source-issue exits in
`agents/formatter_agent.md`. Report the actual professional result, technical completion,
and format completion separately;
return FORMAT `ready` only when all checks, linked reader materials, and all three
actual files are complete. Technical completion with `inspection_required` remains
FORMAT `incomplete` until the actual full-output inspection finishes.

Research Package is the internal, revisable collection of research materials.
There is no Paper-only public mode or routine configuration interview. The
chapter allocation confirmation confirms only the chapter correspondence; it does
not make the writing plan a user-approved outline, and section-level arrangement
remains Paper's decision. Material changes to accepted objectives, scope, permissions or effort
return to Pipeline's actual-user decision boundary. Journal matching, author
declarations, submission administration and the retired lightweight routes remain
outside this product.

The Standalone package carries `../../scripts/deliver_report.py` and the document
Preflight's selected conversion resources for FORMAT. A temporary export
limitation does not invalidate research or its manuscript.
