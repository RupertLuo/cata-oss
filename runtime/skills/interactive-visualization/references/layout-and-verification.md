# Responsive layout and bounded verification

Use the containing panel's CSS width, not the browser window's screen size. A screenshot resized afterward does not test responsive layout. The same artifact must work inline and in the right preview.

- Prefer CSS grid/flex for controls and horizontal bars; give text tracks `min-width: 0` and wrap long labels. Only the underlying table should scroll horizontally. Keep the chart title, active controls and key values visible.
- For SVG, derive the viewBox from the measured container width so labels keep their physical font size. At narrow widths reduce tick count and move annotations into a legend; do not shrink the whole chart or add arbitrary offsets for one dataset. Reserve label space outside marks and target lines.
- React to actual width changes with one ResizeObserver and coalesce work in one animation frame. Ignore height-only callbacks and unchanged widths; do not poll, redraw in a permanent animation loop, or continuously report the same height to the host.
- Preserve stable controls and their focus while the chart changes. Keep source data immutable; use separate display labels and temporary scenario values.

## Render in Cata

Call `cata_visualizations.capabilities` once. If `electronVisualizationInspectionV1` is true, call `cata_visualizations.inspect` with the exact self-contained HTML string; this renders in Cata's own isolated Electron webview with its production content policy and theme bridge. It does not need Playwright, Chromium downloads, a local server or an artifact snapshot from a completed turn.

Arguments: `html` (at most 1 MiB UTF-8), optional `width` (320–1024 CSS pixels, default 760), `height` (240–720, default 600), `theme` (`light` or `dark`), and up to 12 `actions`. Each action has `kind` (`click`, `hover`, `fill` or `select`) and a CSS `selector` matching exactly one visible element; `fill` and `select` also require `value`. Only local chart interactions are supported. For example, check a source tab with `actions: [{"kind":"click","selector":"#sources-tab"}]`; use the selector actually present in the HTML.

The result includes a final viewport PNG, HTML digest, initial and post-action DOM observations, layout issues, console errors and action completion results. Read the screenshot and verify the expected state changes; action completion alone is not proof of correct calculations. DOM observations are bounded and do not prove contrast or exhaustive layout correctness. Each call starts fresh and closes its preview afterward. An inspection has a seven-second host deadline; only one inspection runs at a time. Do not run a width/theme matrix by default: inspect the intended size, adding a narrow or alternate-theme case when needed, and retest only affected cases.

Without Playwright, use this Electron path. Never start standalone headless Chrome or write a replacement harness. If an older host does not expose inspection, finish and return the artifact through its supported output contract so Cata can display it, and state the missing automated visual check. Capability discovery alone does not render or capture screenshots. Inspection does not publish a snapshot; compute the final file digest and emit the normal artifact reference after repairs.
## Optional existing development check

`node scripts/check_layout.mjs PATH_TO_HTML --output REVIEW_DIRECTORY`

The script uses an installed `playwright` or `playwright-core`. If module discovery needs help, set `CATA_PLAYWRIGHT_MODULE` to its absolute entry path; `CATA_CHROMIUM_EXECUTABLE` optionally selects an existing Chromium executable for this auxiliary development check. Never download browsers or install dependencies just to retry screenshots. If this runtime is unavailable, follow the Cata Electron path above. A standalone browser check does not establish that the artifact works in the application's actual container.

Defaults are 360, 480 and 760 CSS pixels in light and dark mode. The checker places the artifact in an iframe of that exact width inside a wider viewport, checks document overflow, SVG text bounds, visible control overlap and JavaScript errors, and writes screenshots plus a report. It does not prove contrast, semantic chart correctness or every control's behavior. Inspect representative screenshots and exercise task-specific interactions separately; reuse tests for unchanged template behavior.

For a repair, run `--widths 360 --themes light` (or the failing case) first. After two unsuccessful repairs of the same layout issue, change the layout strategy: use wrapped controls, horizontal bars, fewer axis ticks, or a separate annotation row while preserving required interactions and values. Do not abandon the user's requested functionality merely to pass a screenshot. Keep later tests focused on new changes or unresolved failures.

One complete check plus targeted repairs is the normal workflow. Final business prose should state the result and any material limitation; keep screenshot dimensions, assertion counts, internal protocols and implementation notes in the verification files.
