// Boundary: Workbench Renderer timeline projection; never mutates authoritative Runtime history directly.

import { ArrowUp, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import type { MutableRefObject, RefObject } from "react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type {
  ArtifactResource,
  ContextUsageResource,
  ItemResource,
  PendingInteraction,
  ThreadResource,
  TurnAttachment,
} from "../../local-backend/contracts";
import { type AppFailure } from "../../local-backend/app-failure";
import { customerFacingFailure } from "../../presentation/customer-error";
import type {
  HistoryRerunStatus,
  ThreadHistoryStatus,
} from "../../state/workbench-store";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { deliverablesForTurn } from "../artifacts/artifact-model";
import { TurnArtifacts } from "../artifacts/TurnArtifacts";
import { completedTimelinePresentation } from "./completed-timeline-presentation";
import { ConversationItem } from "./ConversationItem";
import {
  buildConversationTimelineRows,
  type ConversationTimelineRow,
} from "./conversation-timeline-view-model";
import { HistoryRerunDialog } from "./HistoryRerunDialog";
import type { ImageAnnotationDraft } from "./ImageAnnotationDialog";
import { InteractionCard } from "./InteractionCard";
import { UserMessageAttachments } from "./UserMessageAttachments";
import {
  WorkProcessSection,
  computeTurnStats,
  TurnStatsLine,
} from "./activity/WorkProcess";
import { recordFailureHandler } from "../../platform/error-diagnostics";
import type { ConversationVirtualScrollController } from "./useConversationScroll";
import { useConversationTimelineVirtualizer } from "./useConversationTimelineVirtualizer";

export function ConversationTimeline({
  artifacts = [],
  contextUsage,
  interactions,
  itemLocatorRef,
  historyRerunStatus,
  historyStatus,
  onLoadOlderHistory,
  onHistoricalRerun,
  onRespond,
  onDownloadArtifact,
  onOpenFilePath,
  onAnnotateGeneratedImage,
  onEditGeneratedImage,
  onAddToConversation,
  optimisticPrompt,
  optimisticInput,
  showReasoning = true,
  surface = "side",
  thread,
  userMessagePresentation,
  virtualScrollControllerRef,
  viewportRef,
}: {
  artifacts?: ArtifactResource[];
  contextUsage?: ContextUsageResource;
  interactions: PendingInteraction[];
  itemLocatorRef?: MutableRefObject<((itemId: string) => void) | null>;
  historyRerunStatus?: HistoryRerunStatus;
  historyStatus?: ThreadHistoryStatus;
  onLoadOlderHistory?: () => Promise<void>;
  onHistoricalRerun?: (itemId: string, prompt: string) => Promise<unknown>;
  onRespond: (
    interaction: PendingInteraction,
    response: Parameters<typeof InteractionCard>[0]["onRespond"] extends (
      response: infer R,
    ) => unknown
      ? R
      : never,
  ) => Promise<void>;
  onDownloadArtifact?: (artifact: ArtifactResource) => Promise<unknown>;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  onAnnotateGeneratedImage?: (
    draft: ImageAnnotationDraft,
  ) => Promise<void> | void;
  onEditGeneratedImage?: (attachment: TurnAttachment) => Promise<void> | void;
  onAddToConversation?: (text: string) => void;
  optimisticPrompt?: string | null;
  optimisticInput?: {
    attachments: TurnAttachment[];
  } | null;
  showReasoning?: boolean;
  surface?: "main" | "side";
  thread?: ThreadResource;
  userMessagePresentation?: (text: string) => {
    quotedContext?: string;
    text: string;
  };
  virtualScrollControllerRef?: MutableRefObject<ConversationVirtualScrollController | null>;
  viewportRef?: RefObject<HTMLDivElement | null>;
}) {
  const [dialog, setDialog] = useState<{
    itemId: string;
    mode: "edit" | "rerun";
    prompt: string;
  } | null>(null);
  const [pendingItemId, setPendingItemId] = useState<string | null>(null);
  const dialogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const sourceRerunPending = Boolean(
    historyRerunStatus && !historyRerunStatus.failure,
  );
  const turns = thread?.turns ?? [];
  const [processExpansion, setProcessExpansion] = useState<{
    threadId: string | undefined;
    turnIds: Set<string>;
  }>({ threadId: undefined, turnIds: new Set() });
  const expandedTurnIds = useMemo(
    () =>
      processExpansion.threadId === thread?.id
        ? processExpansion.turnIds
        : new Set<string>(),
    [processExpansion, thread?.id],
  );
  const originalRows = useMemo(
    () => buildConversationTimelineRows(turns),
    [turns],
  );
  const presentation = useMemo(
    () => completedTimelinePresentation(originalRows, expandedTurnIds),
    [originalRows, expandedTurnIds],
  );
  const rows = surface === "main" ? presentation.rows : originalRows;
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const processNavigationRef = useRef<{
    threadId: string | undefined;
    rowKey: string;
    position: "start" | "end";
    scrolled: boolean;
  } | null>(null);
  const toggleProcess = (turnId: string) => {
    const expanded = expandedTurnIds.has(turnId);
    const rowKey = (expanded
      ? presentation.finalReplyKeys
      : presentation.firstProcessKeys).get(turnId);
    if (rowKey) {
      processNavigationRef.current = {
        threadId: thread?.id,
        rowKey,
        position: expanded ? "end" : "start",
        scrolled: false,
      };
    }
    setProcessExpansion((current) => {
      const turnIds = new Set(
        current.threadId === thread?.id ? current.turnIds : [],
      );
      if (turnIds.has(turnId)) turnIds.delete(turnId);
      else turnIds.add(turnId);
      return { threadId: thread?.id, turnIds };
    });
  };
  const hasUserInputCard = interactions.some(
    (interaction) =>
      interaction.kind === "userInput" && interaction.threadId === thread?.id,
  );
  const virtualizationEnabled = surface === "main" && Boolean(viewportRef);
  const timelineVirtualizer = useConversationTimelineVirtualizer({
    enabled: virtualizationEnabled,
    rows,
    trailingContent: hasUserInputCard,
    virtualScrollControllerRef,
    viewportRef,
  });
  const scrollToTimelineIndex = timelineVirtualizer.scrollToIndex;
  useLayoutEffect(() => {
    const navigation = processNavigationRef.current;
    if (!navigation) return;
    const index = rows.findIndex((row) => row.key === navigation.rowKey);
    if (navigation.threadId !== thread?.id || index < 0) {
      processNavigationRef.current = null;
      return;
    }
    if (virtualizationEnabled && !navigation.scrolled) {
      navigation.scrolled = true;
      scrollToTimelineIndex(index, { align: "start", behavior: "auto" });
    }
    // A distant process row may only mount on the virtualizer's next render.
    const target = Array.from(
      timelineRef.current?.querySelectorAll<HTMLButtonElement>(
        ".conversation-process-toggle",
      ) ?? [],
    ).find(
      (button) =>
        button.dataset.processRowKey === navigation.rowKey &&
        button.dataset.processPosition === navigation.position,
    );
    if (!target) return;
    if (!virtualizationEnabled) target.scrollIntoView?.({ block: "start" });
    target.focus({ preventScroll: true });
    processNavigationRef.current = null;
  });
  const rowIndexByUserItemId = useMemo(
    () =>
      new Map(
        rows.flatMap((row, index) =>
          row.kind === "user" ? [[row.item.id, index] as const] : [],
        ),
      ),
    [rows],
  );
  useEffect(() => {
    if (!itemLocatorRef) return;
    const locate = (itemId: string) => {
      const rowIndex = rowIndexByUserItemId.get(itemId);
      if (rowIndex === undefined || !virtualizationEnabled) return;
      scrollToTimelineIndex(rowIndex, { align: "center" });
      window.setTimeout(
        () => focusConversationItem(viewportRef?.current ?? null, itemId),
        0,
      );
    };
    itemLocatorRef.current = locate;
    return () => {
      if (itemLocatorRef.current === locate) itemLocatorRef.current = null;
    };
  }, [
    itemLocatorRef,
    rowIndexByUserItemId,
    scrollToTimelineIndex,
    viewportRef,
    virtualizationEnabled,
  ]);
  if (!thread && !optimisticPrompt) {
    return null;
  }
  const promptIsAuthoritative = thread?.turns.some((turn) =>
    turn.items.some(
      (item) => item.kind === "userMessage" && item.text === optimisticPrompt,
    ),
  );
  const renderConversationItem = (
    item: ItemResource,
    row: ConversationTimelineRow,
    isTurnInputMessage = false,
  ) => {
    const { imagePresentation, turn } = row;
    const canRerun = Boolean(
      onHistoricalRerun && item.kind === "userMessage" && item.text?.trim(),
    );
    const openDialog = (mode: "edit" | "rerun", trigger: HTMLButtonElement) => {
      dialogTriggerRef.current = trigger;
      setDialog({ itemId: item.id, mode, prompt: item.text ?? "" });
    };
    const userPresentation =
      item.kind === "userMessage"
        ? userMessagePresentation?.(item.text ?? "")
        : undefined;
    const displayedItem = userPresentation
      ? { ...item, text: userPresentation.text }
      : item;
    return (
      <ConversationItem
        threadId={thread?.id}
        turnState={turn.state}
        attachments={isTurnInputMessage ? turn.input?.attachments : undefined}
        generatedImages={imagePresentation.imagesByAgentItemId.get(item.id)}
        historicalActions={
          canRerun
            ? {
                disabled:
                  turn.state === "inProgress" ||
                  sourceRerunPending ||
                  pendingItemId === item.id,
                onEdit: (trigger) => openDialog("edit", trigger),
                onRerun: (trigger) => openDialog("rerun", trigger),
                pendingLabel:
                  pendingItemId === item.id
                    ? historyRerunLabel(historyRerunStatus)
                    : undefined,
              }
            : undefined
        }
        item={displayedItem}
        messageRole={
          item.kind === "agentMessage" &&
          (turn.state === "inProgress" || row.key !== presentation.finalReplyKeys.get(turn.id))
            ? "progress"
            : "reply"
        }
        key={item.id}
        onAddToConversation={onAddToConversation}
        onAnnotateGeneratedImage={onAnnotateGeneratedImage}
        onEditGeneratedImage={onEditGeneratedImage}
        onOpenFilePath={onOpenFilePath}
        quotedContext={userPresentation?.quotedContext}
        surface={surface}
      />
    );
  };
  const renderTimelineRow = (row: ConversationTimelineRow) => {
    if (row.kind === "user") {
      return (
        <Fragment key={row.key}>
          {renderConversationItem(row.item, row, row.isTurnInputMessage)}
        </Fragment>
      );
    }
    if (row.kind === "segment") {
      const finalReply =
        row.key === presentation.finalReplyKeys.get(row.turn.id);
      const processCount =
        surface === "main"
          ? presentation.processCounts.get(row.turn.id)
          : undefined;
      const processExpanded = expandedTurnIds.has(row.turn.id);
      const firstProcess =
        row.key === presentation.firstProcessKeys.get(row.turn.id);
      const processCollapsed = Boolean(processCount && !processExpanded);
      const agentNode = row.agentItem
        ? renderConversationItem(row.agentItem, row)
        : null;
      const workProcess = processCollapsed ? null : (
        <WorkProcessSection
          agentIsLatestEvent={
            Boolean(row.agentItem) && !row.hasProcessAfterAgent
          }
          completedAt={row.isLastSegment ? row.turn.completedAt : undefined}
          contextUsage={row.isLastSegment ? contextUsage : undefined}
          durationMs={row.isLastSegment ? row.turn.durationMs : undefined}
          items={row.processItems}
          onAnnotateGeneratedImage={onAnnotateGeneratedImage}
          onEditGeneratedImage={onEditGeneratedImage}
          showReasoning={showReasoning}
          startedAt={row.isLastSegment ? row.turn.startedAt : undefined}
          turnState={row.segmentTurnState}
          waitingForUserInput={
            row.isLastSegment &&
            interactions.some(
              (interaction) =>
                interaction.kind === "userInput" &&
                interaction.threadId === thread?.id &&
                interaction.turnId === row.turn.id &&
                interaction.expiresAtMs > Date.now(),
            )
          }
        />
      );
      // 已结束的段:思考/工具进程若发生在回复之前,把「已处理 Xs」折叠排到回复上方(回复在下)。
      // 运行中的段保持原序(回复在上、实况状态在下),这是刻意设计,勿动。
      const processFirst =
        row.segmentTurnState !== "inProgress" &&
        !row.hasProcessAfterAgent &&
        Boolean(row.agentItem);
      const turnStats = row.isLastSegment
        ? computeTurnStats(
            row.processItems,
            row.turn.durationMs,
            row.turn.completedAt,
            contextUsage,
          )
        : null;
      const processToggle = (position: "start" | "end") => (
        <button
          aria-expanded={processExpanded}
          className="conversation-process-toggle"
          data-process-position={position}
          data-process-row-key={row.key}
          onClick={() => toggleProcess(row.turn.id)}
          type="button"
        >
          <ChevronDown aria-hidden="true" size={14} />
          {processExpanded ? "收起执行过程" : "查看执行过程"}
          <span>{processCount}</span>
        </button>
      );
      const replyHeader = finalReply ? (
        <>
          {processCount ? processToggle("end") : null}
          {surface === "main" ? (
            <TurnArtifacts
              deliverables={deliverablesForTurn(row.turn, artifacts)}
              draggable={row.turn.state === "completed"}
              onDownload={onDownloadArtifact}
              onOpenFilePath={onOpenFilePath}
            />
          ) : null}
        </>
      ) : null;
      return (
        <Fragment key={row.key}>
          {processCount && processExpanded && firstProcess
            ? processToggle("start")
            : null}
          {processFirst ? (
            <>
              {workProcess}
              {replyHeader}
              {agentNode}
            </>
          ) : (
            <>
              {replyHeader}
              {agentNode}
              {workProcess}
            </>
          )}
          {turnStats ? <TurnStatsLine stats={turnStats} /> : null}
        </Fragment>
      );
    }
    const { errorItems, turn } = row;
    return (
      <Fragment key={row.key}>
        {/* Terminal-turn notices render only on the main chat. The side conversation panel
            surfaces its own failed/interrupted error + resend at the panel level. */}
        {surface === "main" ? (
          <>
            {errorItems.map((item) => {
              // A reconnect in flight is not a failure yet — the turn is still going and will
              // most likely recover. Rendering it in the same alarming red as a dead turn makes
              // routine network flakiness look like something broke, so it gets its own calmer
              // treatment and a status role rather than an alert.
              if (item.willRetry) {
                const recovered =
                  turn.state === "completed" &&
                  turn.items
                    .slice(turn.items.indexOf(item) + 1)
                    .some(
                      (candidate) =>
                        candidate.kind === "agentMessage" &&
                        (candidate.text?.trim() ||
                          row.imagePresentation.imagesByAgentItemId.get(
                            candidate.id,
                          )?.length),
                    );
                if (recovered) return null;
                const attempt = retryAttempt(item.errorMessage);
                return (
                  <div
                    className="turn-retry-notice"
                    key={item.id}
                    role="status"
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className="turn-retry-spinner"
                      size={14}
                    />
                    <span className="turn-retry-label">
                      正在重新连接
                      {attempt ? (
                        <span className="turn-retry-count">
                          {" "}
                          {attempt.current}/{attempt.total}
                        </span>
                      ) : null}
                    </span>
                  </div>
                );
              }
              return (
                <div className="turn-error-notice" key={item.id}>
                  <TerminalTurnErrorNotice item={item} />
                </div>
              );
            })}
            {errorItems.length === 0 &&
            turn.state === "failed" &&
            turn.errorMessage ? (
              <div className="turn-error-notice">
                <TerminalTurnErrorNotice />
              </div>
            ) : null}
            {turn.state === "interrupted" ? (
              <div className="turn-interrupted-notice" role="status">
                本轮已中断
              </div>
            ) : null}
            {turn.state === "completed" &&
            errorItems.length === 0 &&
            !turn.items.some((item) => item.kind !== "userMessage") ? (
              <div className="turn-empty-notice" role="status">
                本轮未生成回复
              </div>
            ) : null}
          </>
        ) : null}
      </Fragment>
    );
  };
  return (
    <div
      aria-busy={Boolean(optimisticPrompt)}
      ref={timelineRef}
      className={`conversation-timeline${surface === "main" ? " is-main-chat" : ""}${virtualizationEnabled ? " is-virtualized" : ""}${hasUserInputCard ? " has-user-input" : ""}`}
    >
      {surface === "main" &&
      historyStatus &&
      (historyStatus.nextCursor || historyStatus.failure) ? (
        <div className="conversation-history-loader">
          {historyStatus.failure ? (
            <ErrorNotice
              compact
              context="更早记录加载失败"
              failure={historyStatus.failure}
            />
          ) : null}
          {historyStatus.nextCursor && onLoadOlderHistory ? (
            <button
              className="conversation-history-load-button"
              disabled={historyStatus.loadingOlder}
              onClick={() => void onLoadOlderHistory()}
              type="button"
            >
              {historyStatus.loadingOlder ? (
                <LoaderCircle
                  aria-hidden="true"
                  className="conversation-history-spinner"
                  size={15}
                />
              ) : (
                <ArrowUp aria-hidden="true" size={15} />
              )}
              {historyStatus.loadingOlder
                ? "正在加载"
                : historyStatus.failure
                  ? "重试"
                  : "加载更早记录"}
            </button>
          ) : null}
        </div>
      ) : null}
      {virtualizationEnabled ? (
        <div
          className="conversation-virtual-content"
          ref={timelineVirtualizer.containerRef}
        >
          {timelineVirtualizer.virtualRows.map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (!row) return null;
            return (
              <div
                className="conversation-timeline-row is-virtual"
                data-index={virtualRow.index}
                data-row-key={row.key}
                data-turn-id={row.turn.id}
                key={virtualRow.key}
                ref={timelineVirtualizer.measureElement}
              >
                {renderTimelineRow(row)}
              </div>
            );
          })}
        </div>
      ) : (
        rows.map(renderTimelineRow)
      )}
      {optimisticPrompt && !promptIsAuthoritative ? (
        <>
          <article
            className="message message-userMessage optimistic-message"
            data-testid="optimistic-user-message"
          >
            <UserMessageAttachments
              attachments={optimisticInput?.attachments ?? []}
            />
            <div className="message-body">
              <p>{optimisticPrompt}</p>
            </div>
          </article>
          <WorkProcessSection
            items={[]}
            showReasoning={showReasoning}
            turnState="inProgress"
          />
        </>
      ) : null}
      {interactions.map((interaction) => (
        <InteractionCard
          interaction={interaction}
          key={interaction.id}
          onRespond={(response) => onRespond(interaction, response)}
        />
      ))}
      {historyRerunStatus?.failure || historyRerunStatus?.noticeFailure ? (
        <ErrorNotice
          compact
          context="历史消息重新执行失败"
          failure={
            historyRerunStatus.failure ?? historyRerunStatus.noticeFailure!
          }
        />
      ) : null}
      {dialog ? (
        <HistoryRerunDialog
          initialPrompt={dialog.prompt}
          mode={dialog.mode}
          onCancel={() => {
            setDialog(null);
            window.setTimeout(() => dialogTriggerRef.current?.focus(), 0);
          }}
          onSubmit={(prompt) => {
            const itemId = dialog.itemId;
            setDialog(null);
            setPendingItemId(itemId);
            void onHistoricalRerun?.(itemId, prompt)
              .catch(recordFailureHandler("conversation.history.rerun"))
              .finally(() => setPendingItemId(null));
          }}
        />
      ) : null}
    </div>
  );
}

function focusConversationItem(
  viewport: HTMLDivElement | null,
  itemId: string,
): void {
  const target = Array.from(
    viewport?.querySelectorAll<HTMLElement>("[data-conversation-item-id]") ??
      [],
  ).find((element) => element.dataset.conversationItemId === itemId);
  if (!target) return;
  viewport
    ?.querySelector(".is-navigation-target")
    ?.classList.remove("is-navigation-target");
  target.classList.add("is-navigation-target");
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  target.focus({ preventScroll: true });
  window.setTimeout(
    () => target.classList.remove("is-navigation-target"),
    1_600,
  );
}

/**
 * Pull the attempt counter out of a reconnect notice so the count can be styled apart from the words.
 *
 * Local Backend formats this string in exactly one shape and does not localise it — see `responses_retry.rs`
 * and `compact.rs`, both `format!("Reconnecting... {n}/{max}")`. Anything else falls back to a
 * counter-less notice rather than showing the user a raw English string.
 */
export function retryAttempt(
  message: string | undefined,
): { current: string; total: string } | null {
  const match = /^Reconnecting\.\.\.\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(
    message ?? "",
  );
  return match ? { current: match[1], total: match[2] } : null;
}

function TerminalTurnErrorNotice({ item }: { item?: ItemResource }) {
  const errorKind = item?.errorKind;
  const errorStatusCode = item?.errorStatusCode;
  const failure = useMemo(
    () => terminalTurnFailure({ errorKind, errorStatusCode }),
    [errorKind, errorStatusCode],
  );
  return <ErrorNotice compact failure={failure} />;
}

/** Classifies terminal failures without exposing upstream messages or unknown discriminants. */
function terminalTurnFailure(
  item: Pick<ItemResource, "errorKind" | "errorStatusCode">,
): AppFailure {
  const code = terminalTurnFailureCode(item);
  const status = item.errorStatusCode;
  return customerFacingFailure({
    code,
    status:
      typeof status === "number" &&
      Number.isInteger(status) &&
      status >= 100 &&
      status <= 599
        ? status
        : null,
    message: "本轮处理未完成。",
    action: "请检查模型服务后重试。",
    retryable: null,
    diagnostic: null,
  });
}

function terminalTurnFailureCode(
  item: Pick<ItemResource, "errorKind" | "errorStatusCode">,
): string {
  if (item.errorKind === "usageLimitExceeded")
    return "runtime_usage_limit_exceeded";
  if (item.errorKind === "unauthorized" || item.errorStatusCode === 401)
    return "runtime_unauthorized";
  if (item.errorStatusCode === 402) return "runtime_payment_required";
  if (item.errorStatusCode === 403) return "runtime_forbidden";
  if (item.errorStatusCode === 429) return "runtime_rate_limited";
  if (item.errorKind === "badRequest") return "runtime_bad_request";
  if (item.errorKind === "responseStreamDisconnected")
    return "runtime_stream_disconnected";
  return "turn_failed";
}

export function historyRerunLabel(
  status: HistoryRerunStatus | undefined,
): string {
  switch (status?.phase) {
    case "reading":
      return "正在读取副本历史…";
    case "resetting":
      return "正在重置副本历史…";
    case "starting":
      return "正在发送编辑后的消息…";
    case "forking":
    default:
      return "正在创建副本…";
  }
}
