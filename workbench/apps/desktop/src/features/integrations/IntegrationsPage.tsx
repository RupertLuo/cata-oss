// Boundary: Integrations route composition; delegates policy, OAuth, and panel presentation.

import { useState } from "react";

import type {
  IntegrationCatalogResource,
  IntegrationMcpResource,
  McpServerResource,
  PluginGrantResource,
  ProjectResource,
  SkillReference,
  ThreadPluginGrantsResource,
  ThreadSkillDefaultsResource,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import type { IntegrationMutationStatus } from "../../state/workbench-store";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import {
  IntegrationConfirmationDialog,
  type IntegrationConfirmation,
} from "./IntegrationConfirmationDialog";
import { McpPanel } from "./McpPanel";
import { McpServerDialog } from "./McpServerDialog";
import { PluginPanel } from "./PluginPanel";
import { SkillPanel } from "./SkillPanel";
import {
  sameGrant,
  uniqueGrants,
  uniqueSkills,
  validPluginGrant,
  validSkillDefault,
} from "./integration-policy";
import { useMcpOauthController } from "./useMcpOauthController";
import "./integrations.css";
import { invokeAndRecordFailure } from "../../platform/error-diagnostics";

type Tab = "plugins" | "skills" | "mcp";

import type { IntegrationsPageActions } from "./integration-actions";
export type { IntegrationsPageActions } from "./integration-actions";

export function IntegrationsPage({
  actions,
  activeThreadId,
  authorityKey,
  catalog,
  draftThread,
  failure,
  mcp,
  mutations,
  pluginGrants,
  projects = [],
  refreshing,
  skillDefaults,
  threadRefreshing,
  resourceSelection,
}: {
  resourceSelection?: { type: Tab; id: string };
  actions: IntegrationsPageActions;
  activeThreadId: string | null;
  authorityKey?: string;
  catalog: IntegrationCatalogResource | null;
  draftThread: boolean;
  failure: AppFailure | null;
  mcp: IntegrationMcpResource | null;
  mutations: Record<string, IntegrationMutationStatus>;
  pluginGrants: ThreadPluginGrantsResource | null;
  projects?: ProjectResource[];
  refreshing: boolean;
  skillDefaults: ThreadSkillDefaultsResource | null;
  threadRefreshing: boolean;
}) {
  const [tab, setTab] = useState<Tab>(resourceSelection?.type ?? "plugins");
  const [confirmation, setConfirmation] = useState<IntegrationConfirmation | null>(null);
  const [mcpDialog, setMcpDialog] = useState<McpServerResource | "new" | null>(null);
  const oauth = useMcpOauthController({
    authorityKey,
    mcp,
    onStartMcpOauth: actions.onStartMcpOauth,
  });
  const mcpBusy = Object.entries(mutations).some(([key, status]) => (
    key.startsWith("mcp:") && status.status === "pending"
  ));
  const title = tab === "plugins" ? "Plugins" : tab === "skills" ? "Private Skills" : "MCP";
  const unavailable = !refreshing
    && failure !== null
    && (tab === "mcp" ? mcp === null : catalog === null);
  const run = (action: () => Promise<unknown> | unknown) => {
    invokeAndRecordFailure("integrations.action", action);
  };

  const updateSkillDefault = (skill: SkillReference, selected: boolean) => {
    if (!activeThreadId || !skillDefaults) return;
    if (skillDefaults.skills.some((candidate) => !validSkillDefault(candidate, catalog))) return;
    const next = selected
      ? uniqueSkills([...skillDefaults.skills, skill])
      : skillDefaults.skills.filter((candidate) => (
          candidate.id !== skill.id || candidate.version !== skill.version
        ));
    run(() => actions.onUpdateThreadSkillDefaults(activeThreadId, next));
  };
  const removeInvalidSkillDefault = (skill: SkillReference) => {
    if (!activeThreadId || !skillDefaults || validSkillDefault(skill, catalog)) return;
    run(() => actions.onUpdateThreadSkillDefaults(activeThreadId, skillDefaults.skills.filter(
      (candidate) => candidate.id !== skill.id || candidate.version !== skill.version,
    )));
  };
  const updatePluginGrant = (grant: PluginGrantResource, selected: boolean) => {
    if (!activeThreadId || !pluginGrants) return;
    if (pluginGrants.grants.some((candidate) => !validPluginGrant(candidate, catalog))) return;
    const next = selected
      ? uniqueGrants([...pluginGrants.grants, grant])
      : pluginGrants.grants.filter((candidate) => !sameGrant(candidate, grant));
    run(() => actions.onUpdateThreadPluginGrants(activeThreadId, next));
  };
  const removeInvalidPluginGrant = (grant: PluginGrantResource) => {
    if (!activeThreadId || !pluginGrants || validPluginGrant(grant, catalog)) return;
    run(() => actions.onUpdateThreadPluginGrants(
      activeThreadId,
      pluginGrants.grants.filter((candidate) => !sameGrant(candidate, grant)),
    ));
  };

  return (
    <section aria-label={resourceSelection ? "配置与对话默认" : undefined} aria-labelledby={resourceSelection ? undefined : "integrations-page-title"} className={resourceSelection ? "integration-resource-settings" : "integrations-page"}>
      {!resourceSelection ? <header className="integrations-header">
        <div>
          <p className="integrations-eyebrow">Cata integrations</p>
          <h1 id="integrations-page-title">{title}</h1>
          <p>由 Cata 本地后端提供的受控 Plugin、私有 Skill 与 MCP 管理。</p>
        </div>
        {refreshing ? <span className="integration-refreshing" role="status">正在刷新…</span> : null}
      </header> : null}

      <CatalystTabs.Root
        onValueChange={(value) => setTab(value as Tab)}
        value={tab}
      >
        {!resourceSelection ? <CatalystTabs.List activateOnFocus aria-label="Integrations" className="integration-tabs">
          {([
            ["plugins", "Plugins"],
            ["skills", "Private Skills"],
            ["mcp", "MCP"],
          ] as const).map(([id, label]) => (
            <CatalystTabs.Tab
              aria-controls={`integration-panel-${id}`}
              className={tab === id ? "is-active" : ""}
              id={`integration-tab-${id}`}
              key={id}
              value={id}
            >
              {label}
            </CatalystTabs.Tab>
          ))}
        </CatalystTabs.List> : null}

        {failure ? (
          <ErrorNotice compact context="集成操作失败" failure={failure} />
        ) : null}
        {resourceSelection ? null : draftThread ? (
          <p className="integration-context-note">
            草稿对话会在发送时应用显式选择；创建原生对话后才能保存默认 Skill 与 Plugin 权限。
          </p>
        ) : activeThreadId ? (
          <p className="integration-context-note">
            当前对话的默认选择使用 revision 校验；数据变化时会刷新而不会自动重试写入。
          </p>
        ) : (
          <p className="integration-context-note">选择一个对话后可以管理它的默认 Skill 与 Plugin 权限。</p>
        )}

        <CatalystTabs.Panel
          className="integration-tab-panel"
          id={`integration-panel-${tab}`}
          value={tab}
        >
          {unavailable ? null : tab === "plugins" ? (
            <PluginPanel
              resourceId={resourceSelection?.id}
              activeThreadId={activeThreadId}
              catalog={catalog}
              mutations={mutations}
              onConfirm={setConfirmation}
              onGrantChange={updatePluginGrant}
              onInvalidGrantRemove={removeInvalidPluginGrant}
              pluginGrants={pluginGrants}
              threadRefreshing={threadRefreshing}
            />
          ) : tab === "skills" ? (
            <SkillPanel
              resourceId={resourceSelection?.id}
              activeThreadId={activeThreadId}
              catalog={catalog}
              mutations={mutations}
              onConfirm={setConfirmation}
              onDefaultChange={updateSkillDefault}
              onInvalidDefaultRemove={removeInvalidSkillDefault}
              skillDefaults={skillDefaults}
              threadRefreshing={threadRefreshing}
            />
          ) : (
            <McpPanel
              resourceId={resourceSelection?.id}
              busy={mcpBusy}
              mcp={mcp}
              mutations={mutations}
              oauthUrls={oauth.authorizationUrls}
              onConfigure={(server) => {
                if (server !== "new") oauth.invalidate(server.name);
                setMcpDialog(server);
              }}
              onConfirm={setConfirmation}
              onInvalidateOauth={oauth.invalidate}
              onOauth={(name) => {
                void oauth.start(name);
              }}
              onReload={() => {
                oauth.invalidate();
                run(() => actions.onReloadMcpServers());
              }}
            />
          )}
        </CatalystTabs.Panel>
      </CatalystTabs.Root>

      {confirmation ? (
        <IntegrationConfirmationDialog
          confirmation={confirmation}
          disabled={confirmation.scope === "mcp" && mcpBusy}
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            run(() => confirmation.action(actions));
          }}
        />
      ) : null}
      {mcpDialog ? (
        <McpServerDialog
          busy={mcpBusy}
          onCancel={() => setMcpDialog(null)}
          onSubmit={(name, request) => {
            oauth.invalidate(name);
            setMcpDialog(null);
            run(() => actions.onUpsertMcpServer(name, request));
          }}
          projects={projects}
          recipes={mcp?.stdioRecipes ?? []}
          server={mcpDialog === "new" ? undefined : mcpDialog}
        />
      ) : null}
    </section>
  );
}
