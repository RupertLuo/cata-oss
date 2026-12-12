// Boundary: neutral thread-launch skill resolution tests.

import { describe, expect, it } from "vitest";

import { mergeLauncherSkills, resolveLauncherSkill } from "./launcher-skill";

describe("launcher Skill resolution", () => {
  const capabilities = [
    { id: "market-research-report", version: "1.0.11", kind: "skill" as const },
    { id: "market-research-report", version: "9.0.0", kind: "skill" as const },
    { id: "extra", version: "2.0.0", kind: "skill" as const },
  ];

  it("resolves only a canonical Runtime Skill capability", () => {
    expect(resolveLauncherSkill("market-research-report", capabilities))
      .toEqual({ id: "market-research-report", version: "1.0.11" });
    expect(resolveLauncherSkill("missing", capabilities)).toBeNull();
    expect(resolveLauncherSkill(null, capabilities)).toBeNull();
  });

  it("keeps the required Skill first and deduplicates picker selections", () => {
    expect(mergeLauncherSkills(
      { id: "market-research-report", version: "1.0.11" },
      [
        { id: "extra", version: "2.0.0" },
        { id: "market-research-report", version: "1.0.11" },
      ],
    )).toEqual([
      { id: "market-research-report", version: "1.0.11" },
      { id: "extra", version: "2.0.0" },
    ]);
  });
});
