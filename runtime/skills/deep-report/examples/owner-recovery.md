# Owner failure and recovery

Deep Research returns a technical failure during `RESEARCH`, together with its
completed evidence, failure location, impact, attempted recovery, required
condition, and `resume_research` action. Runner preserves that result without
advancing. The Orchestrator reports the stop and later resumes Deep Research at
the saved action. When Deep Research returns ready, Runner advances to
`COMPOSE`; unaffected preflight, plan, approval, evidence, and budgets are not
recreated.

For a Paper-located evidence gap, the stopped result names Deep Research as the
root owner. Runner routes the retained finding and materials through Deep
Research supplementation and internal recheck, Paper plan/manuscript update and
independent assessment, then Reviewer re-review. An expression-only external
finding returns to Paper and then Reviewer without gratuitous research work.

The three saved counters are independent. After a completed synthesis requests
substantive repair, the Orchestrator records `start-external-revision` before the
first Research or Paper repair call. If Reviewer later times out during that active
round, recovery still reports the same started number; it does not report the next
one. Replaying the identical historical start, including after another round has
started or after moving the task directory, changes no state. Changing its evidence,
root owner or resume stage is rejected, as is starting another round while one is
active. Pending, timeout, permission, and other technical returns keep the same
active round and resume action.

Deep Research stops at the research results confirmation. The Orchestrator shows
its result correspondence unchanged and saves the user's reply with
`reply --reply`; the host session is then interrupted before Deep Research is
invoked. On recovery, `status` already reports `invoke_deep_research` with that
reply as the last `confirmation_replies` entry, so the Orchestrator invokes Deep
Research with it and does not show that confirmation to the user again.
Resubmitting the same reply text changes nothing.

Academic Paper stops at the chapter allocation confirmation. The Orchestrator
shows its chapter correspondence unchanged and saves the user's reply with
`reply --reply`; the host session is then interrupted before Academic Paper is
invoked. On recovery, `status` already reports `invoke_academic_paper` with that
reply as the last `confirmation_replies` entry, so the Orchestrator invokes
Academic Paper with it and does not show that confirmation to the user again.
Resubmitting the same reply text changes nothing.
