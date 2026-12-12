// Boundary: Workbench Renderer 工作过程 UI;仅呈现权威 Items,不调用 Runtime / Local Backend / 模型服务。
// 从零重写(Codex 扁平行):
//   · 纯思考段  → 折叠成一行「已处理 2m 46s ⌄」,展开是缩进的推理正文(左细线,无盒子)。
//   · 工具段    → 直接扁平展开「运行了多个命令 ⌄」+「✓ 已运行 <等宽命令>」命令行。
//   · 运行态    → 标题走光带 shimmer(琥珀外唯一动效),无彩色 spinner。

import {
  Check,
  ChevronDown,
  CircleX,
  FileText,
  Image as ImageIcon,
  Search,
  Sparkles,
  Terminal,
  Users,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ThinkingOrb } from "thinking-orbs";

import type {
  ContextUsageResource,
  ItemResource,
  TurnAttachment,
  TurnState,
} from "../../../local-backend/contracts";
import type { ImageAnnotationDraft } from "../ImageAnnotationDialog";
import { ImageGenerationItem } from "../ImageGenerationItem";
import {
  presentWorkProcess,
  type WorkProcessCategory,
  type WorkProcessEvent,
  type WorkProcessStatus,
} from "../work-process-presentation";
import { ToolDetails } from "./ToolActivity";
import "./activity.css";

type ImageHandlers = {
  onAnnotateGeneratedImage?: (draft: ImageAnnotationDraft) => Promise<void> | void;
  onEditGeneratedImage?: (attachment: TurnAttachment) => Promise<void> | void;
};

export function WorkProcessSection({
  agentIsLatestEvent = false,
  completedAt,
  contextUsage,
  durationMs,
  items,
  onAnnotateGeneratedImage,
  onEditGeneratedImage,
  responseStarted = false,
  showReasoning,
  startedAt,
  turnState,
  waitingForUserInput = false,
}: {
  agentIsLatestEvent?: boolean;
  completedAt?: number;
  contextUsage?: ContextUsageResource;
  durationMs?: number;
  items: ItemResource[];
  onAnnotateGeneratedImage?: (
    draft: ImageAnnotationDraft,
  ) => Promise<void> | void;
  onEditGeneratedImage?: (attachment: TurnAttachment) => Promise<void> | void;
  responseStarted?: boolean;
  showReasoning: boolean;
  startedAt?: number;
  turnState: TurnState;
  waitingForUserInput?: boolean;
}) {
  const regionId = useId();
  const [open, setOpen] = useState(false);
  const previousTurnState = useRef(turnState);
  const presentation = useMemo(
    () => presentWorkProcess({ items, showReasoning, turnState }),
    [items, showReasoning, turnState],
  );
  const handlers: ImageHandlers = {
    onAnnotateGeneratedImage,
    onEditGeneratedImage,
  };
  const elapsedSeconds = useElapsedSeconds(
    turnState === "inProgress" && !waitingForUserInput,
    startedAt,
  );

  useEffect(() => {
    if (
      previousTurnState.current === "inProgress" &&
      turnState !== "inProgress"
    )
      setOpen(false);
    previousTurnState.current = turnState;
  }, [turnState]);

  // ───────────────────────── 运行中 ─────────────────────────
  if (turnState === "inProgress") {
    if (
      responseStarted &&
      presentation.completedCount === 0 &&
      !waitingForUserInput
    )
      return null;
    const current = waitingForUserInput
      ? {
          label: "等待你回答",
          source: "agent" as const,
          status: "inProgress" as const,
        }
      : responseStarted
        ? undefined
        : agentIsLatestEvent
          ? {
              label: "正在输出",
              source: "agent" as const,
              status: "inProgress" as const,
            }
          : presentation.current;
    const completedCount = presentation.completedCount;
    if (!current?.label && completedCount === 0) return null;
    // 运行态一行:「✨ 正在xxx」光带 + 右侧「已完成 N 个操作 ⌄」下拉,展开看中间过程。
    return (
      <section aria-label="工作过程" className="cx-process">
        <div className="cx-row cx-row--live" role="status">
          {current?.label ? (
            <>
              {!waitingForUserInput ? (
                <ThinkingOrb
                  aria-hidden
                  size={20}
                  state={orbState(current.label)}
                  style={{ flex: "none" }}
                  theme={orbTheme()}
                />
              ) : null}
              <span
                className={`cx-row__title${waitingForUserInput ? "" : " cx-shimmer"}`}
              >
                {current.label}
              </span>
            </>
          ) : (
            <span className="cx-row__title cx-row__title--muted">处理中</span>
          )}
          {!waitingForUserInput ? (
            <time
              aria-label={`已处理 ${elapsedSeconds} 秒`}
              className="cx-row__time cx-live-time"
            >
              {formatSecondsShort(elapsedSeconds)}
            </time>
          ) : null}
          {completedCount > 0 ? (
            <button
              aria-controls={regionId}
              aria-expanded={open}
              className="cx-live-history"
              onClick={() => setOpen((value) => !value)}
              type="button"
            >
              已完成 {completedCount} 个操作
              <ChevronDown
                aria-hidden="true"
                className="cx-row__chev"
                size={13}
              />
            </button>
          ) : null}
        </div>
        {completedCount > 0 ? (
          <Disclosure id={regionId} open={open}>
            <div className="cx-events">
              {presentation.historyEvents.map((event) => (
                <EventRow
                  defaultOpen
                  event={event}
                  handlers={handlers}
                  key={event.id}
                />
              ))}
            </div>
          </Disclosure>
        ) : null}
      </section>
    );
  }

  // ───────────────────────── 已结束 ─────────────────────────
  // 折叠成「已完成 · N 个操作 · X 秒 ⌄」(与运行行「已完成 N 个操作」同词汇),展开才看细节。
  if (!presentation.expandable) return null;
  const durationCn = formatDurationCn(durationMs);
  const summary = presentation.completedSummary ?? "已处理";
  const label = durationCn ? `${summary} · ${durationCn}` : summary;
  return (
    <section aria-label="工作过程" className="cx-process">
      <button
        aria-controls={regionId}
        aria-expanded={open}
        className="cx-row cx-fold"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        {turnState === "failed" ? (
          <CircleX
            aria-hidden="true"
            className="cx-row__icon is-failed"
            size={14}
          />
        ) : null}
        <span className="cx-row__title">{label}</span>
        <ChevronDown aria-hidden="true" className="cx-row__chev" size={14} />
      </button>
      <Disclosure id={regionId} open={open}>
        <div className="cx-events">
          {presentation.events.map((event) => (
            <EventRow
              defaultOpen
              event={event}
              handlers={handlers}
              key={event.id}
            />
          ))}
        </div>
      </Disclosure>
    </section>
  );
}

// ───────────────────────── Turn 统计信息 ─────────────────────────

const TOOL_KINDS = new Set<string>([
  "commandExecution",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
]);

interface TurnStats {
  completedAtLabel?: string;
  toolCallCount: number;
  toolDurationMs: number;
  thinkingDurationMs?: number;
  totalDurationMs?: number;
  contextLabel?: string;
}

export function computeTurnStats(
  items: ItemResource[],
  durationMs: number | undefined,
  completedAt: number | undefined,
  contextUsage: ContextUsageResource | undefined,
): TurnStats | null {
  // 统计工具调用次数和工具总耗时
  let toolCallCount = 0;
  let toolDurationMs = 0;
  for (const item of items) {
    if (TOOL_KINDS.has(item.kind)) {
      toolCallCount += 1;
      if (typeof item.durationMs === "number" && Number.isFinite(item.durationMs)) {
        toolDurationMs += item.durationMs;
      }
    }
  }

  // 完结时间戳
  let completedAtLabel: string | undefined;
  if (typeof completedAt === "number" && Number.isFinite(completedAt) && completedAt > 0) {
    const ms = completedAt < 100_000_000_000 ? completedAt * 1_000 : completedAt;
    const date = new Date(ms);
    completedAtLabel = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  }

  // 耗时明细：思考时间 = 总耗时 - 工具执行时间
  const totalDurationMs =
    typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : undefined;
  let thinkingDurationMs: number | undefined;
  if (totalDurationMs !== undefined && toolDurationMs > 0) {
    thinkingDurationMs = Math.max(0, totalDurationMs - toolDurationMs);
  }

  // 上下文使用情况
  let contextLabel: string | undefined;
  if (contextUsage) {
    const active = contextUsage.activeContextTokens;
    const limit = contextUsage.fullContextWindowLimit ?? contextUsage.autoCompactScopeLimit;
    if (typeof active === "number" && active > 0) {
      contextLabel = limit
        ? `${formatTokenCount(active)}/${formatTokenCount(limit)}`
        : formatTokenCount(active);
    }
  }

  // 至少有一项有意义时才返回
  if (!completedAtLabel && toolCallCount === 0 && !contextLabel && totalDurationMs === undefined)
    return null;
  return {
    completedAtLabel,
    toolCallCount,
    toolDurationMs,
    thinkingDurationMs,
    totalDurationMs,
    contextLabel,
  };
}

export function TurnStatsLine({ stats }: { stats: TurnStats }) {
  const parts: string[] = [];

  if (stats.completedAtLabel) {
    parts.push(`完成于 ${stats.completedAtLabel}`);
  }
  if (stats.toolCallCount > 0) {
    const toolPart = `${stats.toolCallCount} 次工具调用`;
    if (stats.thinkingDurationMs != null && stats.toolDurationMs > 0) {
      const thinkCn = formatDurationCn(stats.thinkingDurationMs) ?? "0 秒";
      const toolCn = formatDurationCn(stats.toolDurationMs) ?? "0 秒";
      parts.push(`${toolPart}（思考 ${thinkCn}，执行 ${toolCn}）`);
    } else {
      parts.push(toolPart);
    }
  } else if (stats.totalDurationMs != null) {
    parts.push(`耗时 ${formatDurationCn(stats.totalDurationMs) ?? "0 秒"}`);
  }
  if (stats.contextLabel) {
    parts.push(`上下文 ${stats.contextLabel}`);
  }

  if (parts.length === 0) return null;
  return (
    <div className="cx-stats" role="note">
      {parts.join(" · ")}
    </div>
  );
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

// ───────────────────────── 事件行分派 ─────────────────────────
function EventRow({
  defaultOpen = false,
  event,
  handlers,
}: {
  defaultOpen?: boolean;
  event: WorkProcessEvent;
  handlers: ImageHandlers;
}) {
  if (event.category === "analysis") return <ThinkingRow event={event} />;
  if ((event.compactedEvents?.length ?? 0) > 0) {
    return <GroupRow defaultOpen={defaultOpen} event={event} handlers={handlers} />;
  }
  return <OperationRow event={event} handlers={handlers} />;
}

// 思考行:标题 +（展开）推理正文
function ThinkingRow({ event }: { event: WorkProcessEvent }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const lines = (event.compactedEvents?.length ?? 0) > 0
    ? event.compactedEvents!.flatMap((child) => child.summaryLines)
    : event.summaryLines;
  const streaming = event.status === "inProgress";
  const titleClass = `cx-row__title${streaming ? " cx-shimmer" : ""}`;
  const icon = <span aria-hidden="true" className="cx-row__icon"><Sparkles size={15} /></span>;

  if (lines.length === 0) {
    return (
      <article className="cx-event">
        <div className="cx-row">
          {icon}
          <span className={titleClass}>{event.title}</span>
        </div>
      </article>
    );
  }
  return (
    <article className={`cx-event${open ? " is-open" : ""}`}>
      <button
        aria-controls={id}
        aria-expanded={open}
        className="cx-row"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        {icon}
        <span className={titleClass}>{event.title}</span>
        <ChevronDown aria-hidden="true" className="cx-row__chev" size={13} />
      </button>
      <Disclosure id={id} open={open}>
        <div className="cx-event__body">
          {lines.map((line, index) => <p className="cx-reason" key={`${event.id}-${index}`}>{line}</p>)}
        </div>
      </Disclosure>
    </article>
  );
}

// 工具组行:「运行了多个命令」+ 展开出命令行
function GroupRow({
  defaultOpen,
  event,
  handlers,
}: {
  defaultOpen: boolean;
  event: WorkProcessEvent;
  handlers: ImageHandlers;
}) {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  const streaming = event.status === "inProgress";
  const children = event.compactedEvents ?? [];

  return (
    <article className={`cx-event${open ? " is-open" : ""}`}>
      <button
        aria-controls={id}
        aria-expanded={open}
        className="cx-row"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <span aria-hidden="true" className="cx-row__icon">{categoryIcon(event.category)}</span>
        <span className={`cx-row__title${streaming ? " cx-shimmer" : ""}`}>{event.title}</span>
        <ChevronDown aria-hidden="true" className="cx-row__chev" size={13} />
      </button>
      <Disclosure id={id} open={open}>
        <div className="cx-events cx-events--nested">
          {children.map((child) => <CmdLine event={child} handlers={handlers} key={child.id} />)}
        </div>
      </Disclosure>
    </article>
  );
}

// 命令行:「✓ 已运行 <等宽>」,若有工具详情可再展开
function CmdLine({ event, handlers }: { event: WorkProcessEvent; handlers: ImageHandlers }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const tool = event.technicalItems.find(isToolItem);
  const generatedImage = event.technicalItems.find((item) => item.kind === "imageGeneration");
  const expandable = Boolean(tool && hasToolDetail(tool));
  const inner = (
    <>
      <span aria-hidden="true" className="cx-cmd__icon">{statusGlyph(event.status)}</span>
      <span className="cx-cmd__tx">{event.title}</span>
    </>
  );

  return (
    <div className="cx-cmd-wrap">
      {expandable ? (
        <button aria-controls={id} aria-expanded={open} className="cx-cmd" onClick={() => setOpen((value) => !value)} type="button">
          {inner}
        </button>
      ) : (
        <div className="cx-cmd">{inner}</div>
      )}
      {expandable ? (
        <Disclosure id={id} open={open}>
          <div className="cx-event__body"><ToolDetails item={tool!} /></div>
        </Disclosure>
      ) : null}
      {generatedImage ? (
        <ImageGenerationItem
          item={generatedImage}
          onAnnotate={handlers.onAnnotateGeneratedImage}
          onEdit={handlers.onEditGeneratedImage}
        />
      ) : null}
    </div>
  );
}

// 单个工具/资料操作:扁平行 + 展开详情
function OperationRow({ event, handlers }: { event: WorkProcessEvent; handlers: ImageHandlers }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const tool = event.technicalItems.find(isToolItem);
  const generatedImage = event.technicalItems.find((item) => item.kind === "imageGeneration");
  const streaming = event.status === "inProgress";
  const failed = event.status === "failed";
  const hasSummary = event.summaryLines.length > 0;
  const hasChips = event.chips.length > 0;
  const expandable = Boolean((tool && hasToolDetail(tool)) || hasSummary || hasChips || generatedImage);

  const head = (
    <>
      <span aria-hidden="true" className={`cx-row__icon${failed ? " is-failed" : ""}`}>{categoryIcon(event.category)}</span>
      <span className={`cx-row__title${streaming ? " cx-shimmer" : ""}`}>{event.title}</span>
      <span className="cx-row__meta">
        {statusText(event.status) ? <span>{statusText(event.status)}</span> : null}
        {expandable ? <ChevronDown aria-hidden="true" className="cx-row__chev" size={13} /> : null}
      </span>
    </>
  );

  return (
    <article className={`cx-event${open ? " is-open" : ""}`}>
      {expandable ? (
        <button aria-controls={id} aria-expanded={open} className="cx-row" onClick={() => setOpen((value) => !value)} type="button">
          {head}
        </button>
      ) : (
        <div className="cx-row">{head}</div>
      )}
      {expandable ? (
        <Disclosure id={id} open={open}>
          <div className="cx-event__body">
            {event.summaryLines.map((line, index) => <p className="cx-note" key={`${event.id}-${index}`}>{line}</p>)}
            {hasChips ? (
              <div className="cx-chips">
                {event.chips.map((chip) => <span key={chip.id} title={chip.fullLabel}>{chip.label}</span>)}
              </div>
            ) : null}
            {tool ? <ToolDetails item={tool} /> : null}
            {generatedImage ? (
              <ImageGenerationItem
                item={generatedImage}
                onAnnotate={handlers.onAnnotateGeneratedImage}
                onEdit={handlers.onEditGeneratedImage}
              />
            ) : null}
          </div>
        </Disclosure>
      ) : null}
    </article>
  );
}

// ───────────────────────── 小工具 ─────────────────────────
function Disclosure({ children, id, open }: { children: ReactNode; id: string; open: boolean }) {
  // 折叠时完全不渲染内容:工具原始输出 / 推理正文属敏感信息,inert 在 jsdom 不隔离 textContent,
  // 且残留的里层按钮会污染无障碍树 —— 只在展开时挂载,靠内层 opacity/blur 做进入动效。
  return (
    <div className={`cx-disclosure${open ? " is-open" : ""}`} id={id}>
      {open ? <div className="cx-disclosure__inner">{children}</div> : null}
    </div>
  );
}

function statusGlyph(status: WorkProcessStatus): ReactNode {
  if (status === "completed") return <Check size={13} />;
  if (status === "failed" || status === "declined") return <X size={13} />;
  return null;
}

function statusText(status: WorkProcessStatus): string | null {
  if (status === "failed") return "失败";
  if (status === "cancelled") return "已取消";
  if (status === "declined") return "已拒绝";
  return null;
}

function categoryIcon(category: WorkProcessCategory): ReactNode {
  switch (category) {
    case "analysis": return <Sparkles size={15} />;
    case "research": return <Search size={15} />;
    case "files": return <FileText size={15} />;
    case "collaboration": return <Users size={15} />;
    case "media": return <ImageIcon size={15} />;
    case "operation": return <Terminal size={15} />;
    default: return <Wrench size={15} />;
  }
}

// 按当前动作文案挑一个 orb 动画:搜索类→searching,撰写类→composing,其余→working。
function orbState(label: string): "working" | "searching" | "composing" {
  if (/搜索|查找|检索|查看|资料|检查/.test(label)) return "searching";
  if (/撰写|整理|生成|输出|编写|起草|归纳/.test(label)) return "composing";
  return "working";
}

// orb 走单色墨点,主题从 app 的 data-theme 映射(catalyst=浅,catalyst-dark=深)。
function orbTheme(): "dark" | "light" {
  return typeof document !== "undefined"
    && document.documentElement.getAttribute("data-theme") === "catalyst-dark"
    ? "dark"
    : "light";
}

function isToolItem(item: ItemResource): boolean {
  return item.kind === "commandExecution"
    || item.kind === "fileChange"
    || item.kind === "mcpToolCall"
    || item.kind === "dynamicToolCall"
    || item.kind === "collabAgentToolCall";
}

function hasToolDetail(item: ItemResource): boolean {
  return Boolean(
    item.output
    || item.errorMessage
    || item.command
    || item.inputSummary
    || (item.details?.length ?? 0) > 0
    || (item.fileChanges?.length ?? 0) > 0
    || item.durationMs != null,
  );
}

// 完成态时长走中文「6 秒」/「2 分 46 秒」,与折叠标签的中文措辞一致。
function formatDurationCn(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) return undefined;
  const seconds = Math.max(0, Math.floor(durationMs / 1_000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder > 0 ? `${minutes} 分 ${remainder} 秒` : `${minutes} 分`;
}

function formatSecondsShort(seconds: number | undefined): string | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder > 0 ? `${minutes}m ${remainder}s` : `${minutes}m`;
}

// 运行态实时秒数(每秒自增),锚点用 turn 的 startedAt,缺省用挂载时刻。
function useElapsedSeconds(active: boolean, startedAt: number | undefined): number {
  const mountedAt = useRef(Date.now());
  const normalized = normalizeStartedAtMs(startedAt, Date.now());
  const anchor = normalized ?? mountedAt.current;
  const calculate = () => Math.max(0, Math.floor((Date.now() - anchor) / 1_000));
  const [elapsed, setElapsed] = useState(calculate);

  useEffect(() => {
    setElapsed(calculate());
    if (!active) return undefined;
    const timer = window.setInterval(() => setElapsed(calculate()), 1_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, anchor]);

  return elapsed;
}

function normalizeStartedAtMs(startedAt: number | undefined, now: number): number | undefined {
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return undefined;
  const timestampMs = startedAt < 100_000_000_000 ? startedAt * 1_000 : startedAt;
  return timestampMs <= now ? timestampMs : undefined;
}
