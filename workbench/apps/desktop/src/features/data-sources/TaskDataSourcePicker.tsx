import { LocalApiError } from "../../local-backend/local-api-error";
import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { useEffect, useRef, useState } from "react";
import { Database, ChevronDown } from "lucide-react";
import {
  defaultDataSources,
  type TaskDataSourceResource,
  type TaskDataSourceSelection,
} from "../../local-backend/contracts/data-sources";
import type { McpServerResource } from "../../local-backend/contracts/integrations";
import { accountAuthorityIdentity } from "../../local-backend/contracts/account";
import {
  builtInSourceStatus,
  mcpSourceStatus,
  type TaskSourceStatus,
  type TaskSourceStatusContext,
} from "./task-data-source-status";
import "./TaskDataSourcePicker.css";

export interface TaskDataSourceActions {
  readTaskDataSources?(threadId: string): Promise<TaskDataSourceResource>;
  writeTaskDataSources?(
    threadId: string,
    revision: number,
    selection: TaskDataSourceSelection,
    requestId: string,
  ): Promise<TaskDataSourceResource>;
}
export function TaskDataSourcePicker({
  threadId,
  actions,
  servers = [],
  account,
  providerCatalog,
  catalogStatus,
  draftSelection,
  onDraftChange,
  onBusyChange,
}: {
  threadId: string | null;
  actions: TaskDataSourceActions;
  servers?: McpServerResource[];
  draftSelection: TaskDataSourceSelection;
  onDraftChange(selection: TaskDataSourceSelection): void;
  onBusyChange(busy: boolean): void;
} & Omit<TaskSourceStatusContext, "servers">) {
  const [open, setOpen] = useState(false),
    [policy, setPolicy] = useState<TaskDataSourceResource | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const generation = useRef(0),
    popup = useRef<HTMLDivElement>(null);
  const pending = useRef<{
    id: string;
    revision: number;
    selection: TaskDataSourceSelection;
  } | null>(null);
  const read = actions.readTaskDataSources,
    write = actions.writeTaskDataSources;
  const authorityKey = account
    ? accountAuthorityIdentity(account)
    : "unspecified";
  async function load() {
    if (!threadId || !read) return;
    const id = ++generation.current;
    setBusy(true);
    setError(false);
    setUnsupported(false);
    try {
      const next = await read(threadId);
      if (generation.current === id) {
        setPolicy(next);
        pending.current = null;
      }
    } catch (failure) {
      if (generation.current === id) {
        setError(true);
        setUnsupported(
          failure instanceof LocalApiError &&
            failure.code === "task_data_sources_runtime_unsupported",
        );
      }
    } finally {
      if (generation.current === id) setBusy(false);
    }
  }
  useEffect(() => {
    setPolicy(null);
    pending.current = null;
    setError(false);
    setBusy(false);
    void load();
    return () => {
      generation.current += 1;
    };
  }, [threadId, read, authorityKey]);
  useEffect(() => {
    onBusyChange(Boolean(pending.current));
    return () => onBusyChange(false);
  }, [busy, policy, error, threadId, onBusyChange]);
  async function save(selection: TaskDataSourceSelection) {
    if (!threadId) {
      onDraftChange(selection);
      return;
    }
    if (busy || !policy || !write) return;
    const original = pending.current;
    const attempt =
      original &&
      JSON.stringify(original.selection) === JSON.stringify(selection)
        ? original
        : { id: crypto.randomUUID(), revision: policy.revision, selection };
    pending.current = attempt;
    const id = generation.current;
    setBusy(true);
    setError(false);
    try {
      const next = await write(
        threadId,
        attempt.revision,
        attempt.selection,
        attempt.id,
      );
      if (id === generation.current) {
        setPolicy(next);
        pending.current = null;
      }
    } catch {
      if (id === generation.current) setError(true);
    } finally {
      if (id === generation.current) setBusy(false);
    }
  }
  const selection = threadId
    ? (policy?.selection ?? defaultDataSources())
    : draftSelection;
  const disabled = busy || Boolean(threadId && !policy);
  const enabled =
    Number(selection.marketData) +
    Number(selection.webSearch) +
    Number(selection.research);
  return (
    <CatalystPopover.Root open={open} onOpenChange={setOpen}>
      <div className="task-sources" ref={popup}>
        <CatalystPopover.Trigger
          className="task-sources__trigger"
          aria-expanded={open}
        >
          <Database size={14} />
          <span className="task-sources__label">数据源</span>
          {enabled < 3 || selection.disabledMcpServers.length ? (
            <span className="task-sources__badge">已限定</span>
          ) : null}
          <ChevronDown size={12} />
        </CatalystPopover.Trigger>
        <CatalystPopover.Portal>
          <CatalystPopover.Positioner
            align="start"
            side="top"
            sideOffset={10}
            collisionPadding={12}
          >
            <CatalystPopover.Popup
              className="task-sources__popup"
              role="dialog"
              aria-label="本次任务的数据源"
            >
              <strong>本次任务的数据源</strong>
              {(
                [
                  ["marketData", "结构化财务数据"],
                  ["webSearch", "网页检索与浏览"],
                  ["research", "研究资料与新闻"],
                ] as const
              ).map(([key, label]) => {
                const status = builtInSourceStatus(key, {
                  account,
                  providerCatalog,
                  catalogStatus,
                  servers,
                });
                return (
                  <div className="task-sources__entry" key={key}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selection[key]}
                        disabled={disabled}
                        onChange={(event) =>
                          void save({
                            ...selection,
                            [key]: event.target.checked,
                          })
                        }
                      />
                      <span>{label}</span>
                      <small>
                        {selection[key] ? status.summary : "本任务已关闭"}
                      </small>
                    </label>
                    <SourceDetails status={status} label={label} />
                  </div>
                );
              })}
              {servers
                .filter(
                  (server) =>
                    ![
                      "cata_browser",
                      "cata_news",
                      "cata_ppt_pro",
                      "cata_visualizations",
                    ].includes(server.name),
                )
                .map((server) => {
                  const status = mcpSourceStatus(server, account);
                  return (
                    <div className="task-sources__entry" key={server.name}>
                      <label>
                        <input
                          type="checkbox"
                          checked={
                            !selection.disabledMcpServers.includes(server.name)
                          }
                          disabled={disabled || server.enabled === false}
                          onChange={(event) =>
                            void save({
                              ...selection,
                              disabledMcpServers: event.target.checked
                                ? selection.disabledMcpServers.filter(
                                    (name) => name !== server.name,
                                  )
                                : [
                                    ...selection.disabledMcpServers,
                                    server.name,
                                  ],
                            })
                          }
                        />
                        <span>{server.name}</span>
                        <small>
                          {selection.disabledMcpServers.includes(server.name)
                            ? "本任务已关闭"
                            : status.summary}
                        </small>
                      </label>
                      <SourceDetails status={status} label={server.name} />
                    </div>
                  );
                })}
              <p>
                勾选仅代表本任务允许使用，不代表授权或连接正常。仅影响后续数据工具调用，已有对话内容仍会保留。
              </p>
              {unsupported ? (
                <p role="status">当前运行时尚不支持任务选源，请更新后重试。</p>
              ) : null}
              {busy ? (
                <p role="status">正在保存或读取…</p>
              ) : error ? (
                <div role="status">
                  未确认最新选择。
                  {pending.current ? (
                    <button
                      type="button"
                      onClick={() => void save(pending.current!.selection)}
                    >
                      重试保存
                    </button>
                  ) : null}
                  <button type="button" onClick={() => void load()}>
                    重新读取
                  </button>
                </div>
              ) : (
                <small>
                  {threadId ? "已保存到当前任务" : "将在首条消息发送前应用"}
                </small>
              )}
            </CatalystPopover.Popup>
          </CatalystPopover.Positioner>
        </CatalystPopover.Portal>
      </div>
    </CatalystPopover.Root>
  );
}

function SourceDetails({
  status,
  label,
}: {
  status: TaskSourceStatus;
  label: string;
}) {
  return (
    <details className="task-sources__details">
      <summary aria-label={`${label}的授权与覆盖`}>授权与覆盖</summary>
      <dl>
        {status.details.map((detail) => (
          <div key={detail.label}>
            <dt>{detail.label}</dt>
            <dd>{detail.value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
