# Pipeline control flow

This file is the single authority for Pipeline-level control flow.

## Normal route

```text
PREFLIGHT → PLAN → AWAITING_PLAN_APPROVAL → RESEARCH → COMPOSE
          → REVIEW → FORMAT → DELIVER
```

| Stage | Professional owner | Advance condition |
|---|---|---|
| PREFLIGHT | Pipeline | Base host/runtime checks and the document Preflight are both complete. |
| PLAN | Deep Research | The actual plan is saved and presented. |
| AWAITING_PLAN_APPROVAL | Pipeline | The actual user reply approves the current plan version. |
| RESEARCH | Deep Research | The owner returns the actual independently reviewed research report and its readable supporting work as ready. |
| COMPOSE | Academic Paper | The owner returns ready, or marks its real ready/blocked/repair result `--work-ended` after the Paper batch actually ends, with distinct `--manuscript` and `--assessment` files. |
| REVIEW | Academic Paper Reviewer | Required opinions and synthesis actually return with `--work-ended`. Any REVIEW synthesis return of `pass` or `blocked` with `--work-ended`, in any round, goes to FORMAT. A repair result with allowance waits for an explicit external-revision start, and an actual round-two repair result advances. |
| FORMAT | Academic Paper | Its Formatter returns ready with actual Markdown, editable DOCX, LaTeX formal PDF, and complete content/page checks. FORMAT `repair` returns to COMPOSE for Formatting source repair; the next COMPOSE `ready --work-ended` goes directly to FORMAT without another review. |
| DELIVER | Pipeline | A current REVIEW return has actually ended professional repair, FORMAT is ready, and all three current formats are present. |

Runner alone writes stage state. It validates legal transitions and real files,
but never derives a professional decision from a file, label, or command exit.
The Orchestrator calls one owner, waits for the actual return, then records it.
Owner-internal agents and steps are outside this state machine.

## Cross-owner repair

- A Paper finding whose root cause is missing evidence, data, a model, or
  necessary analysis follows `RESEARCH → COMPOSE → REVIEW`.
- An external writing, argument, citation-expression, figure-expression, or
  abstract finding follows `COMPOSE → REVIEW`.
- Reviewer names the root owner, impact, completion condition, and independent
  re-review scope. It does not call a producer. Paper assessment and Revision
  Coach output cannot close an external finding.
- Repairs update every actually affected research result, forecast, financial,
  figure, summary, risk, recommendation, and central conclusion while preserving
  unrelated valid work. Old materials and opinions remain saved; affected later
  owner results become non-current.

Runner validates only the legal owner sequence and saved mechanical state. The
professional owners decide root cause, repair sufficiency, equivalent repair,
finding withdrawal, and Reviewer seat scope.

## Revision budgets

Runner stores three independent counters in `revision_budgets`: Deep Research
internal revision in the current research work batch, current-batch Paper internal
revision, and started external revision. Each starts with an included limit of two. Research
and Paper owners report their applicable count with `--research-rounds-used` or
`--paper-rounds-used`. Deep Research also reports its batch's current limit with
`--research-limit`, which is valid only for RESEARCH; Runner saves that limit as
reported without comparing it with the used count. A research count above the
limit is recorded as reported and still advances; a count below the saved use is
rejected. Every RESEARCH row carries `research_batch`, and the research work batch
number always equals the Paper batch number. Reviewer reports the current number already started by
Runner with `--external-rounds-used`; it cannot increase or skip that number.
Replaying an identical return is idempotent.

One Paper internal round is one complete finding set, targeted repair, and
independent recheck, regardless of agent, section, or edit count. Paper's initial
work is batch `0`; later Pipeline revision cycles create batches `1` and `2` when
they call Paper. Each batch starts at zero and has a fixed maximum of two. Starting
substantive repair increments that batch; its limited independent recheck returning
ends the same round. Replay, worker changes, supplementation return, technical
recovery, and workspace movement do not reset it. Initial review uses zero
external rounds. After a completed REVIEW synthesis returns executable repair,
`start-external-revision` atomically records round `used + 1` before the first
substantive Research or Paper owner call. Its inputs are the next round, saved
Review result, root owner and resume stage. It accepts only a current executable
repair with no active external round and never accepts a round above two. The
start opens the matching Paper batch at zero, including for a Research-rooted
route, and in the same transaction resets Research to used `0` with limit `2`
for the new research work batch.

The complete start tuple is retained in normal progress. Replaying that exact
historical tuple changes no state even after another round starts. Reusing the
same round with changed evidence, root owner or resume stage, starting while a
round is active, skipping a number, or starting round three is rejected in the
same transaction. Scope preparation, technical recovery and entering re-review
do not start another round. Version, worker, task-directory, stage return, and
material change never reset any counter.

Paper's per-batch limit and Pipeline's external limit are fixed at two.

## Plan changes

The saved plan, version, and verbatim user reply are durable. Replaying the same
reply is idempotent. Expression-only refinement may retain approval only when
objective, questions, scope, use, authorization, effort, requirements, evidence
standards, source strategy, stopping rules, methods, and workstreams are
unchanged. A material change clears approval and resumes from the earliest stage
named by the professional owner; prior results remain saved but affected results
are marked non-current. The same material change discards a pending external
start and ends any active external round without changing the started external
count, external revision starts, Paper batch, Paper budget or research budget.

## Stops and recovery

An owner return without `--work-ended` that is pending, professionally blocked,
technically failed, awaiting external input, or format-incomplete does not advance. A completed
Reviewer `REPAIR` uses `--work-ended`, ends the current active round when present,
and waits for `start-external-revision` before substantive repair. It returns the
root owner, affected scope, minimum completion condition and required recheck. Save completed
artifacts plus location, reason, impact, attempts, next step, completion
condition, resume owner/action, and recheck. Resume that owner action; do not
blindly redo unaffected work or reset used budgets.

Deep Research stops RESEARCH with `needs_user_input` and resume action
`await_research_results_confirmation`; Academic Paper stops COMPOSE with
`needs_user_input` and resume action `await_chapter_allocation_confirmation`.
Runner then reports `awaiting_external_input`, and `next_action` is that resume
action. `reply --reply` saves the user's actual reply, clears the stop, and leaves
`next_action` at `invoke_deep_research` or `invoke_academic_paper`. The reply is
appended to `confirmation_replies` with its stage, confirmation, plan version and
text; approval, plan version, stage, budgets and owner results do not change.
Resubmitting the saved reply after the stop has closed changes nothing. Runner
does not record which exit the owner gives the reply. Runner rejects RESEARCH `ready` when no research results
confirmation reply exists for the current plan version, and rejects COMPOSE
`--work-ended` when no chapter allocation confirmation reply follows the latest
research results confirmation reply.

Paper may return `REPAIR` from `COMPOSE` only for a located evidence, data,
model, or necessary-analysis gap, with Deep Research as the root owner. While
that work is still executable in the batch, omit `--work-ended`; the saved route
is then `RESEARCH → COMPOSE → REVIEW`, and Paper does not silently do new research.
After the batch is sufficient, its second limited recheck returns, or the actual
professional result has no executable repair, COMPOSE uses `--work-ended` with
the complete manuscript, actual assessment, `--paper-batch`, and
`--paper-rounds-used`, naming the two distinct outputs with `--manuscript` and
`--assessment`. Runner keeps a real `blocked` or `repair` result and stop
details in history, clears it as the active stop, and advances to REVIEW. `pending`,
`technical_failure`, and `needs_user_input` cannot use this exit; a pending final
recheck remains in COMPOSE. Reviewer root-cause repair uses that same route for research
defects, or `COMPOSE → REVIEW` for expression, argument, citation, or figure
expression defects. A Reviewer `PASS` also uses `--work-ended`; initial PASS moves
to FORMAT at round zero and re-review PASS moves at its already-started round.
`pending`, `technical_failure`, and `needs_user_input` cannot use this flag and
leave the active round and exact resume action unchanged.

The second re-review's actual `PASS`, `REPAIR`, or `BLOCKED` synthesis ends the
active round and advances to FORMAT. Runner retains the decision, result,
unresolved locations and effects; it clears only the active stop and never creates
a third round. A second-round technical or pending return remains in REVIEW even
though the started count is two.

RESEARCH does not accept `--work-ended` and cannot end an external round. Its
pending, technical failure, blocked and user-input stops keep the active round.

A pure font, representation, pagination, or compilation defect resumes Academic
Paper's FORMAT action with its completed files and page checks retained. A
conversion retry does not consume a professional revision round.

A source issue found by Formatter has two exits. A source defect that prevents
the three formats follows Formatting source repair: FORMAT `repair` with resume
stage COMPOSE, resume owner `academic-paper` and resume action
`repair_source_for_format` clears only FORMAT results and formats, and the
current REVIEW row stays current. While that repair is open, COMPOSE accepts only
`ready --work-ended` with the saved Paper batch and Paper rounds used, or a
`pending`, `technical_failure` or `needs_user_input` stop that stays in COMPOSE.
The ready return goes to FORMAT with every revision budget unchanged; a material
plan change clears the open repair. A professional source issue that leaves the
three formats possible is delivered and recorded in the FORMAT result with its
location and impact, and the Semantic source stays unchanged.

Professional result,
technical status, and FORMAT completion remain separate; DELIVER requires a
current REVIEW row with `work_ended` as the professional end basis, all three
current formats, and the actual FORMAT-ready owner return.

The FORMAT result report is a separate readable file, never one of the three
delivery files. Technical completion with `format_status=inspection_required`
records FORMAT `incomplete`, not `ready`. DELIVER reuses the accepted FORMAT paths
when format arguments are omitted; any supplied path must resolve to its accepted
counterpart, and rejection leaves the accepted progress unchanged.

Technical `pending`, timeout, permission, dependency, and host-call failures
retain the real action and context. They never manufacture `PASS`, `REPAIR`,
`BLOCKED`, or plan approval. A stop records completed work, exact stage/action,
problem and impact, attempted diagnosis, next step, required input/authority,
responsible party, continuation condition, resume owner/action, and downstream
recheck.

An unknown technical failure returns first to its original executor for
diagnosis. If the cause genuinely crosses Skill boundaries, the host may use one
temporary read-only diagnostic context without assuming that executor is
unavailable. Retry only when the cause is known, the action is safe, and a
specific recovery basis exists; otherwise retain the stop. Repeated symptoms
alone neither justify an infinite retry nor create a professional hard stop.
