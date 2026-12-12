// Boundary: Plugin catalog, installation, and thread-default grant presentation.

import type {
  IntegrationCatalogResource,
  PluginGrantResource,
  ThreadPluginGrantsResource,
} from "../../local-backend/contracts";
import type { IntegrationMutationStatus } from "../../state/workbench-store";
import { CatalystCheckbox } from "../../ui/components/form/CatalystCheckbox";
import { LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import type { IntegrationConfirmation } from "./IntegrationConfirmationDialog";
import {
  sameGrant,
  trustLabel,
  validPluginGrant,
} from "./integration-policy";

export interface PluginPanelProps {
  resourceId?: string;
  activeThreadId: string | null;
  catalog: IntegrationCatalogResource | null;
  mutations: Record<string, IntegrationMutationStatus>;
  onConfirm: (confirmation: IntegrationConfirmation) => void;
  onGrantChange: (grant: PluginGrantResource, selected: boolean) => void;
  onInvalidGrantRemove: (grant: PluginGrantResource) => void;
  pluginGrants: ThreadPluginGrantsResource | null;
  threadRefreshing: boolean;
}

export function PluginPanel({
  resourceId,
  activeThreadId,
  catalog,
  mutations,
  onConfirm,
  onGrantChange,
  onInvalidGrantRemove,
  pluginGrants,
  threadRefreshing,
}: PluginPanelProps) {
  if (!catalog) return <LoadingView label="正在加载插件目录" variant="region" />;
  const hasInvalidGrants = pluginGrants?.grants.some(
    (grant) => !validPluginGrant(grant, catalog),
  ) ?? false;
  const grantControlsDisabled = !activeThreadId
    || !pluginGrants
    || hasInvalidGrants
    || threadRefreshing
    || isPending(mutations, `pluginGrants:${activeThreadId}`);
  return (
    <div className="integration-card-list">
      {catalog.plugins.filter((plugin) => !resourceId || plugin.id === resourceId).map((plugin) => {
        const resourceKey = `plugin:${plugin.id}`;
        const mutation = mutations[resourceKey];
        const version = plugin.version;
        return (
          <article aria-label={plugin.displayName} className="integration-card" key={plugin.id}>
            <div className="integration-card-heading">
              <div>
                <h2>{plugin.displayName}</h2>
                <p>{plugin.description ?? "此 Plugin 未提供描述。"}</p>
              </div>
              <span className={`integration-badge trust-${plugin.trust}`}>
                {trustLabel(plugin.trust)}
              </span>
            </div>
            <dl className="integration-facts">
              <div><dt>状态</dt><dd>{plugin.installed ? "已安装" : "未安装"}{plugin.enabled ? " · 已启用" : ""}</dd></div>
              <div><dt>版本</dt><dd>{plugin.version ?? plugin.availableVersion ?? "未知"}{plugin.updateAvailable ? " · 有更新" : ""}</dd></div>
            </dl>
            <section aria-label={`${plugin.displayName} 请求的权限`}>
              <h3>请求的权限</h3>
              {plugin.permissions.length > 0
                ? <ul>{plugin.permissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
                : <p>未声明额外权限。</p>}
            </section>
            {plugin.installed && plugin.enabled && version ? (
              <fieldset className="integration-defaults" disabled={grantControlsDisabled}>
                <legend>当前对话默认权限</legend>
                {plugin.capabilityRoots.map((root) => {
                  const grant: PluginGrantResource = {
                    pluginId: plugin.id,
                    version,
                    capabilityRootId: root.id,
                    scope: "threadDefault",
                  };
                  return (
                    <label className="integration-check" key={root.id}>
                      <CatalystCheckbox.Root
                        checked={pluginGrants?.grants.some((candidate) => sameGrant(candidate, grant)) ?? false}
                        disabled={grantControlsDisabled}
                        onCheckedChange={(checked) => onGrantChange(grant, checked)}
                      >
                        <CatalystCheckbox.Indicator />
                      </CatalystCheckbox.Root>
                      默认允许 {root.displayName}
                    </label>
                  );
                })}
              </fieldset>
            ) : plugin.installed && plugin.enabled ? (
              <p className="integration-policy-warning">
                无法确认 {plugin.displayName} 的已安装版本，已停止创建默认授权。
              </p>
            ) : null}
            <MutationFailure status={mutation} />
            <div className="integration-card-actions">
              <button
                className={plugin.installed ? "secondary-button" : "primary-button"}
                disabled={mutation?.status === "pending"}
                onClick={() => onConfirm(plugin.installed
                  ? {
                      action: (actions) => actions.onUninstallPlugin(plugin.id),
                      confirmLabel: "确认移除",
                      description: "移除后，此 Plugin 将不再向新任务提供能力。",
                      title: `移除 ${plugin.displayName}`,
                    }
                  : {
                      action: (actions) => actions.onInstallPlugin(plugin.id),
                      confirmLabel: "确认安装",
                      description: "Cata 本地后端将从受控 marketplace 解析并安装此 Plugin。",
                      title: `安装 ${plugin.displayName}`,
                    })}
                type="button"
              >
                {plugin.installed ? `移除 ${plugin.displayName}` : `安装 ${plugin.displayName}`}
              </button>
            </div>
          </article>
        );
      })}
      {activeThreadId && pluginGrants ? (
        <UnavailablePluginGrants
          catalog={catalog}
          disabled={threadRefreshing || isPending(mutations, `pluginGrants:${activeThreadId}`)}
          grants={pluginGrants.grants}
          onRemove={onInvalidGrantRemove}
        />
      ) : null}
    </div>
  );
}

function UnavailablePluginGrants({
  catalog,
  disabled,
  grants,
  onRemove,
}: {
  catalog: IntegrationCatalogResource;
  disabled: boolean;
  grants: PluginGrantResource[];
  onRemove: (grant: PluginGrantResource) => void;
}) {
  const unavailable = grants.filter((grant) => !validPluginGrant(grant, catalog));
  if (unavailable.length === 0) return null;
  return (
    <article aria-label="不可用 Plugin 授权" className="integration-card integration-policy-card">
      <h2>不可用 Plugin 授权</h2>
      <p>这些授权不再匹配已启用 Plugin 的已安装版本，只能移除。</p>
      {unavailable.map((grant) => (
        <label className="integration-check" key={`${grant.pluginId}@${grant.version}:${grant.capabilityRootId}:${grant.scope}`}>
          <CatalystCheckbox.Root
            checked
            disabled={disabled}
            onCheckedChange={() => onRemove(grant)}
          >
            <CatalystCheckbox.Indicator />
          </CatalystCheckbox.Root>
          移除不可用授权 {grant.pluginId} {grant.capabilityRootId} {grant.version}
        </label>
      ))}
    </article>
  );
}

function MutationFailure({ status }: { status?: IntegrationMutationStatus }) {
  return status?.status === "failed"
    ? <ErrorNotice compact context="插件操作失败" failure={status.failure} />
    : null;
}

function isPending(
  mutations: Record<string, IntegrationMutationStatus>,
  key: string,
): boolean {
  return mutations[key]?.status === "pending";
}
