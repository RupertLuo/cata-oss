export type IntegrationUpdateTarget =
  | { kind: "global"; resources: Array<"catalog" | "mcp"> }
  | {
      kind: "thread";
      threadId: string;
      resource: "skills" | "plugins";
    };

export function integrationUpdateTarget(
  payload: unknown,
): IntegrationUpdateTarget {
  if (isRecord(payload)) {
    if (payload.scope === "plugin" || payload.scope === "skill") {
      return { kind: "global", resources: ["catalog"] };
    }
    if (payload.scope === "mcp" || payload.scope === "mcpOauth") {
      return { kind: "global", resources: ["mcp"] };
    }
    if (typeof payload.threadId === "string" && payload.threadId.length > 0) {
      if (payload.scope === "skillDefaults") {
        return {
          kind: "thread",
          threadId: payload.threadId,
          resource: "skills",
        };
      }
      if (payload.scope === "pluginGrants") {
        return {
          kind: "thread",
          threadId: payload.threadId,
          resource: "plugins",
        };
      }
    }
  }
  return { kind: "global", resources: ["catalog", "mcp"] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
