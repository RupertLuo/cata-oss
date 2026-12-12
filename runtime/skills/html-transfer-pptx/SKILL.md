---
name: html-transfer-pptx
description: Use when mechanically converting an existing HTML presentation or DOM slide deck into editable PPTX without redesigning or rewriting the source. 中文触发词：转PPT。
---

# HTML to PPTX

Convert the supplied HTML mechanically with the bundled standalone program. Preserve the source content, layout, styling, dimensions, and stacking. Do not redesign, simplify, restyle, or silently edit the HTML.

## Run

When this Skill is loaded from `skill://catalyst-private/`, call `private_skills.materialize` once with the exact package returned by `skills.list`; use the returned `root` directly as `SKILL_ROOT`. For a filesystem installation, `SKILL_ROOT` is the directory containing this `SKILL.md`. Do not derive a local path from the private resource URI or search temporary directories.

Use `scripts/dom-to-pptx.cjs` from `SKILL_ROOT`. Do not search for a source repository, install another converter, or rewrite the bundled conversion logic.

Inspect the complete HTML and identify the CSS selector that matches the full set of slide roots. Run the bundled program once for the complete presentation:

```bash
node <SKILL_ROOT>/scripts/dom-to-pptx.cjs <input.html> \
  --selector "<slide-root-selector>" \
  --output <output.pptx>
```

The selector is an internal startup argument, not a user decision. The converter selects all matching roots once and processes them internally slide by slide.

If the selected slides depend on application state, pass one local preparation script through the existing startup argument:

```bash
node <SKILL_ROOT>/scripts/dom-to-pptx.cjs <input.html> \
  --selector "<slide-root-selector>" \
  --prepare-script <prepare.js> \
  --output <output.pptx>
```

The preparation script must register `window.domToPptxPrepareSlide`. The converter loads the script once, invokes the registered function for each selected slide, and runs its returned cleanup. Do not start a separate converter process for each slide.

Use other CLI flags only when the HTML itself requires a non-default canvas or document metadata. Do not present converter flags as choices to the user. Run `node <SKILL_ROOT>/scripts/dom-to-pptx.cjs --help` only when the exact internal interface is needed.

## Result

The runtime workflow has exactly four steps: inspect the HTML, determine the internal startup arguments, run the converter once, and return its result.

- On exit code `0`, return the generated PPTX path immediately.
- On a nonzero exit code, report the converter error.

The runtime workflow ends at the converter result. Do not open, render, unzip, inspect, compare, validate, or repair the generated PPTX. Those checks belong to the converter implementation and the source repository's fixture tests, not to this Skill.

When a real input exposes incorrect converter behavior, retain it as source-repository regression evidence, fix `dom-to-pptx`, rebuild the standalone CJS, and rerun the fixture suite.
