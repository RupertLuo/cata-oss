// Boundary: skill library presentation; mutations remain owned by the integration binding.
import {
  ChevronLeft,
  MoreHorizontal,
  Plus,
  Search,
  SquarePen,
  X,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { CatalystTabs } from "../../ui/components/tabs/CatalystTabs";
import { LoadingView } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { invokeAndRecordFailure } from "../../platform/error-diagnostics";
import { IntegrationsPage } from "./IntegrationsPage";
import {
  IntegrationConfirmationDialog,
  type IntegrationConfirmation,
} from "./IntegrationConfirmationDialog";
import { McpServerDialog } from "./McpServerDialog";
import "./skill-library.css";

import { skillLibraryResources, type LibraryResourceType, type Resource } from "./skill-library-presentation";
export type { LibraryResourceType } from "./skill-library-presentation";
type Props = Omit<
  ComponentProps<typeof IntegrationsPage>,
  "resourceSelection"
> & {
  onStartConversation?: (prompt: string) => void;
  readOnly?: boolean;
};
const types: LibraryResourceType[] = ["Skill", "MCP", "Plugin"];
const tabIds = { Skill: "skills", MCP: "mcp", Plugin: "plugins" } as const;
const sourceLabels = {
  Catalyst: "Cata",
  local: "本地配置",
  thirdParty: "第三方",
};

export function SkillLibraryPage(props: Props) {
  // Authority changes remount this component at its composition root.
  const {
    actions,
    catalog,
    mcp,
    mutations,
    failure,
    refreshing,
    onStartConversation,
    readOnly = false,
  } = props;
  const [type, setType] = useState<LibraryResourceType>("Skill");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [mcpDialog, setMcpDialog] = useState(false);
  const [confirmation, setConfirmation] = useState<
    (IntegrationConfirmation & { resourceKey: string }) | null
  >(null);
  const page = useRef<HTMLElement>(null);
  const listScroll = useRef(0);
  const resources = skillLibraryResources(type, catalog, mcp);
  const selected = resources.find((resource) => resource.id === selectedId);
  const loaded = type === "MCP" ? mcp !== null : catalog !== null;
  const mcpBusy = Object.entries(mutations).some(
    ([key, status]) => key.startsWith("mcp:") && status.status === "pending",
  );
  const busy = (resource: Resource) =>
    readOnly ||
    mutations[resource.mutationKey]?.status === "pending" ||
    (type === "MCP" && mcpBusy);
  const matches = (resource: Resource, needle: string) =>
    `${resource.name} ${resource.description}`
      .toLocaleLowerCase()
      .includes(needle.trim().toLocaleLowerCase());
  const visible = resources.filter(
    (resource) =>
      resource.added &&
      (source === "all" || source === resource.source) &&
      matches(resource, query),
  );
  const catalogItems = resources.filter((resource) =>
    matches(resource, catalogQuery),
  );
  const run = (action: () => unknown) =>
    invokeAndRecordFailure("skill-library.action", action);
  useLayoutEffect(() => {
    if (page.current)
      page.current.scrollTop = selected ? 0 : listScroll.current;
  }, [selectedId, Boolean(selected)]);
  const openDetail = (resource: Resource) => {
    listScroll.current = page.current?.scrollTop ?? 0;
    setSelectedId(resource.id);
  };
  const openAdd = () => {
    if (type === "MCP") setMcpDialog(true);
    else {
      setCatalogQuery("");
      setCatalogOpen(true);
    }
  };
  const startConversation = (resource?: Resource) => {
    const prompt = resource
      ? `帮我修改 ${type}「${resource.name}」。请先读取当前配置，和我确认需要调整的内容。`
      : `帮我创建一个 ${type}。请先和我确认目标、使用场景与输入输出，再开始创建。`;
    onStartConversation?.(prompt);
  };
  const remove = (resource: Resource) =>
    setConfirmation({
      resourceKey: resource.mutationKey,
      title: `移除 ${resource.name}`,
      confirmLabel: "确认移除",
      description:
        type === "Skill"
          ? "移除后，此 Skill 将被禁用，不再用于新任务。你可以从工具库重新添加。"
          : `移除后，新任务将无法使用此 ${type}。`,
      scope: type === "MCP" ? "mcp" : undefined,
      action: (binding) =>
        type === "Skill"
          ? binding.onSetSkillEnabled(resource.id, false)
          : type === "Plugin"
            ? binding.onUninstallPlugin(resource.id)
            : binding.onRemoveMcpServer(resource.id),
    });
  const add = (resource: Resource) => {
    if (type === "Skill")
      run(() => actions.onSetSkillEnabled(resource.id, true));
    else run(() => actions.onInstallPlugin(resource.id));
  };
  const resourceActions = (resource: Resource) => (
    <div className="skill-library-actions">
      {resource.source === "local" && onStartConversation ? (
        <button
          className="skill-library-text-button"
          disabled={readOnly}
          onClick={() => startConversation(resource)}
          type="button"
        >
          用对话修改
        </button>
      ) : null}
      <CatalystMenu.Root>
        <CatalystMenu.Trigger
          aria-label={`更多操作 ${resource.name}`}
          className="skill-library-icon-button"
          disabled={busy(resource)}
        >
          <MoreHorizontal size={18} />
        </CatalystMenu.Trigger>
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner align="end" side="bottom">
            <CatalystMenu.Popup aria-label={`${resource.name} 操作`}>
              <CatalystMenu.Item onClick={() => remove(resource)}>
                移除
              </CatalystMenu.Item>
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
      </CatalystMenu.Root>
    </div>
  );
  const mutationFailure = (resource: Resource) => {
    const mutation = mutations[resource.mutationKey];
    return mutation?.status === "failed" ? (
      <ErrorNotice
        compact
        context={`${type} 操作失败`}
        failure={mutation.failure}
      />
    ) : null;
  };

  return (
    <section
      aria-label="技能库"
      className={`skill-library-page${selected ? " is-detail" : ""}`}
      ref={page}
    >
      {selected ? (
        <>
          <header className="skill-library-detail-header">
            <button
              className="skill-library-back"
              onClick={() => setSelectedId(null)}
              type="button"
            >
              <ChevronLeft size={16} />
              技能库
            </button>
            <div className="skill-library-detail-heading">
              <div>
                <p className="skill-library-eyebrow">{type}</p>
                <h1>{selected.name}</h1>
                <p>
                  {sourceLabels[selected.source]}
                  {selected.protected ? " · 受保护" : ""}
                </p>
              </div>
              {resourceActions(selected)}
            </div>
          </header>
          <div className="skill-library-detail-content">
            {selected.protected ? (
              <section className="skill-library-protected">
                <strong>实现受保护</strong>
                <p>
                  可查看和使用公开能力，内部指令、代码与参考资源不对外展示。
                </p>
              </section>
            ) : null}
            <section className="skill-library-detail-section">
              <h2>说明</h2>
              <p>{selected.description}</p>
            </section>
            {selected.server ? (
              <section className="skill-library-detail-section">
                <h2>Tools</h2>
                {selected.server.toolNames.length ? (
                  <ul>
                    {selected.server.toolNames.map((name) => (
                      <li key={name}>{name}</li>
                    ))}
                  </ul>
                ) : (
                  <p>尚未发现可用工具。</p>
                )}
              </section>
            ) : null}
            <section className="skill-library-detail-section">
              <h2>配置与对话默认</h2>
              {readOnly ? (
                <p>正在准备更新，暂时无法修改配置。</p>
              ) : (
                <IntegrationsPage
                  {...props}
                  key={`${type}:${selected.id}`}
                  resourceSelection={{ type: tabIds[type], id: selected.id }}
                />
              )}
            </section>
          </div>
        </>
      ) : (
        <>
          <header className="skill-library-header">
            <div>
              <p className="skill-library-eyebrow">Cata tools</p>
              <h1>技能库</h1>
              <p>管理已添加和自己创建的 Skill、MCP 与 Plugin。</p>
            </div>
            {refreshing ? <span role="status">正在刷新…</span> : null}
          </header>
          <CatalystTabs.Root
            value={type}
            onValueChange={(value) => {
              setType(value as LibraryResourceType);
              setQuery("");
              setSource("all");
              setSelectedId(null);
              listScroll.current = 0;
            }}
          >
            <CatalystTabs.List
              activateOnFocus
              aria-label="工具类型"
              className="skill-library-tabs"
            >
              {types.map((item) => (
                <CatalystTabs.Tab key={item} value={item}>
                  {item}
                </CatalystTabs.Tab>
              ))}
            </CatalystTabs.List>
            <CatalystTabs.Panel value={type}>
              <div className="skill-library-toolbar">
                <div className="skill-library-filters">
                  <label className="skill-library-search">
                    <Search size={15} />
                    <input
                      aria-label={`搜索 ${type}`}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={`搜索 ${type}`}
                      type="search"
                      value={query}
                    />
                  </label>
                  <label className="skill-library-source">
                    <span>来源</span>
                    <select
                      aria-label="来源"
                      onChange={(event) => setSource(event.target.value)}
                      value={source}
                    >
                      <option value="all">全部</option>
                      <option value="self">我创建的</option>
                      {type !== "MCP" ? (
                        <option value="Catalyst">Cata</option>
                      ) : null}
                      {type !== "Plugin" ? (
                        <option value="local">本地配置</option>
                      ) : null}
                      {type === "Plugin" ? (
                        <option value="thirdParty">第三方</option>
                      ) : null}
                    </select>
                  </label>
                </div>
                <div className="skill-library-actions">
                  <button
                    className="secondary-button"
                    disabled={readOnly || !loaded}
                    onClick={openAdd}
                    type="button"
                  >
                    <Plus size={16} />
                    添加 {type}
                  </button>
                  <button
                    className="primary-button"
                    disabled={readOnly || !onStartConversation}
                    onClick={() => startConversation()}
                    type="button"
                  >
                    <SquarePen size={16} />
                    新建 {type}
                  </button>
                </div>
              </div>
              {failure ? (
                <ErrorNotice
                  compact
                  context="技能库加载失败"
                  failure={failure}
                />
              ) : null}
              {type === "Skill" && catalog?.localSkillsIncomplete ? (
                <p className="integration-policy-warning" role="status">
                  部分本地技能未能完成加载，当前列表可能不完整。
                </p>
              ) : null}
              {loaded ? (
                <p className="skill-library-result-count" aria-live="polite">
                  当前显示 {visible.length} 项
                </p>
              ) : null}
              {!loaded ? (
                failure ? null : (
                  <LoadingView label={`正在加载 ${type}`} variant="region" />
                )
              ) : (
                <div aria-label={`${type} 列表`} className="skill-library-list">
                  {visible.length ? (
                    visible.map((resource) => (
                      <article
                        className="skill-library-row"
                        key={resource.id}
                        aria-label={resource.name}
                      >
                        <button
                          aria-label={`打开 ${resource.name}`}
                          className="skill-library-resource-open"
                          onClick={() => openDetail(resource)}
                          type="button"
                        >
                          <span className="skill-library-resource-name">
                            {resource.name}
                            <small>
                              {sourceLabels[resource.source]}
                              {resource.protected ? " · 受保护" : ""}
                            </small>
                          </span>
                          <span className="skill-library-description">
                            {resource.description}
                          </span>
                        </button>
                        {resourceActions(resource)}
                        {mutationFailure(resource)}
                      </article>
                    ))
                  ) : (
                    <div className="skill-library-empty">
                      <h2>
                        {query.trim() || source !== "all"
                          ? "没有匹配结果"
                          : `还没有 ${type}`}
                      </h2>
                      <p>
                        {source === "self"
                          ? "暂时无法按创建者筛选，已创建的资源可先在「全部」中查找。"
                          : query.trim() || source !== "all"
                            ? "换个关键词或来源，或清除当前筛选。"
                            : `从工具库添加，或通过普通对话新建自己的 ${type}。`}
                      </p>
                      <div className="skill-library-actions">
                        {query || source !== "all" ? (
                          <button
                            className="secondary-button"
                            onClick={() => {
                              setQuery("");
                              setSource("all");
                            }}
                            type="button"
                          >
                            清除筛选
                          </button>
                        ) : (
                          <button
                            className="secondary-button"
                            disabled={readOnly}
                            onClick={openAdd}
                            type="button"
                          >
                            <Plus size={16} />
                            添加 {type}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </CatalystTabs.Panel>
          </CatalystTabs.Root>
        </>
      )}
      <CatalystDialog.Root open={catalogOpen} onOpenChange={setCatalogOpen}>
        <CatalystDialog.Portal>
          <CatalystDialog.Viewport className="integration-dialog-backdrop">
            <CatalystDialog.Popup className="integration-dialog skill-library-catalog">
              <header>
                <div>
                  <CatalystDialog.Title>添加 {type}</CatalystDialog.Title>
                  <CatalystDialog.Description>
                    选择已有的 {type}，添加到当前列表。
                  </CatalystDialog.Description>
                </div>
                <CatalystDialog.Close
                  aria-label="关闭工具库"
                  className="skill-library-icon-button"
                >
                  <X size={18} />
                </CatalystDialog.Close>
              </header>
              <label className="skill-library-search">
                <Search size={15} />
                <input
                  aria-label={`搜索工具库 ${type}`}
                  onChange={(event) => setCatalogQuery(event.target.value)}
                  placeholder={`搜索 ${type}`}
                  type="search"
                  value={catalogQuery}
                />
              </label>
              <div className="skill-library-catalog-list">
                {catalogItems.length ? (
                  catalogItems.map((resource) => (
                    <article
                      className="skill-library-catalog-row"
                      key={resource.id}
                    >
                      <div>
                        <h3>{resource.name}</h3>
                        <p>{resource.description}</p>
                        <small>
                          {sourceLabels[resource.source]}
                          {resource.protected ? " · 受保护" : ""}
                        </small>
                        {type === "Plugin" &&
                        catalog?.plugins.find(
                          (plugin) => plugin.id === resource.id,
                        )?.permissions.length ? (
                          <p>
                            所需权限：
                            {catalog.plugins
                              .find((plugin) => plugin.id === resource.id)
                              ?.permissions.join("、")}
                          </p>
                        ) : null}
                        {mutationFailure(resource)}
                      </div>
                      <button
                        aria-label={`${resource.added ? "已添加" : "添加"} ${resource.name}`}
                        className={
                          resource.added
                            ? "skill-library-text-button"
                            : "secondary-button"
                        }
                        disabled={resource.added || busy(resource)}
                        onClick={() => add(resource)}
                        type="button"
                      >
                        {resource.added
                          ? "已添加"
                          : busy(resource)
                            ? "添加中…"
                            : "添加"}
                      </button>
                    </article>
                  ))
                ) : (
                  <p className="skill-library-empty">
                    {catalogQuery ? "没有匹配结果" : "暂无可添加的资源"}
                  </p>
                )}
              </div>
            </CatalystDialog.Popup>
          </CatalystDialog.Viewport>
        </CatalystDialog.Portal>
      </CatalystDialog.Root>
      {mcpDialog ? (
        <McpServerDialog
          busy={mcpBusy || readOnly}
          onCancel={() => setMcpDialog(false)}
          onSubmit={(name, request) => {
            setMcpDialog(false);
            run(() => actions.onUpsertMcpServer(name, request));
          }}
          projects={props.projects ?? []}
          recipes={mcp?.stdioRecipes ?? []}
        />
      ) : null}
      {confirmation ? (
        <IntegrationConfirmationDialog
          confirmation={confirmation}
          disabled={
            readOnly ||
            mutations[confirmation.resourceKey]?.status === "pending" ||
            (confirmation.scope === "mcp" && mcpBusy)
          }
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            run(async () => {
              await confirmation.action(actions);
              setSelectedId(null);
            });
          }}
        />
      ) : null}
    </section>
  );
}
