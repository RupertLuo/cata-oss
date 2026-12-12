import { readdirSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import playwrightConfig from "../../playwright.config";

describe("Playwright project layout", () => {
  it("keeps every spec inside one named project directory", () => {
    const rootSpecs = readdirSync(resolve(process.cwd(), "tests"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && /\.spec\.[cm]?[jt]sx?$/u.test(entry.name))
      .map((entry) => entry.name);

    expect(rootSpecs).toEqual([]);
    expect(playwrightConfig.projects?.map(({ name, testDir }) => ({ name, testDir })))
      .toEqual([
        { name: "desktop-contract", testDir: "./tests/desktop-contract" },
        { name: "desktop", testDir: "./tests/desktop" },
        { name: "live", testDir: "./tests/live" },
        { name: "layout", testDir: "./tests/layout" },
      ]);
  });
});
