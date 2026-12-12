---
name: interactive-visualization
description: Create self-contained interactive HTML artifacts for explanations, comparisons, financial charts and scenario exploration, with tables and sources. Discover the host's inline capability before emitting an inline reference.
---

Use an interactive artifact when filtering, comparisons or changing parameters helps the user understand the result. Keep ordinary prose, a small table or a static figure for simpler answers. This is a generic capability, usable beyond finance.

1. If available, call `cata_visualizations.capabilities`. Only emit `cata-visualization` when it reports version 1. Other hosts receive normal HTML/file links. The skill alone does not grant an inline renderer.
2. Create a complete, self-contained HTML file under the current conversation's workspace. Maximum 1 MiB. Include CSS and JavaScript locally; no remote libraries, fetch, WebSocket, adjacent-file reads, embedded frames, popups or downloads. Do not access parent DOM, cookies, credentials, tools or Node. Normal HTML fences remain source code.
3. Use `--cata-bg`, `--cata-text`, `--cata-muted`, `--cata-line`, and `--cata-accent` CSS variables with light-mode fallbacks. The host updates these without reloading the frame. Keep content responsive and keyboard usable. For standalone fallback, `prefers-color-scheme` may supply defaults.
4. The optional `window.cataVisualization` bridge provides only `resize(height)` (clamped to 240–720) and `proposeFollowup(text)` (at most 4,000 characters). Only propose on an explicit user click. The host shows this text for review; another user action adds it to the draft. It never submits a turn. There is no generic tool, filesystem or network bridge.
5. For tabular comparisons or scenarios in any domain, follow [the data contract](references/financial-data-v1.md) (`basis: notApplicable` outside consolidated reporting). Prefer `scripts/financial_chart.py` to generate a linked chart, underlying CSV and validated JSON from the same dataset. Keep actuals, calculations and assumptions distinct. Missing observations stay missing. Preserve periods, units, currency, consolidation basis, coverage and source identity.
6. Reuse the supplied template for supported chart types; adapt only the missing interaction. Follow [layout and verification](references/layout-and-verification.md) for custom HTML and narrow previews. When `capabilities` reports `electronVisualizationInspectionV1`, use `cata_visualizations.inspect` with the exact HTML, width, theme and meaningful local actions; inspect its screenshot and observations. It uses Cata's own Electron webview without Playwright. Check derived values separately, then retest only failed or affected cases. The supplied Playwright checker is optional development tooling, never a delivery prerequisite. Without Playwright, use Electron; never launch standalone headless Chrome, install a browser, or write a replacement harness. On older hosts without inspection, finish and return the artifact for display and state the missing automated check. Do not claim inspection when only capability discovery or file generation succeeded.
7. Use Chinese display text by default, including labels, tooltips, units and calculation explanations; honor an explicit different language. Keep source identifiers and exact quotations intact in the evidence view. Do not expose raw field names as ordinary business descriptions.
8. After the final file is complete, calculate its SHA-256. In the final answer emit the reference below, plus a normal file link. The path is a relative lookup key; the host resolves an owned immutable artifact with the same digest. Never invent an artifact ID, claim a snapshot was captured, or change the file after computing its digest.

````text
```cata-visualization
{"version":1,"path":"charts/revenue.html","digest":"<64 lowercase SHA-256 hex characters>","title":"营收与利润率"}
```
````

The host mounts only completed assistant output, pauses offscreen guests, limits active guests and terminates excessive resource use. Local filter/scenario state resets when closed or reclaimed; saved scenarios require a newly generated artifact, never overwriting the cited snapshot. Keep a standalone HTML and CSV fallback even when inline display works.
