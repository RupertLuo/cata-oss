## Research Plan semantics

The public Pipeline validates and stores the plan as an ordinary versioned
document. The plan must make these commitments explicit and internally coherent:

- objective, questions, operational definitions and inherited scope;
- decision use, audience, language, authorization and expected effort;
- product/category inclusions and exclusions, geography, customer/user/payer,
  focal entity, currency, unit, observation period, as-of date and forecast
  horizon where applicable;
- methods and workstreams with rationale, dependencies, question links, source
  families, calculation needs, owners and completion conditions;
- both academic and market work, without a fixed side ratio, method quota, or
  research-material word target;
- evidence, freshness, original-reading, independent-corroboration, citation,
  gap and stopping rules;
- growth, share, price, cost, timing and competition assumptions where they
  affect a market conclusion, each with its proposed basis;
- the question candidates and FINER reasons, Socratic challenge, Architect
  blueprint, pre-confirmation market advice, and Devil's Advocate finding,
  repair and successful recheck that produced the presented plan;
- core and supporting requirements, with every core requirement answerable and
  owned; and
- the boundary against new human-participant data collection, while permitting
  appraisal of published studies and already-collected user material with
  provenance and permitted use.

The plan saves the request interpretation and interpretation questions with the
plan version presented to the user, as two non-commitment top-level fields:
`request_interpretation`, an array whose items carry `item`, `value` and
`source`, with `source` one of `user_stated`, `directly_derived`,
`plan_supplied` or `suite_default`; and `interpretation_questions`, an array
whose items carry `question`, `provisional_value` and `alternatives_effect`.
Neither field is one of the commitments above.

The 200000-word manuscript is a Manuscript scale directive rather than one of
those commitments. Inside Deep Research its only consumer is the Research Architect,
which uses it in the plan-build action to decide how wide and how deep
the plan reaches across those two sides. It stays in the plan's objective and
effort statements so the user reads it at confirmation and Paper inherits it,
and it is no completion or blocking condition at any stage, and Deep Research
adds no research for it. Deep
Research's internal review never judges scale support. Measuring and recording
the body length belongs to Paper's internal assessment, which has a manuscript
and a counter; Deep Research's review stage has neither.

Every workstream carries a closable completion condition: it states what counts
as done together with what to do when the evidence proves objectively
unobtainable — record the insufficiency, withdraw the claims that depended on
it, and retain the gap. Test each condition by putting the question to it — if
this proves objectively unobtainable, what must the research do to complete
this condition? A condition
that cannot answer it fails and does not enter the accepted plan. Withdrawing a
claim whose evidence proved unobtainable, and recording its gap, is not a
defective handoff; a missing core source, erroneous material calculation,
unperformed necessary method or unsupported core inference still blocks handoff
and cannot be renamed a bounded gap or cured by a limitations paragraph.

Each method obligation carries a bounded method scope settled before the user's
confirmation, in whichever form fits how its size is determined, and the
Research Architect states that form with the obligation. Where the size follows
search results, a pre-confirmation pilot over 20–30 records measures three
rates — the relevance rate of the search results, the obtainability rate of the
target full texts and
the per-item processing time — and the processing ceiling follows from those
measured rates and the authorized effort. The plan presents a budget reconciliation inside the
research plan confirmation, placing the derived processing capacity beside the
question's structural breadth; that presentation is not a further confirmation
point and does not change what the research plan confirmation means.

Machine validation can reject an incomplete structure; it cannot prove that a
method is suitable, a source supports a claim, or the research is complete.
