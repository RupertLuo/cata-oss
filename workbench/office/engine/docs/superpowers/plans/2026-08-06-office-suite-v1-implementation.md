# Office Suite v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship one Windows/macOS Office application in which Docs, Sheets, and Slides can create, open, edit, save, and reopen their modern OOXML formats, with the approved Word compatibility workstream and accurate structured errors.

**Architecture:** Keep GenOffice's existing WebContentsView-based Shell and three independent editor engines. Add one pure `@genoffice/office-runtime` contract, a thin Shell registry, a shared validated-replacement primitive, and module-specific adapters; execute each format workstream independently before the cross-suite gate.

**Tech Stack:** Electron 41, React 19, TypeScript 5.9, Tiptap/ProseMirror, Univer, Rust XLSX sidecar, JSZip, Vitest, Playwright, electron-builder.

## Global Constraints

- Pin upstream to `genspark-ai/genoffice@c3911b02b687d82bcd034b058f28dfe49f91162d`.
- Import no code or assets from GenOffice `ee/`.
- Support `.docx`, `.xlsx`, and `.pptx` as the v1 release formats.
- Target Windows x64 and macOS arm64/x64.
- Preserve each editor's internal model; do not introduce C++, Protobuf, Cairo, or a second pagination engine.
- Never clear dirty state until temporary output, format validation, target replacement, and session refresh all succeed.
- Treat dialog cancellation as `status: 'canceled'`, never as an error.
- Keep private documents, extracted XML, reference PDFs, screenshots, and unlicensed fonts under `.local-compat/` and out of Git.
- Do not depend on Cata, vendor private code, vendor runtime components, or Catalyst during standalone development.

---

## Execution Order

Each linked plan is independently reviewable and ends with passing tests and a commit. Execute them in this order:

1. [Foundation and Shell](./2026-08-06-office-suite-foundation.md)
2. The three engine workstreams after Foundation; they may be executed independently:
   - [Docs compatibility](./2026-08-06-docs-compatibility-workstream.md)
   - [Sheets v1](./2026-08-06-sheets-v1-workstream.md)
   - [Slides v1](./2026-08-06-slides-v1-workstream.md)
3. [Integration and release](./2026-08-06-office-suite-integration-release.md)

Do not start Integration and Release until all three engine workstreams pass their package-local gates.

## Release Gate

- [ ] `npm test` passes.
- [ ] `npm run typecheck` passes.
- [ ] `npm run build:all` passes.
- [ ] `npm run test:e2e` passes after `build:all`.
- [ ] `npm run licenses` passes and generated notices contain no `ee/` dependency.
- [ ] Windows x64 installer builds and launches all three editors.
- [ ] macOS arm64/x64 distributions build and launch all three editors.
- [ ] A DOCX, XLSX, and PPTX can remain open simultaneously; each tab has independent dirty, close, save, and failure state.
- [ ] Word `CITATION`, fixed paper height, parity blank pages, table borders, `cantSplit`, and repeated headers pass.
- [ ] Sheets round-trip and sidecar failure mapping pass.
- [ ] Slides round-trip and renderer isolation pass.
- [ ] All save failures report module, operation, stage, stable code, diagnostic ID, and recovery actions without logging document contents.
