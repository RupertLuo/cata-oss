import {
  decodeTaskDataSources,
  type TaskDataSourceResource,
  type TaskDataSourceSelection,
} from "../contracts/data-sources";
import type {
  IntegrationCatalogResource,
  IntegrationMcpResource,
  McpOauthStartResource,
  McpServerResource,
  McpServerTransportResource,
  McpServerUpsertRequest,
  PluginGrantResource,
  ThreadPluginGrantsResource,
  ThreadPluginGrantsUpdateRequest,
  ThreadSkillDefaultsResource,
  ThreadSkillDefaultsUpdateRequest,
} from "../contracts/integrations";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface IntegrationClient {
  readTaskDataSources?(threadId: string): Promise<TaskDataSourceResource>;
  writeTaskDataSources?(
    threadId: string,
    revision: number,
    selection: TaskDataSourceSelection,
    requestId: string,
  ): Promise<TaskDataSourceResource>;

  readIntegrationCatalog(): Promise<IntegrationCatalogResource>;
  readIntegrationMcp(): Promise<IntegrationMcpResource>;
  upsertMcpServer(
    name: string,
    request: McpServerUpsertRequest,
    requestId: string,
  ): Promise<IntegrationMcpResource>;
  removeMcpServer(
    name: string,
    requestId: string,
  ): Promise<IntegrationMcpResource>;
  startMcpOauth(
    name: string,
    requestId: string,
  ): Promise<McpOauthStartResource>;
  reloadMcpServers(requestId: string): Promise<IntegrationMcpResource>;
  installPlugin(
    pluginId: string,
    requestId: string,
  ): Promise<IntegrationCatalogResource>;
  uninstallPlugin(
    pluginId: string,
    requestId: string,
  ): Promise<IntegrationCatalogResource>;
  setSkillEnabled(
    name: string,
    enabled: boolean,
    requestId: string,
  ): Promise<IntegrationCatalogResource>;
  readThreadSkillDefaults(
    threadId: string,
  ): Promise<ThreadSkillDefaultsResource>;
  updateThreadSkillDefaults(
    threadId: string,
    request: ThreadSkillDefaultsUpdateRequest,
    requestId: string,
  ): Promise<ThreadSkillDefaultsResource>;
  readThreadPluginGrants(threadId: string): Promise<ThreadPluginGrantsResource>;
  updateThreadPluginGrants(
    threadId: string,
    request: ThreadPluginGrantsUpdateRequest,
    requestId: string,
  ): Promise<ThreadPluginGrantsResource>;
}

export function createIntegrationClient(
  transport: LocalApiTransport,
): IntegrationClient {
  const { mutation, request } = transport;
  return {
    readTaskDataSources: (threadId) =>
      request(
        `/v1/threads/${segment(threadId)}/data-sources`,
        {},
        decodeTaskDataSources,
      ),
    writeTaskDataSources: (threadId, expectedRevision, selection, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/data-sources`,
        "POST",
        requestId,
        { expectedRevision, selection },
        decodeTaskDataSources,
      ),
    readIntegrationCatalog: () =>
      request("/v1/integrations/catalog", {}, decodeIntegrationCatalog),
    readIntegrationMcp: () =>
      request("/v1/integrations/mcp", {}, decodeIntegrationMcp),
    upsertMcpServer: (name, body, requestId) =>
      mutation(
        `/v1/integrations/mcp/${segment(name)}`,
        "PUT",
        requestId,
        body,
        decodeIntegrationMcp,
      ),
    removeMcpServer: (name, requestId) =>
      mutation(
        `/v1/integrations/mcp/${segment(name)}`,
        "DELETE",
        requestId,
        undefined,
        decodeIntegrationMcp,
      ),
    startMcpOauth: (name, requestId) =>
      mutation(
        `/v1/integrations/mcp/${segment(name)}/oauth`,
        "POST",
        requestId,
        undefined,
        decodeMcpOauthStart,
      ),
    reloadMcpServers: (requestId) =>
      mutation(
        "/v1/integrations/mcp/reload",
        "POST",
        requestId,
        undefined,
        decodeIntegrationMcp,
      ),
    installPlugin: (pluginId, requestId) =>
      mutation(
        `/v1/integrations/plugins/${segment(pluginId)}/install`,
        "POST",
        requestId,
        undefined,
        decodeIntegrationCatalog,
      ),
    uninstallPlugin: (pluginId, requestId) =>
      mutation(
        `/v1/integrations/plugins/${segment(pluginId)}`,
        "DELETE",
        requestId,
        undefined,
        decodeIntegrationCatalog,
      ),
    setSkillEnabled: (name, enabled, requestId) =>
      mutation(
        `/v1/integrations/skills/${segment(name)}/enabled`,
        "POST",
        requestId,
        { enabled },
        decodeIntegrationCatalog,
      ),
    readThreadSkillDefaults: (threadId) =>
      request(`/v1/threads/${segment(threadId)}/skill-defaults`, {}, (value) =>
        decodeThreadSkillDefaults(value, threadId),
      ),
    updateThreadSkillDefaults: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/skill-defaults`,
        "PUT",
        requestId,
        body,
        (value) => decodeThreadSkillDefaults(value, threadId),
      ),
    readThreadPluginGrants: (threadId) =>
      request(`/v1/threads/${segment(threadId)}/plugin-grants`, {}, (value) =>
        decodeThreadPluginGrants(value, threadId),
      ),
    updateThreadPluginGrants: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/plugin-grants`,
        "PUT",
        requestId,
        body,
        (value) => decodeThreadPluginGrants(value, threadId),
      ),
  };
}

function decodeIntegrationCatalog(value: unknown): IntegrationCatalogResource {
  const resource = strictRecord(value, [
    "skills",
    "plugins",
    ...(isRecord(value) && Object.hasOwn(value, "localSkillsIncomplete")
      ? ["localSkillsIncomplete"]
      : []),
  ]);
  return {
    ...(Object.hasOwn(resource, "localSkillsIncomplete")
      ? { localSkillsIncomplete: strictBoolean(resource.localSkillsIncomplete) }
      : {}),
    skills: strictArray(resource.skills).map((skill) => {
      const item = strictRecord(skill, [
        "id",
        "version",
        "displayName",
        "description",
        "shortDescription",
        "explicitOnly",
        "enabled",
        ...(isRecord(skill) && Object.hasOwn(skill, "source")
          ? ["source"]
          : []),
        ...(isRecord(skill) && Object.hasOwn(skill, "protected")
          ? ["protected"]
          : []),
      ]);
      return {
        id: strictString(item.id),
        version: strictString(item.version),
        displayName: strictString(item.displayName),
        description: strictString(item.description),
        shortDescription: nullableString(item.shortDescription),
        explicitOnly: strictBoolean(item.explicitOnly),
        enabled: strictBoolean(item.enabled),
        ...(Object.hasOwn(item, "source")
          ? { source: strictEnum(item.source, ["Catalyst", "local"] as const) }
          : {}),
        ...(Object.hasOwn(item, "protected")
          ? { protected: strictBoolean(item.protected) }
          : {}),
      };
    }),
    plugins: strictArray(resource.plugins).map((plugin) => {
      const item = strictRecord(plugin, [
        "id",
        "version",
        "availableVersion",
        "updateAvailable",
        "displayName",
        "description",
        "trust",
        "installed",
        "enabled",
        "permissions",
        "capabilityRoots",
      ]);
      const trust = strictEnum(item.trust, [
        "builtIn",
        "reviewed",
        "thirdParty",
      ] as const);
      return {
        id: strictString(item.id),
        version: nullableString(item.version),
        availableVersion: nullableString(item.availableVersion),
        updateAvailable: strictBoolean(item.updateAvailable),
        displayName: strictString(item.displayName),
        description: nullableString(item.description),
        trust,
        installed: strictBoolean(item.installed),
        enabled: strictBoolean(item.enabled),
        permissions: strictArray(item.permissions).map(strictString),
        capabilityRoots: strictArray(item.capabilityRoots).map((root) => {
          const entry = strictRecord(root, ["id", "displayName"]);
          return {
            id: strictString(entry.id),
            displayName: strictString(entry.displayName),
          };
        }),
      };
    }),
  };
}

function decodeIntegrationMcp(value: unknown): IntegrationMcpResource {
  const resource = strictRecord(value, ["servers", "stdioRecipes"]);
  return {
    servers: strictArray(resource.servers).map(decodeMcpServer),
    stdioRecipes: strictArray(resource.stdioRecipes).map((value) => {
      const recipe = strictRecord(value, [
        "id",
        "version",
        "displayName",
        "runtimeLabel",
        "packageLabel",
        "requiresProject",
      ]);
      return {
        id: strictString(recipe.id),
        version: strictString(recipe.version),
        displayName: strictString(recipe.displayName),
        runtimeLabel: strictString(recipe.runtimeLabel),
        packageLabel: strictString(recipe.packageLabel),
        requiresProject: strictBoolean(recipe.requiresProject),
      };
    }),
  };
}

function decodeMcpServer(value: unknown): McpServerResource {
  const server = strictRecord(value, [
    "name",
    "enabled",
    "required",
    "transport",
    "serverName",
    "serverVersion",
    "authStatus",
    "toolNames",
    "resourceCount",
    "resourceTemplateCount",
  ]);
  return {
    name: strictString(server.name),
    enabled: nullableBoolean(server.enabled),
    required: nullableBoolean(server.required),
    transport:
      server.transport === null ? null : decodeMcpTransport(server.transport),
    serverName: nullableString(server.serverName),
    serverVersion: nullableString(server.serverVersion),
    authStatus:
      server.authStatus === null
        ? null
        : strictEnum(server.authStatus, [
            "unsupported",
            "notLoggedIn",
            "bearerToken",
            "oauth",
          ] as const),
    toolNames: strictArray(server.toolNames).map(strictString),
    resourceCount: strictNonNegativeInteger(server.resourceCount),
    resourceTemplateCount: strictNonNegativeInteger(
      server.resourceTemplateCount,
    ),
  };
}

function decodeMcpTransport(value: unknown): McpServerTransportResource {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw invalidResponse();
  }
  if (value.type === "stdio") {
    const transport = strictRecord(value, [
      "type",
      "commandLabel",
      "argumentCount",
      "environmentVariables",
      "management",
    ]);
    return {
      type: "stdio",
      commandLabel: strictString(transport.commandLabel),
      argumentCount: strictNonNegativeInteger(transport.argumentCount),
      environmentVariables: strictArray(transport.environmentVariables).map(
        strictString,
      ),
      management: decodeMcpStdioManagement(transport.management),
    };
  }
  if (value.type === "http") {
    const transport = strictRecord(value, [
      "type",
      "endpointLabel",
      "bearerTokenEnvironmentVariable",
      "headerEnvironmentVariables",
    ]);
    return {
      type: "http",
      endpointLabel: strictString(transport.endpointLabel),
      bearerTokenEnvironmentVariable: nullableString(
        transport.bearerTokenEnvironmentVariable,
      ),
      headerEnvironmentVariables: strictStringRecord(
        transport.headerEnvironmentVariables,
      ),
    };
  }
  throw invalidResponse();
}

function decodeMcpStdioManagement(value: unknown) {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw invalidResponse();
  }
  if (value.type === "unmanaged") {
    strictRecord(value, ["type"]);
    return { type: "unmanaged" } as const;
  }
  const management = strictRecord(value, [
    "type",
    "recipeId",
    "recipeVersion",
    "project",
  ]);
  if (management.type !== "recipe") throw invalidResponse();
  const project =
    management.project === null
      ? null
      : strictRecord(management.project, ["projectId", "relativePath"]);
  return {
    type: "recipe" as const,
    recipeId: strictString(management.recipeId),
    recipeVersion: strictString(management.recipeVersion),
    project:
      project === null
        ? null
        : {
            projectId: strictString(project.projectId),
            relativePath: strictString(project.relativePath),
          },
  };
}

function decodeMcpOauthStart(value: unknown): McpOauthStartResource {
  const resource = strictRecord(value, ["authorizationUrl"]);
  const authorizationUrl = strictString(resource.authorizationUrl);
  let parsed: URL;
  try {
    parsed = new URL(authorizationUrl);
  } catch {
    throw invalidResponse();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw invalidResponse();
  }
  return { authorizationUrl };
}

function decodeThreadSkillDefaults(
  value: unknown,
  expectedThreadId: string,
): ThreadSkillDefaultsResource {
  const resource = strictRecord(value, ["threadId", "revision", "skills"]);
  const threadId = strictString(resource.threadId);
  if (threadId !== expectedThreadId) throw invalidResponse();
  return {
    threadId,
    revision: strictNonNegativeInteger(resource.revision),
    skills: strictArray(resource.skills).map((skill) => {
      const item = strictRecord(skill, ["id", "version"]);
      return {
        id: strictString(item.id),
        version: strictString(item.version),
      };
    }),
  };
}

function decodeThreadPluginGrants(
  value: unknown,
  expectedThreadId: string,
): ThreadPluginGrantsResource {
  const resource = strictRecord(value, ["threadId", "revision", "grants"]);
  const threadId = strictString(resource.threadId);
  if (threadId !== expectedThreadId) throw invalidResponse();
  return {
    threadId,
    revision: strictNonNegativeInteger(resource.revision),
    grants: strictArray(resource.grants).map(decodePluginGrant),
  };
}

function decodePluginGrant(value: unknown): PluginGrantResource {
  const grant = strictRecord(value, [
    "pluginId",
    "version",
    "capabilityRootId",
    "scope",
  ]);
  return {
    pluginId: strictString(grant.pluginId),
    version: strictString(grant.version),
    capabilityRootId: strictString(grant.capabilityRootId),
    scope: strictEnum(grant.scope, ["turnOnly", "threadDefault"] as const),
  };
}

function strictRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw invalidResponse();
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw invalidResponse();
  }
  return value;
}

function strictStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw invalidResponse();
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, strictString(entry)]),
  );
}

function strictArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value;
}

function strictString(value: unknown): string {
  if (typeof value !== "string") throw invalidResponse();
  return value;
}

function nullableString(value: unknown): string | null {
  return value === null ? null : strictString(value);
}

function strictBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw invalidResponse();
  return value;
}

function nullableBoolean(value: unknown): boolean | null {
  return value === null ? null : strictBoolean(value);
}

function strictNonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidResponse();
  }
  return value as number;
}

function strictEnum<const T extends readonly string[]>(
  value: unknown,
  variants: T,
): T[number] {
  if (typeof value !== "string" || !variants.includes(value)) {
    throw invalidResponse();
  }
  return value as T[number];
}

function invalidResponse(): LocalApiError {
  return new LocalApiError(502, {
    code: "invalid_response",
    message: "Cata Local Backend returned an invalid response.",
    action: "Reconnect the desktop service.",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
