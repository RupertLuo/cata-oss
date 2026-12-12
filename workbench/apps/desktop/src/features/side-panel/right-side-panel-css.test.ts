import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

describe("auxiliary panel layout CSS", () => {
  it("keeps auxiliary content in normal flex flow without explorer selectors", () => {
    const css = readFileSync(
      resolve(process.cwd(), "src/features/side-panel/right-side-panel.css"),
      "utf8",
    );

    expect(css).toMatch(
      /\.right-side-panel\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s,
    );
    expect(css).not.toMatch(
      /\.right-side-panel\s*\{[^}]*position:\s*absolute/s,
    );
    expect(css).not.toContain(".right-file-tree");
    expect(css).not.toContain(".right-file-workspace");
  });

  it("uses a single tab strip in normal layout flow", () => {
    const panelCss = readFileSync(
      resolve(process.cwd(), "src/features/side-panel/right-side-panel.css"),
      "utf8",
    );
    const tabCss = readFileSync(
      resolve(
        process.cwd(),
        "src/features/preview/conversation-preview-tabs.css",
      ),
      "utf8",
    );

    expect(panelCss).toMatch(
      /\.right-panel-tab-panel\s*\{[^}]*position:\s*relative/s,
    );
    expect(tabCss).toMatch(
      /\.conversation-preview-tab-strip\s*\{[^}]*display:\s*flex/s,
    );
    expect(tabCss).not.toMatch(/\.conversation-preview-tab-strip\s*\{[^}]*position:\s*absolute/s);
    expect(panelCss).not.toContain(".right-panel-header");
  });
});
