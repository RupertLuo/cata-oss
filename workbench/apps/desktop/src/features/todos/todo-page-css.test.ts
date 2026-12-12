import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(process.cwd(), "src/features/todos/todo-page.css"),
  "utf8",
);

describe("todo page titlebar", () => {
  it("keeps interactive controls clear of the Windows caption buttons", () => {
    expect(css).toMatch(
      /:root\[data-desktop-platform="win32"\] \.todo-titlebar\s*\{[^}]*padding-right:[^}]*titlebar-area-width/s,
    );
  });

  it("is draggable without swallowing its controls", () => {
    expect(css).toMatch(/\.todo-titlebar\s*\{[^}]*app-region:drag/s);
    expect(css).toMatch(/\.todo-titlebar :is\(button,input\)\s*\{[^}]*app-region:no-drag/s);
  });

  it("keeps Chinese header labels on one line under flex pressure", () => {
    expect(css).toMatch(/\.todo-titlebar h1\s*\{[^}]*white-space:nowrap/s);
    expect(css).toMatch(/\.todo-tabs\s*\{[^}]*white-space:nowrap/s);
    expect(css).toMatch(/\.todo-toolbar-button[^}]*\{[^}]*white-space:nowrap/s);
  });
});
