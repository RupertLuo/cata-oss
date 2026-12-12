import { describe, expect, it } from "vitest";

import {
  integrationUpdateTarget,
  type IntegrationUpdateTarget,
} from "./integration-update-target";

describe("integrationUpdateTarget", () => {
  it.each([
    ["plugin", { scope: "plugin", pluginId: "drive" }, {
      kind: "global",
      resources: ["catalog"],
    }],
    ["skill", { scope: "skill", skillName: "reports" }, {
      kind: "global",
      resources: ["catalog"],
    }],
    ["mcp", { scope: "mcp", serverName: "docs" }, {
      kind: "global",
      resources: ["mcp"],
    }],
    ["MCP OAuth", { scope: "mcpOauth", serverName: "docs" }, {
      kind: "global",
      resources: ["mcp"],
    }],
    ["thread skill defaults", { scope: "skillDefaults", threadId: "thread-1" }, {
      kind: "thread",
      threadId: "thread-1",
      resource: "skills",
    }],
    ["thread plugin grants", { scope: "pluginGrants", threadId: "thread-1" }, {
      kind: "thread",
      threadId: "thread-1",
      resource: "plugins",
    }],
  ] satisfies Array<[string, unknown, IntegrationUpdateTarget]>) (
    "routes %s updates",
    (_name, payload, expected) => {
      expect(integrationUpdateTarget(payload)).toEqual(expected);
    },
  );

  it("preserves a non-empty thread id without trimming it", () => {
    expect(integrationUpdateTarget({
      scope: "skillDefaults",
      threadId: "   ",
    })).toEqual({
      kind: "thread",
      threadId: "   ",
      resource: "skills",
    });
  });

  it.each([
    ["unknown scope", { scope: "futureScope" }],
    ["missing scope", {}],
    ["empty thread id", { scope: "skillDefaults", threadId: "" }],
    ["non-string thread id", { scope: "pluginGrants", threadId: 1 }],
    ["null", null],
    ["array", []],
    ["primitive", "plugin"],
  ])("falls back to catalog and MCP for %s", (_name, payload) => {
    expect(integrationUpdateTarget(payload)).toEqual({
      kind: "global",
      resources: ["catalog", "mcp"],
    });
  });

  it("routes a recognized global scope before considering thread fields", () => {
    expect(integrationUpdateTarget({
      scope: "plugin",
      threadId: "thread-1",
    })).toEqual({
      kind: "global",
      resources: ["catalog"],
    });
  });
});
