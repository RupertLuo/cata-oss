# Writing Plan — reproducing two `metafor` log risk ratios

## Actual inputs read

- [Research report](../../../deep-research/examples/academic-review-fixture/research-report.md)
- [Research materials](../../../deep-research/examples/academic-review-fixture/research-materials.md)
- [Source record](../../../deep-research/examples/academic-review-fixture/source-record.json)
- [Calculation output](../../../deep-research/examples/academic-review-fixture/calculation-output.json)
- [Independent review](../../../deep-research/examples/academic-review-fixture/independent-review.md)

## Intake Interpretation

- **Accepted question and decision**: research-materials “已接受问题与回复” records
  the narrow two-row reproduction plan and the exact approval reply; Paper inherits it
  without another interview.
- **Purpose and scope**: reproduce two public `dat.bcg` rows at one fixed commit and
  explain the interpretation boundary. A systematic review, clinical inference, RoB,
  GRADE and pooling-fitness judgment are excluded.
- **Authorization and effort boundary**: use the supplied public fixed-source package;
  do not collect human data or expand retrieval into an unapproved clinical review.
- **Actual reusable material**: two source rows, formula locators, executable standard-
  library reproduction, full-precision output, independent recomputation, explicit
  `cannot_verify`/`do_not_pool` paths and one closed interface repair.
- **Unresolved constraint**: original-study design information is absent. It does not
  block the accepted method answer and remains a boundary on clinical interpretation.

## Literature Position and adequacy assessment

The approved question is limited to reproducing the first two public `dat.bcg` rows'
log risk ratio and sampling variance at fixed `metafor` commit
`7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319`. It does not perform a systematic
review or support BCG clinical effectiveness, RoB, GRADE or study-pooling fitness.
The closest authority is the package's own locked README and `R/escalc.r`; the
contribution is an independently checked method reproduction plus a precise boundary
between mechanical pooling and defensible evidence synthesis.

For the accepted method question, source coverage is adequate: the locked README
provides data, direction and displayed results; `R/escalc.r` provides the operative
formula; independent execution checks the calculations. The Aronson (1948) and
Ferguson & Simes (1949) labels and counts do not provide full study methods. Therefore
the same material is deliberately inadequate for comparative clinical literature
positioning, bias assessment or an effectiveness conclusion; no novelty or absence
claim is made beyond the fixed package and 2026-09-07 freshness pass.

## Detailed outline

### 1. Question and fixed authority

- **Purpose**: state the narrow reproducibility question and version boundary.
- **Content/main claim**: README.md#L69-L70 supplies two rows and
  README.md#L85-L98 supplies treated/control direction.
- **Evidence/material**: source-record plus locked README/DESCRIPTION locators.
- **Opposition/limits**: a package label alone cannot prove the data or version; the
  fixed commit and exact lines are load-bearing and any mismatch blocks reproduction.
- **Reusable/writing work**: reuse the source identity and two input rows; draft the
  opening question and version note with one pointer to Appendix A.
- **Transition**: fixed inputs make the row-level formula audit possible.

### 2. Formula and execution method

- **Purpose**: explain `yi=ln[(a/n1)/(c/n2)]` and its large-sample variance.
- **Content/main claim**: the locked `R/escalc.r#L329-L354` and independently written
  standard-library reproduction use the same non-zero-cell formula.
- **Evidence/material**: `reproduce.py`, source-record and calculation-output.
- **Opposition/limits**: reversed groups change the sign, and zero cells require a
  predeclared correction; the accepted non-zero rows do not test that branch clinically.
- **Reusable/writing work**: reuse the displayed formulas and failure checks; explain
  field mapping before showing output.
- **Transition**: the explicit mapping permits comparison with displayed results.

### 3. Reproduced row results and mechanical common effect

- **Purpose**: present row results, weights, common-effect calculation and Q statistic.
- **Content/main claim**: both rows match README to four decimals; the two-row common
  effect is a method demonstration, not an evidence-body result.
- **Evidence/material**: research-report results and independent-review recomputation.
- **Opposition/limits**: an interval excluding one may look clinically persuasive,
  but selecting two of thirteen rows supplies neither a review sample nor pooling fitness.
- **Reusable/writing work**: reuse the full-precision result table and independent
  values; format the method demonstration separately from interpretation.
- **Transition**: numerical success makes the interpretation boundary load-bearing.

### 4. Interpretation limits and falsification paths

- **Purpose**: prevent algorithm reproduction from becoming a clinical claim.
- **Content/main claim**: missing original-study comparability, RoB and complete search
  prevent clinical pooling; zero cells, overlap or direction changes can invalidate
  the current calculation or interpretation.
- **Evidence/material**: research-report “反证、不能合并与不能核验”; independent review.
- **Opposition/limits**: a non-significant `Q(1)` does not prove homogeneity; PICO,
  overlap, RoB, GRADE and complete selection remain unavailable.
- **Reusable/writing work**: reuse the falsification paths and conclusion boundary;
  write the closing answer without a clinical effectiveness claim.
- **Transition**: conclude with exactly what was and was not reproduced.

### Appendix A — calculation record

Carry both 2×2 rows, formula implementation, full-precision results, source-version
locators and the three-row/zero-cell failure checks. The body keeps the formulas and
interpretation limits needed to understand the conclusion.

## Requirement and material map

| Accepted requirement | Planned location | Actual material | Adequacy |
|---|---|---|---|
| Reproduce two `yi`/`vi` rows | §§1–3, Appendix A | source-record rows, README/formula locators, calculation-output, independent review | sufficient |
| Show mechanical two-row effect | §3, Appendix A | `log_rr=-1.3250034422448758`, Q(df=1) and independent recomputation | sufficient as method demonstration only |
| Bound interpretation | §4 | thirteen-row truncation, missing study methods, RoB/GRADE and pooling assumptions in report/materials/review | sufficient to reject clinical inference |

## Drafting handoff

The four sections can be drafted directly from the named locators. No unresolved
research input prevents the narrow method-reproduction answer; any clinical claim
would instead require a separately accepted full evidence-synthesis plan. The
automatic result in `pure-academic-challenge.md` is `PASS` for this accepted scope.
