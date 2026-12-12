import type {
  McpOauthStartResource,
  McpServerUpsertRequest,
  PluginGrantResource,
  SkillReference,
} from "../../local-backend/contracts";

export interface IntegrationsPageActions {
  onInstallPlugin: (pluginId: string) => Promise<unknown> | unknown;
  onReloadMcpServers: () => Promise<unknown> | unknown;
  onRemoveMcpServer: (name: string) => Promise<unknown> | unknown;
  onSetSkillEnabled: (
    name: string,
    enabled: boolean,
  ) => Promise<unknown> | unknown;
  onStartMcpOauth: (name: string) => Promise<McpOauthStartResource>;
  onUninstallPlugin: (pluginId: string) => Promise<unknown> | unknown;
  onUpdateThreadPluginGrants: (
    threadId: string,
    grants: PluginGrantResource[],
  ) => Promise<unknown> | unknown;
  onUpdateThreadSkillDefaults: (
    threadId: string,
    skills: SkillReference[],
  ) => Promise<unknown> | unknown;
  onUpsertMcpServer: (
    name: string,
    request: McpServerUpsertRequest,
  ) => Promise<unknown> | unknown;
}
