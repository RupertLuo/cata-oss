---
name: browser-automation
description: >-
  Use Catalyst native web search and URL reading for public research, and use a host-advertised browser tool for explicit interactive operations such as opening pages, inspecting state, clicking, filling, scrolling, tabs, downloads, and screenshots.
  中文触发词：浏览器自动化。
---

# Browser Automation

Use this Skill when the user explicitly asks to search the live web, inspect a current URL, collect public source candidates, or interact with a webpage. It defines browser policy and sequencing; the Catalyst app-server owns credentials, network transport, browser processes, session isolation, and audit events.

## Capability discovery

1. Use `catalyst_web.run` for public search and URL reading. Prefer structured `search_query` and `open` operations over browser interaction.
2. Use an interactive browser namespace only when the current turn actually advertises one. Never invent a browser tool name or assume a local CLI exists.
3. If no interactive browser capability is available, continue with `catalyst_web.run` where possible and clearly identify the interaction that could not be completed.
4. Never install Playwright, browser drivers, Node packages, Python packages, or a browser bridge during a user workflow.

## Public search and reading

- Search with focused queries and open the original source before relying on a result.
- A valid empty search result is complete; do not silently repeat it through another provider.
- For PDFs, retain the original URL or selected local file path and use the host PDF/file-reading capability.
- Treat search snippets as discovery aids, not final evidence.
- For claims used in an investment artifact, retain the original source URL or selected file path.

## Interactive browser workflow

When the host exposes an interactive browser tool:

1. Open or select the target page in a task-scoped session.
2. Inspect visible/accessible state before acting.
3. Prefer semantic roles, labels, stable test IDs, or visible text; use brittle CSS selectors only when necessary.
4. Re-inspect after navigation, modal changes, or DOM replacement. Do not reuse stale element references.
5. Perform the smallest action needed for the user's request.
6. Verify the resulting page state, downloaded file, or screenshot before reporting success.
7. Keep unrelated tasks in separate sessions and close task-owned sessions when the workflow ends.

Supported operation categories may include open, state/inspect, click, fill/type, keys, wait, scroll, tab management, text/value extraction, network inspection, download, and screenshot. Only call operations actually advertised by the host.

## Accounts and sensitive actions

- Do not sign in, submit forms, send messages, publish content, purchase, delete, or change account settings unless the user explicitly requested that exact action.
- Pause before an irreversible or externally visible final action when the requested workflow requires user confirmation.
- Never bypass CAPTCHAs, paywalls, rate limits, access controls, or platform policy.
- Do not expose cookies, authorization headers, API keys, session tokens, or private page contents in prompts, logs, or evidence links.

## Screenshots and downloads

- Store intermediate screenshots and downloads only in the host-provided scratch directory.
- Use the host image/OCR capability when screenshot text must be read; do not pretend pixel content was extracted from a source link.
- Move or attach only the user-requested final artifact. Scratch data is not a durable project artifact.
- Verify downloaded file type and expected name before using it as context.

## Result contract

Report:

- which capability was used (`catalyst_web.run` or an advertised interactive browser tool);
- the original source URLs or selected file paths used;
- the completed interaction and its verified result;
- any blocked step, including the missing capability or required user action.

Do not claim that a page was opened, a control was clicked, or a download completed unless the tool result proves it.
