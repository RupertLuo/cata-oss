# Embedded Office GUI acceptance harness

`office-gui-entry.mjs` opens a **copy of a synthetic fixture** using the production
`createCataOfficeEditorHost`, sender-bound workspace IPC, file sessions, and built
Office renderers. It starts neither Workbench nor a model and opens no debugging
port. This targeted embedded-host check is not the standard T4/L4 or packaged
T4/L5 carrier from `330-macos-validation.md`.

Run the repository's Electron executable with:

```text
scripts/finance-workbench/office-gui-entry.mjs <docs|slides|sheets> <synthetic-source-file> <evidence-directory> [layout.json]
```

The default layout is `target/finance-office-gui/layout.json`, prepared separately
by the existing Office build harness. Confirm ownership before rebuilding it.
Use an environment without credentials. Each launch creates its own temporary
file copy, userData, and owner marker. Never use account data or the main
Workbench's data root, ports, or process tree.

Send newline-delimited JSON to the owning launcher's stdin. `GUI_RESULT` lines
contain the result. The following commands perform actual Chromium input events:

```json
{"action":"click","selector":"input.name-box"}
{"action":"key","key":"a","code":"KeyA","keyCode":65,"modifiers":4,"commands":["selectAll"]}
{"action":"type","text":"B3"}
{"action":"key","key":"Enter","keyCode":13}
{"action":"snapshot","name":"selected"}
```

- `click` accepts a visible DOM selector or observed `x`/`y` coordinates, and
  optional `count`. Canvas editing requires observed screenshot coordinates.
- `key` uses CDP modifiers (`4` is Meta). macOS text-navigation shortcuts need
  Chromium editing `commands`, as Playwright's keyboard adapter also supplies.
- `scroll` sends a real Chromium mouse-wheel event (`deltaY`, optional `x`/`y`).
- `type` sends `Input.insertText`; it must target the actual focused editor.
- `inspect` accepts a **read-only DOM expression**. Do not call editor internals,
  state setters, workspace save APIs, or model APIs through this command.
- `front` brings only this harness's window and editor guest to the foreground
  and reports document visibility. Use it before input when another application
  has opened; a hidden guest can leave Chromium wheel acknowledgements pending.
- `snapshot` saves the real guest screenshot, visible text, file digest, and
  observed production saves. Allow asynchronous UI updates to settle between
  actions and inspect the result before proceeding.
- `reopen` uses the production close guard and opens a new renderer. First
  confirm that a real save completed; an unsaved close can open a native dialog.
- `finish` closes clean editors, saves the report and synthetic Office output,
  then quits this harness. Use the owning terminal's Ctrl-C for a failed run.

Save through a visible editor button or its working keyboard shortcut. The
renderer-only CDP shortcut does not exercise an Electron native-menu accelerator;
Slides acceptance therefore uses its visible Save button. The harness records
the real file-session save result without replacing persistence.

For the financial baseline workbook, select Inputs!B3 through the Name Box,
press F2, select the edit text, type `0.2`, and press Enter. Inspect Summary!B2
before and after; it must change from 12 to 20. Close, reopen, and inspect again.
Verify the saved file separately without modifying it. Empty formula caches must
not be reported as persisted values: Cata can recalculate the preserved formulas
when opening the file.

Preserve failed run evidence and marker-owned temporary roots unless a cleanup
operation verifies exact ownership, containment, and absence of writers. Never
copy userData into the evidence directory. The harness reports are local evidence
and include temporary paths; they are not public support bundles.

For source preview acceptance, add `read-only` after the layout argument. The
host verifies the copied source digest and opens a read-only session. Send
`{"action":"navigate","anchor":{"page":2}}` (or a sheet/row/column anchor) to
exercise the production host navigation channel. Compare the returned renderer
and session IDs across requests; inspect and capture the visible result. This
mode never enables editing. `finish` must report an unchanged file digest.
