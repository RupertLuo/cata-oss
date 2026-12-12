import { describe, expect, it } from "vitest";

import type {
  IntegrationCatalogResource,
  McpServerResource,
  PluginGrantResource,
} from "../../local-backend/contracts";
import {
  mcpServerAuthority,
  sameGrant,
  uniqueGrants,
  uniqueSkills,
  validPluginGrant,
  validSkillDefault,
} from "./integration-policy";

const catalog = {
  plugins: [{
    id: "calendar",
    version: "2.0.0",
    availableVersion: "2.0.0",
    updateAvailable: false,
    displayName: "Calendar",
    description: null,
    trust: "builtIn",
    installed: true,
    enabled: true,
    permissions: [],
    capabilityRoots: [{ id: "calendar.read", displayName: "Calendar Read" }],
  }],
  skills: [{
    id: "market-report",
    version: "1.0.0",
    displayName: "Market Report",
    description: "Private market workflow",
    shortDescription: null,
    explicitOnly: false,
    enabled: true,
  }],
} satisfies IntegrationCatalogResource;

const grant: PluginGrantResource = {
  pluginId: "calendar",
  version: "2.0.0",
  capabilityRootId: "calendar.read",
  scope: "threadDefault",
};

describe("integration policy", () => {
  it("deduplicates Skill defaults and rejects invalid defaults", () => {
    expect(uniqueSkills([
      { id: "market-report", version: "1.0.0" },
      { id: "market-report", version: "1.0.0" },
    ])).toEqual([{ id: "market-report", version: "1.0.0" }]);
    expect(validSkillDefault({ id: "market-report", version: "1.0.0" }, catalog))
      .toBe(true);
    expect(validSkillDefault({ id: "missing", version: "1.0.0" }, catalog))
      .toBe(false);
  });

  it("deduplicates exact Plugin grants and validates their catalog authority", () => {
    expect(sameGrant(grant, { ...grant })).toBe(true);
    expect(uniqueGrants([grant, { ...grant }])).toEqual([grant]);
    expect(validPluginGrant(grant, catalog)).toBe(true);
    expect(validPluginGrant({ ...grant, version: "old" }, catalog)).toBe(false);
  });

  it("changes MCP authority when transport identity changes", () => {
    const server: McpServerResource = {
      name: "docs",
      enabled: true,
      required: false,
      transport: {
        type: "http",
        endpointLabel: "https://mcp.example.com",
        bearerTokenEnvironmentVariable: null,
        headerEnvironmentVariables: {},
      },
      serverName: "Docs",
      serverVersion: "1.0.0",
      authStatus: "notLoggedIn",
      toolNames: [],
      resourceCount: 0,
      resourceTemplateCount: 0,
    };

    expect(mcpServerAuthority(server))
      .not.toBe(mcpServerAuthority({
        ...server,
        transport: {
          type: "http",
          endpointLabel: "https://other.example.com",
          bearerTokenEnvironmentVariable: null,
          headerEnvironmentVariables: {},
        },
      }));
  });
});
