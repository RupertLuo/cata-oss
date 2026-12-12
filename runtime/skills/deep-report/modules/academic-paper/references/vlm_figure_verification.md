# VLM Figure Verification Protocol

**Status**: adapted for the current Paper owner
**Used by**: `visualization_agent`, Citation Compliance, Internal Assessment
**Requires**: Multimodal LLM with vision capability (e.g., Claude with vision, GPT-4V)

---

## Purpose

After the visualization_agent generates a figure, an optional verification loop uses a vision-capable LLM to check the rendered figure against the paper's data and APA 7.0 standards. This catches issues invisible in code review: truncated labels, overlapping text, incorrect data rendering, misleading scales.

---

## When to use

- **Recommended**: When figures contain complex data (multi-panel, many categories, statistical plots)
- **Optional**: For simple figures (single bar chart, basic line plot)
- **Required**: An independent human- or vision-capable assessment of every actual
  figure before Paper returns ready. VLM assistance is optional; successful code
  execution and producer self-check are not substitutes.
- **Skip**: When no multimodal capability is available (graceful degradation)

---

## Verification Checklist

The VLM receives the rendered figure image and the source data, then checks:

### Data Accuracy
1. Do the plotted values visually match the source data? (e.g., a bar labeled "45%" should be approximately 45% of the axis range)
2. Are all data series present? (no missing categories or groups)
3. Do error bars / confidence intervals appear correct in scale?

### APA 7.0 Compliance
4. Are both axes labeled with descriptive text and units?
5. Is the legend present and readable (for multi-series)?
6. Does the figure's visible caption paragraph directly below the image start with `Figure N.` or `图 N.`?
7. Are fonts readable at publication size (no text < 8pt)?

### Visual Quality
8. Is any text truncated, overlapping, or cut off at figure edges?
9. Are colors distinguishable (no two series with visually identical colors)?
10. Is the figure free of chart junk (3D effects, unnecessary gridlines)?

---

## Verification Loop

```
Step 1: visualization_agent generates figure code
Step 2: Execute code to render figure image
Step 3: Send figure image + source data + checklist to VLM
Step 4: VLM returns pass/fail for each checklist item
Step 5: If any FAIL:
  - VLM describes the specific issue
  - visualization_agent modifies code to fix
  - Return to Step 2 (max 2 iterations)
Step 6: If all PASS or max iterations reached:
  - Attach verification result to Figure Package
  - Any remaining issues noted in the figure caption
```

**Max iterations**: 2 refinement cycles (3 total renders). If issues persist after 2 fixes, record them as remaining issues in the Figure Package and end the loop.

---

## Output Addition to Figure Package

When VLM verification is run, the Figure Package (from visualization_agent) includes:

```markdown
### VLM Verification
- **Status**: PASS / PASS_WITH_NOTES / NEEDS_REVIEW / SKIPPED
- **Iterations**: [N] (1 = passed first time, N/A if SKIPPED)
- **Issues found**: [list of issues, if any]
- **Issues fixed**: [list of fixes applied]
- **Remaining issues**: [issues that could not be auto-fixed, if any]
```

---

## Figure/Table Trace

The VLM checklist above answers *"does the rendered figure match the source data?"* — a faithful-rendering check. It does **not** answer *"does the caption's interpretation follow from the data, and does the manuscript cite this artifact for a claim it actually supports?"* That is a different failure: a figure can render perfectly while its caption overstates what the data shows, or the manuscript can cite it for a claim the figure does not support.

To make that checkable, the Figure Package carries a `figure_table_trace[]` block — one entry per visual artifact (figure **or** manuscript table) that links the rendered output back to its data and its claims. This is a **prose contract** written by the Visualization Agent and checked by Citation Compliance and the independent Manuscript Assessment; it is not a machine-validated schema or a second control layer.

### Trace block format

```yaml
figure_table_trace:
  - artifact_id: "fig-3"               # figure number or table id, stable within the package
    source_data:
      dataset_id: "abl-n128"           # logical dataset name
      file: "results/abl_n128.csv"     # path or pointer to the raw data
    transformation: {script: "scripts/plot_fig3.py", operation: "mean over 3 seeds; SE bars"}
      # OR a precise manual-derivation pointer, e.g.
      # transformation: "manual derivation: see §4.2 paragraph 2 (mean over 3 seeds, SE bars)"
    caption_claim: "Accuracy improves monotonically with N up to N=256."
    supported_manuscript_claims:                            # claims the figure is cited to support
      - claim: "Accuracy scales with model size up to N=256."   # claim TEXT (+ optional locator below)
        locator: "Results §4.2, ¶3"                              # where the manuscript makes it
    limitations:
      - "Only N=128, 256, 512 tested; the monotonic claim between those points is interpolation."
```

### Field rules

1. **`source_data`** — every claim-bearing artifact must point to a real dataset/file. A figure whose data origin is unstated is untraceable.
2. **`transformation`** — name runnable code and its operation, or a precise manual-derivation pointer naming the section/paragraph and operation. A vague value (`"computed manually"`, `"see paper"`) is not sufficient. Ordinary Paper work does not require a content hash.
3. **`caption_claim`** — the interpretive claim the caption makes. May be **compound** ("accuracy improves AND variance decreases"); Citation Compliance and the independent Manuscript Assessment decompose it into atomic sub-claims before judging.
4. **`supported_manuscript_claims`** — the manuscript claim(s) this artifact is cited to support, each as **claim text + an optional manuscript `locator`** (section/paragraph). It does **not** use a bare claim ID: the `visualization_agent` can run before the draft and its `claim_intent_manifest` exist (figures can be produced alongside the outline, before the prose agents emit the manifest during drafting), so a `(manifest_id, claim_id)` reference would dangle. When a manifest *does* exist (e.g. a revision-stage figure), an entry MAY additionally carry `manifest_id` + `claim_id` to join the scoped key — but the text + locator is the always-available primary. Each listed claim must actually reference the artifact in the manuscript and must not be overstated by it. Citation Compliance and the independent Manuscript Assessment check this **both directions**: every listed claim must cite the artifact (forward), and every **substantive** manuscript use of the artifact must be covered by a listed claim (reverse) — a one-sided trace that declares only the support the author wants seen, while the manuscript leans on the figure for an unlisted claim, is an omission the reverse check catches. Incidental or structural mentions that assert nothing about the data ("see Figure N for the architecture", "results are summarized in Table N", a bare "(Figure N)" pointer) are exempt and must NOT be padded into the trace.
5. **`limitations`** — caveats the scholar knows about the artifact (e.g. "N=3 trials; error bars are SE not SD"). **The agent does not auto-detect missing limitations.** An empty `limitations: []` surfaces a named advisory (`[FIGURE-LIMITATIONS-EMPTY]`), not a silent pass; a **non-empty** limitation that never appears in the manuscript is a blocking issue (the agent knew it and the manuscript dropped it).

**Required content.** Every claim-bearing entry identifies the artifact, source data, transformation, caption claim, supported manuscript claims and known limitations. Missing content is a located Paper finding; it is not a new schema or hash gate.

**Tables.** When a manuscript table has a `figure_table_trace[]` entry, the same checks apply. For a standalone table with no trace, the assessment records a trace-unavailable finding rather than treating absence as a pass.
