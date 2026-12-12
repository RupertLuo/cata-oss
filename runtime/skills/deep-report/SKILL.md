---
name: deep-report
description: Use only when the user explicitly invokes `$deep-report`. Never select this skill based on task content, keywords, or inferred intent.
metadata:
  short-description: Heavy academic research pipeline
---

# Academic Pipeline

Use this skill for a complete research-to-delivery run. The Pipeline coordinates
three professional owners; it does not perform or expose their internal work.

Language: unless the user asks for another language, all user-facing output of
this run, including confirmations, the research report and the delivered
manuscript, is written in Simplified Chinese; quoted source text, proper names
and citation entries stay in their original language.

## Required reading

Read these files completely before acting:

1. [`agents/pipeline_orchestrator_agent.md`](agents/pipeline_orchestrator_agent.md)
2. [`references/pipeline_state_machine.md`](references/pipeline_state_machine.md)

When Runner reports `invoke_preflight`, read
[`references/base_preflight.md`](references/base_preflight.md) and complete its
actual host checks. A base PASS stops at `invoke_document_preflight`; PLAN remains
closed until the document Preflight also passes. Then read and execute
[`references/document_preflight.md`](references/document_preflight.md); inspect
all host Skill lists and the complete instructions for only the relevant Skills,
then inspect all returned page images before recording PREFLIGHT ready. This host
discovery supplies external document, pagination, data, and other tool capabilities;
it never selects a Deep Research, Paper, or Reviewer owner.

## User confirmation points

Use `runtime/runner.py` as the only persistent state writer. Start with the
user's request file, then obey `next_action`: call the named owner, wait for its
actual result, and record that result. The run has three user confirmation
points: the research plan confirmation, the research results confirmation and
the chapter allocation confirmation. `awaiting_plan_approval` and
`awaiting_external_input` are statuses, not stages; owners may return
`needs_user_input`.

At the research plan confirmation, present the actual plan and do not enter
research until Runner has stored the user's reply to that exact plan version with
`reply --decision --plan-version`: record `approve` when the user accepts every
provisional value and `reject` when the user changes any answer. The RESEARCH
section of the [orchestrator](agents/pipeline_orchestrator_agent.md) covers the
other two confirmation points and what counts as the user's reply.

Treat this loaded `SKILL.md` as the package anchor. Runner resolves each owner
from the corresponding relative link below and returns that exact `SKILL.md` path
in `resources`. Read that file completely and follow its required links relative
to its own directory. Never search the host globally for another Skill with the
same name. If the linked owner or one of its required package resources cannot be
read, retain the exact path and use the existing technical stop and recovery
route; do not substitute an external installation.

Owners are:

- [`deep-research`](modules/deep-research/SKILL.md) for PLAN and RESEARCH;
- [`academic-paper`](modules/academic-paper/SKILL.md) for COMPOSE and FORMAT;
- [`academic-paper-reviewer`](modules/academic-paper-reviewer/SKILL.md) for REVIEW;
- Pipeline only for PREFLIGHT and DELIVER mechanical checks.

Do not select or track owner-internal agents, seats, workstreams, revision steps,
word/page/image quotas, or scale remedies. RESEARCH reports the rounds already used
in its current research work batch with `--research-rounds-used` and that batch's
current limit with `--research-limit`. REVIEW reports the caller-supplied external round already started
by Runner; it cannot increase or skip that number. After a completed REVIEW
`repair`, record `--work-ended`. If fewer than two external rounds have ended, use
`start-external-revision` before invoking the root Research or Paper owner. That
atomic action requires the next round, saved professional result, root owner and
resume stage; it also opens the matching Paper batch and research work batch at
zero. Any REVIEW synthesis that actually returns `pass` or `blocked` with
`--work-ended` advances to FORMAT, whichever round it belongs to; the second
re-review's actual `repair` return also ends professional repair and advances to
FORMAT without a third round. Identical starts replay without
change, while a changed input, active round, skipped round or round above two is
rejected.

Each COMPOSE invocation and return carries the current Paper work batch (`0`, `1`,
or `2`) and that batch's started internal count. Runner preserves these values
without observing owner-internal events or inferring why a professional round was
needed. COMPOSE `--work-ended` may hand a real `ready`, `blocked`, or research-rooted
`repair` judgment to REVIEW after the professional batch actually ends. REVIEW
`--work-ended` records that its required opinions and synthesis actually returned;
pending, technical failure, or user input never ends the active round. Neither flag
turns a professional judgment into PASS. Do not infer professional PASS from file
existence or tool success.

An external round ends only when its re-review opinions and synthesis actually
return. RESEARCH never uses `--work-ended`; its returns inside an active round,
including pending, timeout, technical failure, blocked and user-input returns,
keep that round active. A material plan change ends any active external round
without refunding its started count.

For expected behavior, read exactly the example relevant to the current case:

- normal completion: [`examples/complete-owner-route.md`](examples/complete-owner-route.md)
- stopped work and recovery: [`examples/owner-recovery.md`](examples/owner-recovery.md)
- controlled cross-skill execution: [`examples/actual-cross-skill-initial.md`](examples/actual-cross-skill-initial.md)
  and [`examples/actual-cross-skill-recheck.md`](examples/actual-cross-skill-recheck.md)
