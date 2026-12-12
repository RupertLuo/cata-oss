import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { LocalApiError } from "../local-api-error";
import { createIntegrationClient } from "./integration-client";
import {
  createLocalApiTransport,
  type FetchLike,
} from "./local-api-transport";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("IntegrationClient", () => {
  it.each([{}, { localSkillsIncomplete: true }, { localSkillsIncomplete: false }])(
    "preserves compatible catalog completeness %j", async (metadata) => {
      const catalog = {
        skills: [{
          id: "fixture-skill",
          version: "local",
          displayName: "Fixture",
          description: "Synthetic",
          shortDescription: null,
          explicitOnly: true,
          enabled: true,
          source: "local",
        }],
        plugins: [],
        ...metadata,
      };
      const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => jsonResponse(catalog)),
        origin: "http://127.0.0.1:1420",
      }));
      expect(await client.readIntegrationCatalog()).toEqual(catalog);
    },
  );

  it.each(["true", "false", 1, null, [], {}].map((localSkillsIncomplete) => ({ localSkillsIncomplete })))(
    "rejects malformed catalog completeness %j", async ({ localSkillsIncomplete }) => {
      const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => jsonResponse({
          skills: [],
          plugins: [],
          localSkillsIncomplete,
        })),
        origin: "http://127.0.0.1:1420",
      }));
      await expect(client.readIntegrationCatalog()).rejects.toMatchObject({ code: "invalid_response" });
    },
  );

  it.each([{}, { source: "Catalyst", protected: true }, { source: "local", protected: false }])(
    "preserves compatible skill metadata %j", async (metadata) => {
      const skill = { id: "fixture-skill", version: "local", displayName: "Fixture", description: "Synthetic", shortDescription: null, explicitOnly: true, enabled: true, ...metadata };
      const catalog = { skills: [skill], plugins: [] };
      const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => jsonResponse(catalog)), origin: "http://127.0.0.1:1420",
      }));
      expect(await client.readIntegrationCatalog()).toEqual(catalog);
    },
  );

  it.each([{ source: "unknown" }, { protected: "false" }, { unexpected: true }])(
    "rejects malformed skill metadata %j", async (metadata) => {
      const skill = { id: "fixture-skill", version: "local", displayName: "Fixture", description: "Synthetic", shortDescription: null, explicitOnly: true, enabled: true, ...metadata };
      const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => jsonResponse({ skills: [skill], plugins: [] })), origin: "http://127.0.0.1:1420",
      }));
      await expect(client.readIntegrationCatalog()).rejects.toMatchObject({ code: "invalid_response" });
    },
  );

  it("uses exact routes, methods, request IDs, and curated bodies", async () => {
    const catalog = {
      skills: [{
        id: "market-report",
        version: "1.0.0",
        displayName: "Market report",
        description: "Evidence-backed research",
        shortDescription: null,
        explicitOnly: false,
        enabled: true,
      }],
      plugins: [{
        id: "drive",
        version: "1.2.3",
        availableVersion: null,
        updateAvailable: false,
        displayName: "Drive",
        description: "Files",
        trust: "reviewed",
        installed: true,
        enabled: true,
        permissions: ["files.read"],
        capabilityRoots: [{ id: "drive.read", displayName: "Read files" }],
      }],
    };
    const mcp = {
      servers: [{
        name: "docs",
        enabled: true,
        required: false,
        transport: {
          type: "http",
          endpointLabel: "https://mcp.example.com",
          bearerTokenEnvironmentVariable: "DOCS_TOKEN",
          headerEnvironmentVariables: { "X-Tenant": "TENANT_ID" },
        },
        serverName: "Docs",
        serverVersion: "1.0.0",
        authStatus: "oauth",
        toolNames: ["search"],
        resourceCount: 1,
        resourceTemplateCount: 0,
      }],
      stdioRecipes: [{
        id: "filesystem-npx",
        version: "1",
        displayName: "Filesystem (NPX)",
        runtimeLabel: "npx",
        packageLabel: "@modelcontextprotocol/server-filesystem",
        requiresProject: true,
      }],
    };
    const defaults = {
      threadId: "thread/1",
      revision: 4,
      skills: [{ id: "market-report", version: "1.0.0" }],
    };
    const grants = {
      threadId: "thread/1",
      revision: 7,
      grants: [{
        pluginId: "drive",
        version: "1.2.3",
        capabilityRootId: "drive.read",
        scope: "threadDefault" as const,
      }],
    };
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/oauth")) {
        return jsonResponse({ authorizationUrl: "https://auth.example.com/start" });
      }
      if (path.endsWith("/skill-defaults")) return jsonResponse(defaults);
      if (path.endsWith("/plugin-grants")) return jsonResponse(grants);
      if (path.includes("/mcp")) return jsonResponse(mcp);
      return jsonResponse(catalog);
    });
    const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await client.readIntegrationCatalog();
    await client.readIntegrationMcp();
    await client.upsertMcpServer("docs/main", {
      enabled: true,
      required: false,
      transport: {
        type: "http",
        url: "https://mcp.example.com",
        bearerTokenEnvVar: "DOCS_TOKEN",
        envHttpHeaders: [{
          header: "X-Tenant",
          environmentVariable: "TENANT_ID",
        }],
      },
    }, "mcp-upsert-1");
    await client.removeMcpServer("docs/main", "mcp-remove-1");
    await client.startMcpOauth("docs/main", "mcp-oauth-1");
    await client.reloadMcpServers("mcp-reload-1");
    await client.installPlugin("drive/main", "plugin-install-1");
    await client.uninstallPlugin("drive/main", "plugin-remove-1");
    await client.setSkillEnabled("market/report", false, "skill-enabled-1");
    await client.readThreadSkillDefaults("thread/1");
    await client.updateThreadSkillDefaults("thread/1", {
      expectedRevision: 4,
      skills: defaults.skills,
    }, "skill-defaults-1");
    await client.readThreadPluginGrants("thread/1");
    await client.updateThreadPluginGrants("thread/1", {
      expectedRevision: 7,
      grants: grants.grants,
    }, "plugin-grants-1");

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }))).toEqual([
      {
        path: "/v1/integrations/catalog",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/integrations/mcp",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/integrations/mcp/docs%2Fmain",
        method: "PUT",
        requestId: "mcp-upsert-1",
        body: {
          enabled: true,
          required: false,
          transport: {
            type: "http",
            url: "https://mcp.example.com",
            bearerTokenEnvVar: "DOCS_TOKEN",
            envHttpHeaders: [{
              header: "X-Tenant",
              environmentVariable: "TENANT_ID",
            }],
          },
        },
      },
      {
        path: "/v1/integrations/mcp/docs%2Fmain",
        method: "DELETE",
        requestId: "mcp-remove-1",
        body: undefined,
      },
      {
        path: "/v1/integrations/mcp/docs%2Fmain/oauth",
        method: "POST",
        requestId: "mcp-oauth-1",
        body: undefined,
      },
      {
        path: "/v1/integrations/mcp/reload",
        method: "POST",
        requestId: "mcp-reload-1",
        body: undefined,
      },
      {
        path: "/v1/integrations/plugins/drive%2Fmain/install",
        method: "POST",
        requestId: "plugin-install-1",
        body: undefined,
      },
      {
        path: "/v1/integrations/plugins/drive%2Fmain",
        method: "DELETE",
        requestId: "plugin-remove-1",
        body: undefined,
      },
      {
        path: "/v1/integrations/skills/market%2Freport/enabled",
        method: "POST",
        requestId: "skill-enabled-1",
        body: { enabled: false },
      },
      {
        path: "/v1/threads/thread%2F1/skill-defaults",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/threads/thread%2F1/skill-defaults",
        method: "PUT",
        requestId: "skill-defaults-1",
        body: { expectedRevision: 4, skills: defaults.skills },
      },
      {
        path: "/v1/threads/thread%2F1/plugin-grants",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/threads/thread%2F1/plugin-grants",
        method: "PUT",
        requestId: "plugin-grants-1",
        body: { expectedRevision: 7, grants: grants.grants },
      },
    ]);
  });

  it("fails closed on expanded or malformed responses", async () => {
    const cases: Array<[
      unknown,
      (client: ReturnType<typeof createIntegrationClient>) => Promise<unknown>,
    ]> = [
      [
        { skills: [], plugins: [], secret: "must-not-enter-state" },
        (client) => client.readIntegrationCatalog(),
      ],
      [
        {
          servers: [{
            name: "docs",
            enabled: true,
            required: false,
            transport: null,
            serverName: null,
            serverVersion: null,
            authStatus: "unexpected",
            toolNames: [],
            resourceCount: 0,
            resourceTemplateCount: 0,
          }],
          stdioRecipes: [],
        },
        (client) => client.readIntegrationMcp(),
      ],
      [
        { threadId: "wrong-thread", revision: 1, skills: [] },
        (client) => client.readThreadSkillDefaults("thread-1"),
      ],
      [
        {
          threadId: "thread-1",
          revision: 1,
          grants: [{
            pluginId: "drive",
            version: "1",
            capabilityRootId: "root",
            scope: "forever",
          }],
        },
        (client) => client.readThreadPluginGrants("thread-1"),
      ],
      [
        { authorizationUrl: "javascript:alert(1)" },
        (client) => client.startMcpOauth("docs", "oauth-1"),
      ],
    ];

    for (const [body, invoke] of cases) {
      const client = createIntegrationClient(createLocalApiTransport(bootstrap, {
        fetch: vi.fn(async () => jsonResponse(body)),
        origin: "http://127.0.0.1:1420",
      }));
      const error = await invoke(client).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(LocalApiError);
      expect(error).toMatchObject({ code: "invalid_response" });
      expect(String(error)).not.toContain("must-not-enter-state");
    }
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
