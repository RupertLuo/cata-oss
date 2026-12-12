import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const baseCss = readFileSync(resolve(process.cwd(), "src/styles/base.css"), "utf8");

describe("global scrollbar styling", () => {
  it("keeps every scrollbar track and corner transparent", () => {
    expect(baseCss).toMatch(/\*\s*\{[^}]*scrollbar-color:\s*var\(--cw-border-strong\) transparent/s);
    expect(baseCss).toMatch(/\*::\-webkit-scrollbar[^}]*background:\s*transparent/s);
    expect(baseCss).toMatch(/\*::\-webkit-scrollbar-track[^}]*background:\s*transparent/s);
    expect(baseCss).toMatch(/\*::\-webkit-scrollbar-corner[^}]*background:\s*transparent/s);
  });
});
