import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

describe("file tree layout CSS", () => {
  it("clips rows to the panel while preserving file metadata", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/files/files.css"), "utf8");

    expect(css).toMatch(/\.file-explorer\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.file-tree\s*\{[^}]*overflow-x:\s*hidden/s);
    expect(css).toMatch(/\.file-tree-row\s*\{[^}]*width:\s*100%[^}]*box-sizing:\s*border-box/s);
    expect(css).toMatch(/\.file-tree-select\s*\{[^}]*overflow:\s*hidden/s);
    expect(css).toMatch(/\.file-tree-name\s*\{[^}]*min-width:\s*0[^}]*flex:\s*1/s);
  });

  it("prevents row text selection without advertising unsupported drag actions", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/files/files.css"), "utf8");

    expect(css).toMatch(/\.file-tree-row\s*\{[^}]*cursor:\s*default[^}]*user-select:\s*none/s);
    expect(css).not.toMatch(/\.file-tree-row(?::active)?\s*\{[^}]*cursor:\s*(?:grab|grabbing)\s*;/s);
  });

  it("keeps explorer chrome fixed and makes the tree the scroll owner", () => {
    const filesCss = readFileSync(resolve(process.cwd(), "src/features/files/files.css"), "utf8");
    const panelCss = readFileSync(resolve(
      process.cwd(),
      "src/features/files/workspace-explorer-panel.css",
    ), "utf8");

    expect(panelCss).toMatch(/\.workspace-explorer-panel\s*\{[^}]*display:\s*flex/s);
    expect(panelCss).toMatch(/\.workspace-explorer-panel\s*\{[^}]*flex-direction:\s*column/s);
    expect(panelCss).toMatch(/\.workspace-explorer-panel\s*\{[^}]*overflow:\s*hidden/s);
    expect(panelCss).toMatch(/\.workspace-explorer-header,\s*\.workspace-explorer-roots\s*\{[^}]*flex:\s*0 0 auto/s);
    expect(panelCss).toMatch(/\.workspace-explorer-body\s*\{[^}]*display:\s*flex/s);
    expect(panelCss).toMatch(/\.workspace-explorer-body\s*\{[^}]*flex:\s*1 1 auto/s);
    expect(panelCss).toMatch(/\.workspace-explorer-body\s*\{[^}]*overflow:\s*hidden/s);
    expect(panelCss).not.toMatch(/\.workspace-explorer-body\s*\{[^}]*height:\s*calc/s);
    expect(filesCss).toMatch(/\.file-explorer\s*\{[^}]*flex:\s*1 1 auto/s);
    expect(filesCss).toMatch(/\.file-explorer\s*\{[^}]*height:\s*100%/s);
    expect(filesCss).toMatch(/\.file-explorer\s*\{[^}]*overflow:\s*hidden/s);
    expect(filesCss).toMatch(/\.file-tree\s*\{[^}]*flex:\s*1 1 auto/s);
    expect(filesCss).toMatch(/\.file-tree\s*\{[^}]*min-height:\s*0/s);
    expect(filesCss).toMatch(/\.file-tree\s*\{[^}]*overflow-y:\s*auto/s);
  });
});
