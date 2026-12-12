// Boundary: MCP server list presentation and explicit server-level intents.

import type {
  IntegrationMcpResource,
  McpServerResource,
} from "../../local-backend/contracts";
import type { IntegrationMutationStatus } from "../../state/workbench-store";
import { LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import type { IntegrationConfirmation } from "./IntegrationConfirmationDialog";
import {
  authLabel,
  transportLabel,
} from "./integration-policy";

export interface McpPanelProps {
  resourceId?: string;
  busy: boolean;
  mcp: IntegrationMcpResource | null;
  mutations: Record<string, IntegrationMutationStatus>;
  oauthUrls: Record<string, string>;
  onConfigure: (server: McpServerResource | "new") => void;
  onConfirm: (confirmation: IntegrationConfirmation) => void;
  onInvalidateOauth: (name?: string) => void;
  onOauth: (name: string) => void;
  onReload: () => void;
}

export function McpPanel({
  resourceId,
  busy,
  mcp,
  mutations,
  oauthUrls,
  onConfigure,
  onConfirm,
  onInvalidateOauth,
  onOauth,
  onReload,
}: McpPanelProps) {
  return (
    <div>
      {!resourceId ? <div className="integration-panel-actions">
        <button className="primary-button" disabled={busy} onClick={() => onConfigure("new")} type="button">
          添加 MCP 服务器
        </button>
        <button
          className="secondary-button"
          disabled={busy}
          onClick={onReload}
          type="button"
        >
          重新加载 MCP
        </button>
      </div> : null}
      {!mcp ? <LoadingView label="正在加载 MCP 清单" variant="region" /> : (
        <div className="integration-card-list">
          {mcp.servers.filter((server) => !resourceId || server.name === resourceId).map((server) => {
            const mutation = mutations[`mcp:${server.name}`];
            return (
              <article aria-label={server.name} className="integration-card" key={server.name}>
                <div className="integration-card-heading">
                  <div><h2>{server.name}</h2><p>{transportLabel(server)}</p></div>
                  <span className="integration-badge">{server.enabled === false ? "已禁用" : "已启用"}</span>
                </div>
                <dl className="integration-facts">
                  <div><dt>启动策略</dt><dd>{server.required ? "必需" : "可选"}</dd></div>
                  <div><dt>服务</dt><dd>{[server.serverName, server.serverVersion].filter(Boolean).join(" ") || "尚未连接"}</dd></div>
                  <div><dt>认证</dt><dd>{authLabel(server.authStatus)}</dd></div>
                  <div><dt>能力</dt><dd>{server.toolNames.length} tools · {server.resourceCount} resources · {server.resourceTemplateCount} templates</dd></div>
                </dl>
                {server.transport?.type === "http" ? (
                  <p>Bearer 环境变量：{server.transport.bearerTokenEnvironmentVariable ?? "未设置"}</p>
                ) : server.transport?.type === "stdio" ? (
                  <p>环境变量名：{server.transport.environmentVariables.join(", ") || "无"}</p>
                ) : null}
                {server.authStatus === "notLoggedIn" && oauthUrls[server.name] ? (
                  <a href={oauthUrls[server.name]} rel="noreferrer" target="_blank">
                    继续授权 {server.name}
                  </a>
                ) : null}
                <MutationFailure status={mutation} />
                <div className="integration-card-actions">
                  {server.authStatus === "notLoggedIn" ? (
                    <button
                      className="primary-button"
                      disabled={busy}
                      onClick={() => onOauth(server.name)}
                      type="button"
                    >
                      登录 {server.name}
                    </button>
                  ) : null}
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() => onConfigure(server)}
                    type="button"
                  >
                    重新配置 {server.name}
                  </button>
                  <button
                    className="secondary-button danger"
                    disabled={busy}
                    onClick={() => onConfirm({
                      action: (actions) => {
                        onInvalidateOauth(server.name);
                        return actions.onRemoveMcpServer(server.name);
                      },
                      confirmLabel: "确认移除",
                      description: "移除后，任务将无法再调用此 MCP 服务器。",
                      scope: "mcp",
                      title: `移除 ${server.name}`,
                    })}
                    type="button"
                  >
                    移除 {server.name}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MutationFailure({ status }: { status?: IntegrationMutationStatus }) {
  return status?.status === "failed"
    ? <ErrorNotice compact context="MCP 操作失败" failure={status.failure} />
    : null;
}
