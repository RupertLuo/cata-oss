import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

describe("integrations feature CSS", () => {
  it("owns a scrollable page and viewport-level modal containment", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/integrations/integrations.css"), "utf8");

    expect(css).toMatch(/\.integrations-page\s*\{[^}]*overflow-y:\s*auto/s);
    expect(css).toMatch(/\.integration-dialog-backdrop\s*\{[^}]*position:\s*fixed/s);
    expect(css).toMatch(/\.integration-card-list\s*\{[^}]*grid-template-columns/s);
    expect(css).toContain(":focus-visible");
  });
});
