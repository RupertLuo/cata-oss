// Boundary: Workbench Renderer 原生工具项展示;不解释、不合成 Runtime 工具事件。
// 从零重写(Codex 扁平行):工具调用不再是带框卡片,而是一条可展开的扁平行,
// 展开体只在需要时露出等宽输出块——无盒中盒。

import {
  ChevronDown,
  FileDiff,
  Network,
  SquareTerminal,
  Workflow,
  Wrench,
} from "lucide-react";
import { useId, useState } from "react";

import type { ItemResource } from "../../../local-backend/contracts";
import { customerFacingFailure } from "../../../presentation/customer-error";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import "./activity.css";
import { renderPptProToolResult } from "./PptProToolResult";

const TOOL_FAILURE = customerFacingFailure({
  code: "tool_execution_failed",
  status: null,
  message: "工具执行未完成。",
  action:
    "请先查看本轮后续回复；如任务仍未完成，请在对话中说明需要继续的内容。",
  retryable: null,
  diagnostic: null,
});

const STATUS_LABELS: Record<string, string> = {
  completed: "已完成",
  cancelled: "已取消",
  canceled: "已取消",
  declined: "已拒绝",
  failed: "失败",
  inProgress: "进行中",
  unknown: "状态未知",
};

function resolveStatus(item: ItemResource): string {
  return (
    item.activityStatus ??
    (item.state === "streaming" ? "inProgress" : "completed")
  );
}

/** 扁平工具行 + 展开详情(独立使用,如 ConversationItem 中的顶层工具项)。 */
export function ToolCard({ item }: { item: ItemResource }) {
  const status = resolveStatus(item);
  const statusLabel = STATUS_LABELS[status] ?? status;
  const detailId = useId();
  const [open, setOpen] = useState(false);

  return (
    <article className={`cx-tool is-${status}`} data-status={status}>
      <button
        aria-controls={detailId}
        aria-expanded={open}
        className="cx-row"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <span
          aria-hidden="true"
          className={`cx-row__icon${statusIconClass(status)}`}
        >
          {toolIcon(item.kind)}
        </span>
        <span className="cx-row__title">{toolTitle(item)}</span>
        <span className="cx-row__meta">
          <span aria-label={`状态：${statusLabel}`}>
            {status === "inProgress" ? "" : statusLabel}
          </span>
          <ChevronDown aria-hidden="true" className="cx-row__chev" size={14} />
        </span>
      </button>
      <div className={`cx-disclosure${open ? " is-open" : ""}`} id={detailId}>
        <div className="cx-disclosure__inner">
          <div className="cx-tool__body">
            <ToolDetails item={item} />
          </div>
        </div>
      </div>
    </article>
  );
}

/** 仅工具详情正文(输入/进度/输出/错误/元数据/文件变更),不含标题行。
 *  供 ToolCard 与 WorkProcess 事件行共用,避免重复。 */
export function ToolDetails({ item }: { item: ItemResource }) {
  const pptResult =
    item.toolNamespace === "cata_ppt_pro" && item.output
      ? renderPptProToolResult(item.output)
      : null;
  if (pptResult && !item.errorMessage) return pptResult;
  const metadata = (item.details ?? []).filter(
    (detail) =>
      item.kind !== "collabAgentToolCall" ||
      (detail.label !== "Model" && detail.label !== "Reasoning effort"),
  );
  const changes = item.fileChanges ?? [];
  const progress = item.progressMessages ?? [];
  const hasTechnicalMetadata =
    metadata.length > 0 ||
    changes.length > 0 ||
    item.durationMs != null ||
    (item.terminalInteractionCount ?? 0) > 0;

  return (
    <>
      {progress.length > 0 ? (
        <section aria-label="进度" className="cx-tool__section">
          <span className="cx-tool__label">进度</span>
          {progress.map((message, index) => (
            <p className="cx-note" key={`${index}-${message}`}>
              {stripTerminalControls(message)}
            </p>
          ))}
        </section>
      ) : null}
      {pptResult ??
        (item.output ? (
          <section className="cx-tool__section">
            <span className="cx-tool__label">结果</span>
            <pre className="cx-pre">{stripTerminalControls(item.output)}</pre>
          </section>
        ) : null)}
      {item.errorMessage ? (
        item.willRetry ? (
          <p className="cx-note" role="status">
            工具执行暂未完成，正在重试。
          </p>
        ) : (
          <ErrorNotice compact failure={TOOL_FAILURE} key={item.id} />
        )
      ) : null}
      <section className="cx-tool__section">
        <span className="cx-tool__label">输入</span>
        <pre className="cx-pre">
          {stripTerminalControls(inputSummary(item))}
        </pre>
      </section>
      {metadata.length > 0 ? (
        <dl className="cx-meta-grid">
          {metadata.map((detail, index) => (
            <div
              key={`${detail.label}-${index}`}
              style={{ display: "contents" }}
            >
              <dt>{stripTerminalControls(detail.label)}</dt>
              <dd>{stripTerminalControls(detail.value)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {item.durationMs != null ? (
        <p className="cx-note">{formatDuration(item.durationMs)}</p>
      ) : null}
      {(item.terminalInteractionCount ?? 0) > 0 ? (
        <p className="cx-note">{item.terminalInteractionCount} 次终端交互</p>
      ) : null}
      {changes.map((change) => (
        <section className="cx-file" key={`${change.kind}-${change.path}`}>
          <div className="cx-file__head">
            <span>{fileKindLabel(change.kind)}</span>
            <code>{stripTerminalControls(change.path)}</code>
            {change.movePath ? (
              <>
                <span>→</span>
                <code>{stripTerminalControls(change.movePath)}</code>
              </>
            ) : null}
          </div>
          {change.diff ? (
            <pre className="cx-pre">{stripTerminalControls(change.diff)}</pre>
          ) : null}
        </section>
      ))}
      {!hasTechnicalMetadata &&
      !item.output &&
      !item.errorMessage &&
      progress.length === 0 ? (
        <p className="cx-note">没有更多运行元数据</p>
      ) : null}
    </>
  );
}

function statusIconClass(status: string): string {
  if (status === "completed") return " is-ok";
  if (status === "failed") return " is-failed";
  return "";
}

function inputSummary(item: ItemResource): string {
  return item.inputSummary ?? item.command ?? "无公开输入摘要";
}

function toolTitle(item: ItemResource): string {
  switch (item.kind) {
    case "commandExecution":
      return "命令执行";
    case "fileChange":
      return "文件变更";
    case "mcpToolCall":
      return `${detail(item, "Plugin") ? "插件工具" : "MCP 工具"} · ${item.toolName ?? "未命名"}`;
    case "dynamicToolCall":
      return `动态工具 · ${qualifiedToolName(item)}`;
    case "collabAgentToolCall":
      return `协作工具 · ${item.toolName ?? "未命名"}`;
    default:
      return "工具调用";
  }
}

function qualifiedToolName(item: ItemResource): string {
  return (
    [item.toolNamespace, item.toolName].filter(Boolean).join("/") || "未命名"
  );
}

function detail(item: ItemResource, label: string): string | undefined {
  return item.details?.find((entry) => entry.label === label)?.value;
}

function toolIcon(kind: ItemResource["kind"]) {
  switch (kind) {
    case "commandExecution":
      return <SquareTerminal size={15} />;
    case "fileChange":
      return <FileDiff size={15} />;
    case "mcpToolCall":
      return <Network size={15} />;
    case "collabAgentToolCall":
      return <Workflow size={15} />;
    default:
      return <Wrench size={15} />;
  }
}

function fileKindLabel(kind: string): string {
  if (kind === "add") return "新增";
  if (kind === "delete") return "删除";
  if (kind === "update") return "修改";
  return "变更";
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `耗时 ${durationMs} 毫秒`;
  return `耗时 ${Number((durationMs / 1000).toFixed(1))} 秒`;
}

function stripTerminalControls(value: string): string {
  return value
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, "")
    .replace(/(?:\x1B\[|\u009B|\uFFFD\[)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}
