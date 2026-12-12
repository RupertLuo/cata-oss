---
name: webapp-testing
description: >-
  Toolkit for interacting with and testing local web applications using Playwright. Supports verifying frontend functionality, debugging UI behavior, capturing browser screenshots, and viewing browser logs.
---

# Web Application Testing

## Catalyst Desktop Contract

This skill must work inside Catalyst desktop on macOS and Windows. Python helper scripts, shell wrappers, and global Playwright installs are optional enhancements only. Do not install dependencies during a user workflow, do not require POSIX shell syntax, and do not fail solely because a helper script is unavailable.

Default to the project/runtime's existing Node, Electron, Playwright, or browser automation setup. If no runnable automation environment exists, inspect files and provide a manual test plan with selectors, expected behavior, and screenshots that still need to be captured.

## Decision Tree

```
User task -> Is it static HTML?
    |- Yes -> Read the HTML/CSS/JS directly, identify selectors, and test in a browser if available.
    |- No -> Is the app server already running?
        |- Yes -> Use browser automation against the existing URL.
        |- No -> Use the repo's own npm/package scripts if present, or provide a manual start/test plan.
```

## Recommended Catalyst Workflow

1. Locate the app entry, package scripts, and test scripts.
2. Prefer existing commands such as `npm run dev`, `npm test`, or project-specific functional tests.
3. Use browser automation only after the app is reachable.
4. Wait for the dynamic UI to finish rendering before inspecting selectors.
5. Capture screenshots and console errors when investigating visual or clickability issues.
6. Keep generated temporary artifacts in the system temp directory, not the user workspace, unless the user asked for an artifact.

## Reconnaissance-Then-Action Pattern

1. Open the target page.
2. Wait for network idle or a stable app-specific selector.
3. Inspect rendered DOM and visible text.
4. Identify robust selectors using roles, labels, IDs, or stable CSS hooks.
5. Execute actions with assertions after each step.
6. Report failing selectors, screenshots, console errors, and reproduction steps.

## Best Practices

- Prefer the repo's existing functional tests before creating new automation.
- Use the same runtime the product uses in production when possible.
- Do not create ad hoc server wrappers if the repo already has a test harness.
- Do not hide click failures; report which element received the hit target.
- For dynamic apps, never inspect the DOM before the UI has reached a stable state.
- If automation cannot run, provide a concise manual test matrix instead of claiming coverage.

## Manual Test Matrix Format

| Area | Action | Expected Result | Evidence Needed |
|------|--------|-----------------|-----------------|
| Navigation | Click target menu item | Correct screen becomes active | Screenshot + active route/state |
| Form | Submit valid input | Item created or success state shown | DOM text/API response |
| Error | Submit invalid input | Recoverable error shown | Error text screenshot |
| Accessibility | Keyboard activate control | Same behavior as click | Focus state + result |
