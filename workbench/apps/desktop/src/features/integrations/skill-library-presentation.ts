import type {
  IntegrationCatalogResource,
  IntegrationMcpResource,
  McpServerResource,
} from "../../local-backend/contracts";

export type LibraryResourceType = "Skill" | "MCP" | "Plugin";
type Source = "Catalyst" | "local" | "thirdParty";
export interface Resource {
  id: string;
  name: string;
  description: string;
  source: Source;
  protected: boolean;
  added: boolean;
  mutationKey: string;
  server?: McpServerResource;
}
export function skillLibraryResources(
  type: LibraryResourceType,
  catalog: IntegrationCatalogResource | null,
  mcp: IntegrationMcpResource | null,
): Resource[] {
  return type === "Skill"
    ? (catalog?.skills ?? []).map((skill) => ({
        id: skill.id,
        name: skill.displayName,
        description: skill.description,
        source: skill.source ?? "Catalyst",
        protected: skill.protected ?? true,
        added: skill.enabled,
        mutationKey: `skill:${skill.id}`,
      }))
    : type === "Plugin"
      ? (catalog?.plugins ?? []).map((plugin) => ({
          id: plugin.id,
          name: plugin.displayName,
          description: plugin.description ?? "此 Plugin 未提供描述。",
          source: plugin.trust === "thirdParty" ? "thirdParty" : "Catalyst",
          protected: plugin.trust === "builtIn",
          added: plugin.installed,
          mutationKey: `plugin:${plugin.id}`,
        }))
      : (mcp?.servers ?? []).map((server) => ({
          id: server.name,
          name: server.name,
          description: `${server.serverName ?? server.name} · ${server.toolNames.length} 个工具${server.enabled === false ? " · 已禁用" : ""}`,
          // The API does not identify authorship; local configuration is not proof of "created by me".
          source: "local",
          protected: false,
          added: true,
          mutationKey: `mcp:${server.name}`,
          server,
        }));
}
