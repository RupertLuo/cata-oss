# Complete owner route

Runner starts at `PREFLIGHT`. The Orchestrator runs the fixed base sample, uses
the host to inspect its chart and prove source access and independent contexts,
then completes the document Preflight. Only then does it record Pipeline preflight
ready, ask Deep Research for the plan, save it, and present it. After Runner stores
the user's approval of that exact version, the Orchestrator calls Deep Research.
Deep Research stops at the research results confirmation; the Orchestrator shows
its result correspondence unchanged, saves the user's reply with `reply --reply`,
and invokes Deep Research with that reply, which returns `ready`. Academic Paper
then stops at the chapter allocation confirmation; the Orchestrator shows its
chapter correspondence unchanged, saves the user's reply with `reply --reply`, and
invokes Academic Paper with that reply, which continues drafting and returns. The
Orchestrator then calls Academic Paper Reviewer and Academic Paper in sequence. It
records `ready`, `ready`, `PASS`, and a separate readable FORMAT result containing
actual Markdown, DOCX, and PDF paths after technical conversion and full inspection
are both complete. An `inspection_required` conversion remains FORMAT incomplete.
Pipeline then records delivery ready without replacing those accepted paths;
Runner reports `completed`.

The Deep Research returns include the rounds used in their research work batch and
that batch's limit; the Paper returns include their actual internal rounds used.
The initial Reviewer return reports external round zero and uses `--work-ended`
after all required opinions and synthesis return. A `PASS` then reaches FORMAT
without starting a repair round. These totals are history, not evidence that the
professional work was adequate.

If external round two instead returns `REPAIR` or `BLOCKED`, Runner retains that
result and its unresolved effects, clears the active repair stop, and reaches the
same FORMAT action without inventing PASS or a third round. Formatter receives the
actual professional end basis. After its three formats and checks are ready,
DELIVER returns links to those accepted files, states the real professional result,
and links the existing full result for any unresolved locations and effects. With
no unresolved findings, the reply omits an empty findings table.

At no point does the Orchestrator select research workers, writing steps, or
review seats.

For each professional call, the Orchestrator reads the exact owner path that
Runner reports in `resources`, then follows that owner's relative package links.
A host registry may contain an older Skill with the same name; it is not an owner
candidate. Host-wide Skill discovery remains available during Preflight for
external Word production, pagination, data, and other tool capabilities.

In a materialized installation, this same route starts from the package-root
`SKILL.md` and `runtime/runner.py`; its Deep Research, Paper, and Reviewer inputs
resolve below `modules/`. Renaming or moving the installation directory changes no
professional content or task state, and the task workspace remains outside the
installed Skill. If one of those linked owner resources is missing or unreadable,
the call records that exact path and follows the existing technical recovery
route; it never substitutes the host's older same-name installation.
