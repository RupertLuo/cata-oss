// Boundary: card-to-conversation UI. Context is quoted material, never an agent command.
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { MessageSquare, Plus, Search, X } from "lucide-react";
import { setTransferDragPreview } from "../../platform/transfer-station-drag";
import type { ThreadResource } from "../../local-backend/contracts";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import {
  latestThreadActivityAt,
  formatThreadRelativeTime,
} from "../common/thread-relative-time";
import { useDropActiveReset } from "../common/useDropActiveReset";
import "./card-conversation.css";

import {
  CARD_CONTEXT_MIME,
  CardConversationContext as Context,
  useCardConversation,
  type CardContext,
} from "./card-conversation-context-value";

type CardConversationTelemetry = (event: {
  eventId: string;
  action: "context_submitted" | "context_submission_failed" | "context_cancelled";
  success: boolean;
  durationMs?: number;
  errorCode?: string;
}) => void;
export {
  CARD_CONTEXT_MIME,
  useCardConversation,
  type CardContext,
} from "./card-conversation-context-value";

export function CardConversationProvider({
  children,
  threads,
  disabled,
  onSend,
  onTelemetry,
}: {
  children: ReactNode;
  threads: ThreadResource[];
  disabled: boolean;
  onSend(content: CardContext, threadId: string | null): void;
  onTelemetry?: CardConversationTelemetry;
}) {
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    content: CardContext;
  } | null>(null);
  const [selection, setSelection] = useState<CardContext | null>(null);
  const [query, setQuery] = useState("");
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const origin = useRef<HTMLElement | null>(null);
  const menuPosition = useRef({ x: 0, y: 0 });
  // Only this mounted account scope can resolve the drag token. No external payload is trusted.
  const dragged = useRef<{ token: string; content: CardContext } | null>(null);
  const selectionStartedAt = useRef<number | null>(null);
  const selectionEventId = useRef<string | null>(null);
  const selectionSubmitted = useRef(false);
  const available = threads;
  const canSend = (id: string | null) =>
    !disabled && (id === null || available.some((thread) => thread.id === id));
  const restoreFocus = () => {
    requestAnimationFrame(() => {
      if (origin.current?.isConnected)
        origin.current.focus({ preventScroll: true });
    });
  };
  const send = (content: CardContext, id: string | null) => {
    setFailure("");
    if (!canSend(id)) {
      setFailure("该对话暂不可用，请重新选择。");
      onTelemetry?.({ eventId: selectionEventId.current ?? `card-conversation:${crypto.randomUUID()}`, action: "context_submission_failed", success: false, durationMs: selectionStartedAt.current === null ? undefined : Date.now() - selectionStartedAt.current, errorCode: "target_unavailable" });
      return;
    }
    try {
      onSend(content, id);
      selectionSubmitted.current = true;
      onTelemetry?.({ eventId: selectionEventId.current ?? `card-conversation:${crypto.randomUUID()}`, action: "context_submitted", success: true, durationMs: selectionStartedAt.current === null ? undefined : Date.now() - selectionStartedAt.current });
      setSelection(null);
      setNotice({
        text: `已将「${content.title}」加入${id === null ? "新对话" : "对话"}，可以继续提问`,
      });
    } catch (error) {
      onTelemetry?.({ eventId: selectionEventId.current ?? `card-conversation:${crypto.randomUUID()}`, action: "context_submission_failed", success: false, durationMs: selectionStartedAt.current === null ? undefined : Date.now() - selectionStartedAt.current, errorCode: "submission_failed" });
      setFailure(
        error instanceof Error ? error.message : "加入对话失败，请重试。",
      );
    }
  };
  const ordered = [...available].sort(
    (a, b) =>
      (latestThreadActivityAt(b) ?? 0) - (latestThreadActivityAt(a) ?? 0),
  );
  const matches = ordered.filter((thread) =>
    `${thread.name ?? ""} ${thread.preview ?? ""}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <Context.Provider
      value={{
        enabled: !disabled,
        canSend,
        send,
        openMenu: (event, content) => {
          event.preventDefault();
          event.stopPropagation();
          if (disabled) return;
          origin.current = event.currentTarget as HTMLElement;
          const rect = event.currentTarget.getBoundingClientRect();
          menuPosition.current = {
            x: "clientX" in event ? event.clientX : rect.left,
            y: "clientY" in event ? event.clientY : rect.bottom,
          };
          setFailure("");
          setNotice(null);
          setMenu({ ...menuPosition.current, content });
        },
        startDrag: (event, content) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          event.stopPropagation();
          const token = crypto.randomUUID();
          dragged.current = { token, content };
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(CARD_CONTEXT_MIME, token);
          event.dataTransfer.setData("text/plain", content.text);
          setTransferDragPreview(event.dataTransfer, {
            title: content.title,
            sourceLabel: "引用",
            variant: "capsule",
          });
        },
        endDrag: () => {
          dragged.current = null;
        },
        readDrag: (transfer) =>
          !disabled &&
          dragged.current?.token === transfer.getData(CARD_CONTEXT_MIME)
            ? dragged.current.content
            : null,
      }}
    >
      {children}
      <CatalystMenu.Root
        open={menu !== null && !disabled}
        onOpenChange={(open) => {
          if (!open) setMenu(null);
        }}
      >
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner
            side="bottom"
            align="start"
            anchor={{
              getBoundingClientRect: () =>
                DOMRect.fromRect(menuPosition.current),
            }}
          >
            <CatalystMenu.Popup
              aria-label="卡片操作"
              className="catalyst-action-menu"
            >
              <CatalystMenu.Item
                onClick={() => {
                  if (menu) {
                    setSelection(menu.content);
                    selectionStartedAt.current = Date.now();
                    selectionEventId.current = `card-conversation:${crypto.randomUUID()}`;
                    selectionSubmitted.current = false;
                    setQuery("");
                    setFailure("");
                  }
                  setMenu(null);
                }}
              >
                <MessageSquare size={15} />
                发送到对话…
              </CatalystMenu.Item>
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
      </CatalystMenu.Root>
      <CatalystDialog.Root
        open={selection !== null && !disabled}
        onOpenChange={(open) => {
          if (!open) {
            if (selection !== null && !selectionSubmitted.current) {
              onTelemetry?.({ eventId: selectionEventId.current ?? `card-conversation:${crypto.randomUUID()}`, action: "context_cancelled", success: false, durationMs: selectionStartedAt.current === null ? undefined : Date.now() - selectionStartedAt.current, errorCode: "dialog_cancelled" });
            }
            setSelection(null);
            setFailure("");
            restoreFocus();
          }
        }}
      >
        <CatalystDialog.Portal>
          <CatalystDialog.Viewport className="dialog-backdrop">
            <CatalystDialog.Popup className="card-conversation-dialog">
              <header>
                <CatalystDialog.Title>发送到对话</CatalystDialog.Title>
                <CatalystDialog.Close
                  className="home-icon-button"
                  aria-label="关闭对话选择"
                >
                  <X size={18} />
                </CatalystDialog.Close>
              </header>
              <CatalystDialog.Description>
                将卡片作为引用加入对话，继续向 Agent 提问。
              </CatalystDialog.Description>
              <p className="card-conversation-preview" title={selection?.title}>
                {selection?.title}
              </p>
              <label className="card-conversation-search">
                <Search size={16} />
                <input
                  autoFocus
                  aria-label="搜索目标对话"
                  placeholder="搜索对话"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <button
                className="card-conversation-target"
                type="button"
                onClick={() => {
                  if (selection) send(selection, null);
                }}
              >
                <Plus size={18} />
                <span>新建对话</span>
              </button>
              <p className="card-conversation-recency">最近活跃</p>
              <div className="card-conversation-list" aria-label="最近对话">
                {matches.map((thread) => {
                  const time = latestThreadActivityAt(thread);
                  return (
                    <button
                      className="card-conversation-target"
                      key={thread.id}
                      type="button"
                      onClick={() => {
                        if (selection) send(selection, thread.id);
                      }}
                    >
                      <MessageSquare size={17} />
                      <span>
                        {thread.name?.trim() || thread.preview || "新对话"}
                      </span>
                      {time !== null && (
                        <time dateTime={new Date(time).toISOString()}>
                          {formatThreadRelativeTime(time, Date.now())}
                        </time>
                      )}
                    </button>
                  );
                })}
                {!matches.length && (
                  <p className="card-conversation-empty">
                    {query.trim()
                      ? "没有找到匹配的对话"
                      : "还没有对话，可以新建一个"}
                  </p>
                )}
              </div>
              {failure && <p role="alert">{failure}</p>}
            </CatalystDialog.Popup>
          </CatalystDialog.Viewport>
        </CatalystDialog.Portal>
      </CatalystDialog.Root>
      {!selection && (notice || failure) && (
        <div
          className="card-conversation-notice"
          role={failure ? "alert" : "status"}
        >
          {failure || notice?.text}
          <button
            type="button"
            aria-label="关闭对话反馈"
            onClick={() => {
              setNotice(null);
              setFailure("");
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}
    </Context.Provider>
  );
}

export function useConversationCard() {
  const context = useCardConversation();
  return (content: () => CardContext) => ({
    draggable: Boolean(context?.enabled),
    tabIndex: context?.enabled ? 0 : undefined,
    "data-conversation-card": context?.enabled || undefined,
    onContextMenu: context?.enabled
      ? (event: MouseEvent<HTMLElement>) => context.openMenu(event, content())
      : undefined,
    onKeyDown: context?.enabled
      ? (event: KeyboardEvent<HTMLElement>) => {
          if (
            event.target !== event.currentTarget ||
            !(
              event.key === "ContextMenu" ||
              (event.shiftKey && event.key === "F10")
            )
          )
            return;
          event.preventDefault();
          context.openMenu(event, content());
        }
      : undefined,
    onDragStart: context?.enabled
      ? (event: DragEvent<HTMLElement>) => context.startDrag(event, content())
      : undefined,
    onDragEnd: context?.endDrag,
  });
}

export function useCardConversationDrop(
  threadId: string | null,
  disabled = false,
) {
  const context = useCardConversation();
  const [active, setActive] = useState(false);
  useDropActiveReset(active, setActive);
  const accepts = (event: DragEvent) =>
    !disabled &&
    context?.canSend(threadId) &&
    event.dataTransfer.types.includes(CARD_CONTEXT_MIME);
  return {
    "data-card-drop-active": active || undefined,
    onDragOver: (event: DragEvent) => {
      if (accepts(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
        setActive(true);
      }
    },
    onDragLeave: (event: DragEvent) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !event.currentTarget.contains(event.relatedTarget)
      )
        setActive(false);
    },
    onDrop: (event: DragEvent) => {
      setActive(false);
      if (!accepts(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const content = context?.readDrag(event.dataTransfer);
      if (content) context?.send(content, threadId);
    },
  };
}
