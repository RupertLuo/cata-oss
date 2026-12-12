// Boundary: Renderer style-contract tests for followed-company list presentation.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(
  resolve(process.cwd(), "src/features/selected-channel/followed-companies/list/list.css"),
  "utf8",
);

describe("followed-company list CSS", () => {
  it("shows complete company names without reserving a company-code column", () => {
    expect(css).toMatch(
      /\.followed-company-main strong\s*\{[^}]*overflow-wrap:\s*anywhere[^}]*white-space:\s*normal/s,
    );
    expect(css).not.toMatch(
      /\.followed-company-main strong\s*\{[^}]*text-overflow:\s*ellipsis/s,
    );
    expect(css).not.toMatch(/\.followed-company-row code\s*\{/s);
  });
});
