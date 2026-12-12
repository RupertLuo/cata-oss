// Boundary: integrations contracts for authenticated Cata Local Backend resources.

import type { SkillReference } from "./conversation";

export type PluginTrustResource = "builtIn" | "reviewed" | "thirdParty";

export interface PluginCapabilityRootResource {
  id: string;
  displayName: string;
}

export interface IntegrationPluginResource {
  id: string;
  version: string | null;
  availableVersion: string | null;
  updateAvailable: boolean;
  displayName: string;
  description: string | null;
  trust: PluginTrustResource;
  installed: boolean;
  enabled: boolean;
  permissions: string[];
  capabilityRoots: PluginCapabilityRootResource[];
}

export interface IntegrationSkillResource {
  id: string;
  version: string;
  displayName: string;
  description: string;
  shortDescription: string | null;
  explicitOnly: boolean;
  enabled: boolean;
  source?: "Catalyst" | "local";
  protected?: boolean;
}

export interface IntegrationCatalogResource {
  skills: IntegrationSkillResource[];
  plugins: IntegrationPluginResource[];
  localSkillsIncomplete?: boolean;
}

export type McpAuthStatusResource =
  | "unsupported"
  | "notLoggedIn"
  | "bearerToken"
  | "oauth";

export type McpServerTransportResource =
  | {
      type: "stdio";
      commandLabel: string;
      argumentCount: number;
      environmentVariables: string[];
      management:
        | {
            type: "recipe";
            recipeId: string;
            recipeVersion: string;
            project: { projectId: string; relativePath: string } | null;
          }
        | { type: "unmanaged" };
    }
  | {
      type: "http";
      endpointLabel: string;
      bearerTokenEnvironmentVariable: string | null;
      headerEnvironmentVariables: Record<string, string>;
    };

export interface McpServerResource {
  name: string;
  enabled: boolean | null;
  required: boolean | null;
  transport: McpServerTransportResource | null;
  serverName: string | null;
  serverVersion: string | null;
  authStatus: McpAuthStatusResource | null;
  toolNames: string[];
  resourceCount: number;
  resourceTemplateCount: number;
}

export interface IntegrationMcpResource {
  servers: McpServerResource[];
  stdioRecipes: McpStdioRecipeResource[];
}

export interface McpStdioRecipeResource {
  id: string;
  version: string;
  displayName: string;
  runtimeLabel: string;
  packageLabel: string;
  requiresProject: boolean;
}

export interface McpHeaderEnvironmentVariableRequest {
  header: string;
  environmentVariable: string;
}

export type McpServerTransportRequest =
  | {
      type: "stdioRecipe";
      recipeId: string;
      recipeVersion: string;
      project?: {
        projectId: string;
        relativePath: string;
      };
    }
  | {
      type: "http";
      url: string;
      bearerTokenEnvVar?: string;
      envHttpHeaders: McpHeaderEnvironmentVariableRequest[];
    };

export interface McpServerUpsertRequest {
  enabled: boolean;
  required: boolean;
  transport: McpServerTransportRequest;
}

export interface McpOauthStartResource {
  authorizationUrl: string;
}

export interface ThreadSkillDefaultsUpdateRequest {
  expectedRevision: number;
  skills: SkillReference[];
}

export interface ThreadSkillDefaultsResource {
  threadId: string;
  revision: number;
  skills: SkillReference[];
}

export type PluginGrantScopeResource = "turnOnly" | "threadDefault";

export interface PluginGrantResource {
  pluginId: string;
  version: string;
  capabilityRootId: string;
  scope: PluginGrantScopeResource;
}

export interface ThreadPluginGrantsUpdateRequest {
  expectedRevision: number;
  grants: PluginGrantResource[];
}

export interface ThreadPluginGrantsResource {
  threadId: string;
  revision: number;
  grants: PluginGrantResource[];
}
