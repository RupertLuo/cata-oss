// Boundary: pure integration validation and presentation policy.

import type {
  IntegrationCatalogResource,
  McpServerResource,
  PluginGrantResource,
  SkillReference,
} from "../../local-backend/contracts";

export function uniqueSkills(skills: SkillReference[]): SkillReference[] {
  return skills.filter((skill, index) => skills.findIndex((candidate) => (
    candidate.id === skill.id && candidate.version === skill.version
  )) === index);
}

export function validSkillDefault(
  skill: SkillReference,
  catalog: IntegrationCatalogResource | null,
): boolean {
  return catalog?.skills.some((candidate) => (
    candidate.id === skill.id
    && candidate.version === skill.version
    && candidate.enabled
    && !candidate.explicitOnly
  )) ?? false;
}

export function sameGrant(
  left: PluginGrantResource,
  right: PluginGrantResource,
): boolean {
  return left.pluginId === right.pluginId
    && left.version === right.version
    && left.capabilityRootId === right.capabilityRootId
    && left.scope === right.scope;
}

export function uniqueGrants(
  grants: PluginGrantResource[],
): PluginGrantResource[] {
  return grants.filter((grant, index) => grants.findIndex((candidate) => (
    sameGrant(candidate, grant)
  )) === index);
}

export function validPluginGrant(
  grant: PluginGrantResource,
  catalog: IntegrationCatalogResource | null,
): boolean {
  if (grant.scope !== "threadDefault") return false;
  return catalog?.plugins.some((plugin) => (
    plugin.id === grant.pluginId
    && plugin.installed
    && plugin.enabled
    && plugin.version === grant.version
    && plugin.version !== null
    && plugin.capabilityRoots.some((root) => root.id === grant.capabilityRootId)
  )) ?? false;
}

export function mcpServerAuthority(server: McpServerResource): string {
  const transport = server.transport?.type === "http"
    ? [
        "http",
        server.transport.endpointLabel,
        server.transport.bearerTokenEnvironmentVariable,
        Object.entries(server.transport.headerEnvironmentVariables).sort(
          ([left], [right]) => left.localeCompare(right),
        ),
      ]
    : server.transport?.type === "stdio"
      ? [
          "stdio",
          server.transport.commandLabel,
          server.transport.argumentCount,
          [...server.transport.environmentVariables].sort(),
          server.transport.management,
        ]
      : null;
  return JSON.stringify([
    server.name,
    server.enabled,
    server.required,
    transport,
    server.serverName,
    server.serverVersion,
  ]);
}

export function trustLabel(
  trust: "builtIn" | "reviewed" | "thirdParty",
): string {
  return trust === "builtIn" ? "内置" : trust === "reviewed" ? "已审核" : "第三方";
}

export function authLabel(status: McpServerResource["authStatus"]): string {
  switch (status) {
    case "notLoggedIn": return "尚未登录";
    case "oauth": return "OAuth 已连接";
    case "bearerToken": return "环境变量 Token";
    case "unsupported": return "不支持登录";
    default: return "未知";
  }
}

export function transportLabel(server: McpServerResource): string {
  if (server.transport?.type === "http") return server.transport.endpointLabel;
  if (server.transport?.type === "stdio") {
    return `${server.transport.commandLabel} · ${server.transport.argumentCount} args`;
  }
  return "配置尚不可用";
}

export function integrationErrorMessage(code: string): string {
  switch (code) {
    case "integration_revision_stale":
      return "数据已更新。Cata 已刷新当前配置，请检查后重新提交。";
    case "integration_mutation_in_progress":
      return "此资源已有操作正在进行，请等待完成。";
    case "integration_state_unavailable":
      return "Integration 状态尚未就绪，请刷新后重试。";
    case "integration_catalog_unavailable":
      return "Cata marketplace catalog 暂时不可用。";
    case "integration_refresh_required":
      return "操作已应用，但状态需要刷新后才能确认。";
    case "invalid_integration_identifier":
    case "invalid_integration_request":
      return "配置未通过 Cata 安全校验。";
    default:
      return "操作未完成，请重试。";
  }
}
