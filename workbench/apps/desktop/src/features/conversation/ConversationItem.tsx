// Boundary: Workbench Renderer conversation presentation; message actions only create local drafts or command intents.

import {
  memo,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Archive,
  Check,
  Clock3,
  Copy,
  Image,
  ListChecks,
  MessageSquarePlus,
  MoreHorizontal,
  PencilLine,
  RotateCcw,
  ScanSearch,
  Search,
  Sparkles,
  Workflow,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import { markdownUrlTransform } from "../files/markdown-url";
import { EvidenceLink } from "../evidence/EvidenceLink";
import { EvidenceGroup } from "../evidence/EvidenceGroup";
import { remarkEvidenceGroups } from "../evidence/evidence-groups";
import { parseEvidenceHref } from "../evidence/evidence-reference";
import { presentEvidenceMarkdown, PENDING_EVIDENCE_HREF, UNAVAILABLE_EVIDENCE_HREF } from "../evidence/evidence-markdown";
import {
  documentRemarkPlugins,
  documentRehypePlugins,
  MarkdownTable,
} from "../common/markdown-presentation";
import remarkGfm from "remark-gfm";

import {
  localFilePathFromHref,
  localFileLinkLabel,
  remarkInlineFileReferences,
  repairLocalFileLinks,
} from "../files/file-link";

import type {
  ItemResource,
  TurnAttachment,
  TurnState,
} from "../../local-backend/contracts";
import { recordBestEffortFailureHandler } from "../../platform/error-diagnostics";
import { sameConversationItem } from "../../state/thread-reconcile";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { GeneratedImagePreview } from "./GeneratedImagePreview";
import {
  type GeneratedImageDescriptor,
  type GeneratedImageMarkdownPresentation,
  isBrowserRenderableImageSource,
  presentAgentMessage,
} from "./generated-image-presentation";
import { ToolCard } from "./activity/ToolActivity";
import { ImageGenerationItem } from "./ImageGenerationItem";
import type { ImageAnnotationDraft } from "./ImageAnnotationDialog";
import { MainChatCodeBlock, reactNodeText } from "./MainChatCodeBlock";
import { UserMessageAttachments } from "./UserMessageAttachments";

export interface HistoricalMessageActions {
  disabled?: boolean;
  onEdit: (trigger: HTMLButtonElement) => void;
  onRerun: (trigger: HTMLButtonElement) => void;
  pendingLabel?: string;
}

const EMPTY_GENERATED_IMAGES: readonly GeneratedImageDescriptor[] = [];
const DECORATIVE_HEADING_EMOJI = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

// remark-gfm autolink literals greedily extend a bare URL through trailing CJK text \u2014 a URL followed
// immediately by Chinese punctuation/characters with no space (e.g. "https://x.com\uFF09\uFF0C\u6807\u9898\u2026") gets
// swallowed whole, turning an entire sentence into one giant bogus link. When the resolved href
// carries CJK / fullwidth chars it is such a misparse, so render the text plainly instead of a link.
const CJK_POLLUTED_HREF = /[\u3000-\u303F\u3400-\u9FFF\uFF00-\uFFEF]/;

function AutolinkSafeAnchor({
  children,
  href,
  onOpenFilePath,
}: {
  children?: React.ReactNode;
  href?: string;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
}) {
  if (!href) return <>{children}</>;
  // react-markdown's urlTransform (defaultUrlTransform) may already have sanitized the CJK out of the
  // href, so checking href alone misses the misparse. Also check the VISIBLE text: a link whose text
  // starts with a URL scheme AND contains CJK is a greedy autolink literal that swallowed the sentence.
  // A normal [中文说明](url) link has descriptive text (not starting with a URL), so it stays a link.
  const text = reactNodeText(children);
  const looksLikeAutolink = /^\s*(?:https?:\/\/|www\.)/i.test(text);
  if (
    (href && CJK_POLLUTED_HREF.test(href)) ||
    (looksLikeAutolink && CJK_POLLUTED_HREF.test(text))
  ) {
    return <>{children}</>;
  }
  // The agent cites deliverables as links to absolute local paths. Those must open the preview
  // panel, not the embedded browser, so they carry data-file-path instead of data-inapp-link.
  const filePath = localFilePathFromHref(href);
  if (filePath) {
    return (
      <a
        className="message-file-link"
        data-file-path={filePath}
        title={filePath}
        href={href}
        onClick={(event) => {
          event.preventDefault();
          void onOpenFilePath?.(filePath);
        }}
      >
        {localFileLinkLabel(text, href) === text
          ? children
          : localFileLinkLabel(text, href)}
      </a>
    );
  }
  // data-inapp-link: WorkbenchShell intercepts these to open in the embedded browser
  // panel (not the system browser). Falls back to target=_blank outside the desktop shell.
  return (
    <a
      href={href}
      data-inapp-link="true"
      target="_blank"
      rel="noopener noreferrer"
    >
      {children}
    </a>
  );
}

interface PresentationalMarkdownNode {
  type: string;
  value?: string;
  children?: PresentationalMarkdownNode[];
}

const stripDecorativeHeadingEmojiPlugin = () => (unknownTree: unknown) => {
  const visit = (node: PresentationalMarkdownNode) => {
    if (node.type === "heading") {
      const textNodes: PresentationalMarkdownNode[] = [];
      const collectText = (child: PresentationalMarkdownNode) => {
        if (child.type === "text" && child.value !== undefined)
          textNodes.push(child);
        child.children?.forEach(collectText);
      };
      node.children?.forEach(collectText);
      for (const textNode of textNodes) {
        textNode.value = textNode.value
          ?.replace(DECORATIVE_HEADING_EMOJI, "")
          .replace(/[ \t]{2,}/g, " ");
      }
      if (textNodes[0]?.value)
        textNodes[0].value = textNodes[0].value.trimStart();
      const lastText = textNodes.at(-1);
      if (lastText?.value) lastText.value = lastText.value.trimEnd();
    }
    node.children?.forEach(visit);
  };

  visit(unknownTree as PresentationalMarkdownNode);
};

function ConversationItemView({
  historicalActions,
  threadId,
  turnState,
  item,
  onAnnotateGeneratedImage,
  onEditGeneratedImage,
  attachments = [],
  generatedImages = EMPTY_GENERATED_IMAGES,
  onAddToConversation,
  onOpenFilePath,
  quotedContext,
  messageRole = "reply",
  surface = "side",
}: {
  threadId?: string;
  turnState?: TurnState;
  historicalActions?: HistoricalMessageActions;
  item: ItemResource;
  onAnnotateGeneratedImage?: (
    draft: ImageAnnotationDraft,
  ) => Promise<void> | void;
  onEditGeneratedImage?: (attachment: TurnAttachment) => Promise<void> | void;
  attachments?: TurnAttachment[];
  generatedImages?: readonly GeneratedImageDescriptor[];
  onAddToConversation?: (text: string) => void;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  quotedContext?: string;
  messageRole?: "reply" | "progress";
  surface?: "main" | "side";
}) {
  const messageRef = useRef<HTMLElement>(null);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [selectedAction, setSelectedAction] =
    useState<MessageSelectionAction | null>(null);
  const [selectionCopied, setSelectionCopied] = useState(false);
  const deferredItemText = useDeferredValue(item.text ?? "");
  const renderedItemText =
    item.state === "streaming" ? deferredItemText : (item.text ?? "");
  const agentPresentation = useMemo(
    () =>
      presentAgentMessage(
        renderedItemText,
        item.kind === "agentMessage" ? generatedImages : EMPTY_GENERATED_IMAGES,
      ),
    [generatedImages, item.kind, renderedItemText],
  );
  const currentActionText = useMemo(
    () =>
      item.kind === "agentMessage"
        ? agentPresentation.visibleCopyText
        : renderedItemText,
    [agentPresentation.visibleCopyText, item.kind, renderedItemText],
  );
  useEffect(() => {
    if (!selectedAction) return;
    const closeWhenSelectionClears = () => {
      if (!selectedMessageText(messageRef.current)) {
        setSelectedAction(null);
        setSelectionCopied(false);
      }
    };
    document.addEventListener("selectionchange", closeWhenSelectionClears);
    return () =>
      document.removeEventListener("selectionchange", closeWhenSelectionClears);
  }, [selectedAction]);
  const renderMessageActions = (className: string) => (
    <div className={className}>
      <CatalystMenu.Root onOpenChange={setActionMenuOpen} open={actionMenuOpen}>
        <CatalystMenu.Trigger
          aria-label="更多消息操作"
          className="message-copy-button"
        >
          <MoreHorizontal aria-hidden="true" size={15} />
        </CatalystMenu.Trigger>
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner align="start" sideOffset={4}>
            <CatalystMenu.Popup
              aria-label="消息操作"
              className="message-action-menu"
            >
              <MessageActionItems
                messageText={currentActionText}
                onAddToConversation={onAddToConversation}
              />
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
      </CatalystMenu.Root>
      {item.kind === "userMessage" && historicalActions ? (
        <>
          <button
            aria-label="编辑并重新执行"
            className="message-copy-button"
            disabled={historicalActions.disabled}
            onClick={(event) => historicalActions.onEdit(event.currentTarget)}
            type="button"
          >
            <PencilLine aria-hidden="true" size={15} />
          </button>
          <button
            aria-label="从此处重新执行"
            className="message-copy-button"
            disabled={historicalActions.disabled}
            onClick={(event) => historicalActions.onRerun(event.currentTarget)}
            type="button"
          >
            <RotateCcw aria-hidden="true" size={15} />
          </button>
        </>
      ) : null}
    </div>
  );
  if (item.kind === "reasoning") {
    return (
      <div className="reasoning-item" role="status">
        <Sparkles aria-hidden="true" size={14} />
        <span>{item.state === "completed" ? "分析完成" : "正在分析"}</span>
      </div>
    );
  }
  if (item.kind === "userInput") {
    return (
      <section
        className="user-input-summary"
        aria-label="已提交的回答"
        data-conversation-item-id={item.id}
      >
        <p className="interaction-status">
          <Check size={15} aria-hidden="true" />
          {item.details?.length ? "回答已提交" : "未提供回答"}
        </p>
        {item.details?.length ? (
          <dl>
            {item.details.map((answer, index) => (
              <div key={index}>
                <dt>{answer.label}</dt>
                <dd>
                  {answer.value === "[provided]" ? "已提供" : answer.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </section>
    );
  }
  if (item.kind === "userMessage" || item.kind === "agentMessage") {
    return (
      <article
        className={`message message-${item.kind} message-role-${messageRole}${
          surface === "main" &&
          item.kind === "agentMessage" &&
          item.state === "streaming"
            ? " is-streaming-response"
            : ""
        }`}
        data-testid={
          surface === "main" && item.kind === "agentMessage"
            ? "main-agent-response"
            : undefined
        }
        data-conversation-item-id={
          item.kind === "userMessage" ? item.id : undefined
        }
        tabIndex={item.kind === "userMessage" ? -1 : undefined}
        ref={messageRef}
        onPointerUp={() => {
          const next = captureMessageSelection(messageRef.current);
          setSelectedAction(next);
          setSelectionCopied(false);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setActionMenuOpen(true);
        }}
      >
        {item.kind === "userMessage" ? (
          <>
            <UserMessageAttachments attachments={attachments} />
            {quotedContext ? (
              <div className="message-quoted-context">
                <span>引用</span>
                <p>{quotedContext}</p>
              </div>
            ) : null}
          </>
        ) : null}
        <div className="message-body">
          {item.kind === "agentMessage" ? (
            <AgentMessageBody
              threadId={threadId}
              onFollowup={onAddToConversation}
              ready={
                item.state === "completed" &&
                (turnState === undefined || turnState === "completed")
              }
              artifactUnavailable={
                turnState !== undefined &&
                turnState !== "inProgress" &&
                turnState !== "completed"
              }
              onAnnotate={onAnnotateGeneratedImage}
              onEdit={onEditGeneratedImage}
              onOpenFilePath={onOpenFilePath}
              presentation={agentPresentation}
              surface={surface}
              text={renderedItemText}
            />
          ) : (
            <ReactMarkdown
              components={{
                a: (props) => (
                  <AutolinkSafeAnchor
                    {...props}
                    onOpenFilePath={onOpenFilePath}
                  />
                ),
              }}
              remarkPlugins={[remarkGfm]}
            >
              {renderedItemText}
            </ReactMarkdown>
          )}
        </div>
        {surface === "main" && item.kind === "agentMessage"
          ? renderMessageActions("message-actions message-response-actions")
          : null}
        {selectedAction ? (
          <MessageSelectionToolbar
            copied={selectionCopied}
            onAddToConversation={onAddToConversation}
            onClose={() => setSelectedAction(null)}
            onCopied={() => setSelectionCopied(true)}
            selection={selectedAction}
          />
        ) : null}
        {surface === "main" && item.kind === "agentMessage"
          ? null
          : renderMessageActions("message-actions")}
        {item.kind === "userMessage" && historicalActions?.pendingLabel ? (
          <div className="history-rerun-status" role="status">
            {historicalActions.pendingLabel}
          </div>
        ) : null}
      </article>
    );
  }
  if (
    item.kind === "commandExecution" ||
    item.kind === "fileChange" ||
    item.kind === "mcpToolCall" ||
    item.kind === "dynamicToolCall" ||
    item.kind === "collabAgentToolCall"
  ) {
    return <ToolCard item={item} />;
  }
  if (item.kind === "hookPrompt") {
    return (
      <ActivityItem
        detail={item.text}
        icon={<ListChecks size={15} />}
        item={item}
        title="Hook 提示"
      />
    );
  }
  if (item.kind === "subAgentActivity") {
    return (
      <ActivityItem
        detail={item.text}
        icon={<Workflow size={15} />}
        item={item}
        title={subAgentActivityTitle(item.activityStatus)}
      />
    );
  }
  if (item.kind === "webSearch") {
    const streaming = item.state === "streaming";
    const title = searchTitle(item.webSearchAction, streaming);
    const detail = searchDetail(item);
    const url = safeWebUrl(item.webSearchUrl);
    return (
      <article
        className={`activity-item search-item${streaming ? " is-streaming" : ""}`}
      >
        <span className="activity-icon" aria-hidden="true">
          <Search size={15} />
        </span>
        <div className="activity-copy">
          <div className="activity-title">{title}</div>
          {url ? (
            <a
              className="activity-detail"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              {detail}
            </a>
          ) : (
            <div className="activity-detail">{detail}</div>
          )}
        </div>
        <span
          className="activity-state"
          aria-label={streaming ? "进行中" : "已完成"}
        />
      </article>
    );
  }
  if (item.kind === "plan") {
    return (
      <article className="plan-item">
        <header>
          <ListChecks aria-hidden="true" size={14} />
          计划
        </header>
        <div className="plan-content">
          <ReactMarkdown
            components={{
              a: (props) => (
                <AutolinkSafeAnchor
                  {...props}
                  onOpenFilePath={onOpenFilePath}
                />
              ),
            }}
            remarkPlugins={[remarkGfm]}
          >
            {renderedItemText}
          </ReactMarkdown>
        </div>
      </article>
    );
  }
  if (item.kind === "imageView") {
    return (
      <ActivityItem
        detail={item.text}
        icon={<Image size={15} />}
        item={item}
        title="查看图片"
      />
    );
  }
  if (item.kind === "sleep") {
    return (
      <ActivityItem
        detail={formatDuration(item.durationMs)}
        icon={<Clock3 size={15} />}
        item={item}
        title={item.state === "streaming" ? "正在等待" : "已完成等待"}
      />
    );
  }
  if (item.kind === "imageGeneration") {
    return (
      <ImageGenerationItem
        item={item}
        onAnnotate={onAnnotateGeneratedImage}
        onEdit={onEditGeneratedImage}
      />
    );
  }
  if (item.kind === "reviewMode") {
    return (
      <ActivityItem
        detail={item.text}
        icon={<ScanSearch size={15} />}
        item={item}
        title={
          item.activityStatus === "exited" ? "退出审查模式" : "进入审查模式"
        }
      />
    );
  }
  if (item.kind === "contextCompaction") {
    return (
      <ActivityItem
        icon={<Archive size={15} />}
        item={item}
        title="已压缩上下文"
      />
    );
  }
  return (
    <article className="tool-item unknown-item">
      <header>未识别的运行项</header>
      <code>{item.diagnosticCode ?? "unknown_item"}</code>
    </article>
  );
}

function MessageActionItems({
  messageText,
  onAddToConversation,
}: {
  messageText: string;
  onAddToConversation?: (text: string) => void;
}) {
  return (
    <CatalystMenu.Item onClick={() => onAddToConversation?.(messageText)}>
      <MessageSquarePlus aria-hidden="true" size={14} />
      添加到对话
    </CatalystMenu.Item>
  );
}

interface MessageSelectionAction {
  left: number;
  text: string;
  top: number;
}

function MessageSelectionToolbar({
  copied,
  onAddToConversation,
  onClose,
  onCopied,
  selection,
}: {
  copied: boolean;
  onAddToConversation?: (text: string) => void;
  onClose: () => void;
  onCopied: () => void;
  selection: MessageSelectionAction;
}) {
  const preserveSelection = (event: React.PointerEvent<HTMLDivElement>) =>
    event.preventDefault();
  return (
    <div
      aria-label="选中文字操作"
      className="message-selection-toolbar"
      onPointerDown={preserveSelection}
      role="toolbar"
      style={{ left: selection.left, top: selection.top }}
    >
      <button
        aria-label={copied ? "已复制" : "复制选中文字"}
        onClick={() => {
          // error-policy: best-effort selection copy failure must not close or alter the selection
          void navigator.clipboard
            .writeText(selection.text)
            .then(
              onCopied,
              recordBestEffortFailureHandler("conversation.selection.copy"),
            );
        }}
        type="button"
      >
        {copied ? (
          <Check aria-hidden="true" size={14} />
        ) : (
          <Copy aria-hidden="true" size={14} />
        )}
        {copied ? "已复制" : "复制"}
      </button>
      <button
        onClick={() => {
          onAddToConversation?.(selection.text);
          onClose();
        }}
        type="button"
      >
        <MessageSquarePlus aria-hidden="true" size={14} />
        添加到对话
      </button>
    </div>
  );
}

function captureMessageSelection(
  message: HTMLElement | null,
): MessageSelectionAction | null {
  const text = selectedMessageText(message);
  const selection = window.getSelection();
  if (!text || !message || !selection || selection.rangeCount === 0)
    return null;
  const range = selection.getRangeAt(0);
  const selectionRect =
    typeof range.getBoundingClientRect === "function"
      ? range.getBoundingClientRect()
      : message.getBoundingClientRect();
  const messageRect = message.getBoundingClientRect();
  const toolbarWidth = 280;
  return {
    text,
    left: Math.max(
      0,
      Math.min(
        selectionRect.left - messageRect.left,
        messageRect.width - toolbarWidth,
      ),
    ),
    top: Math.max(0, selectionRect.bottom - messageRect.top + 8),
  };
}

function selectedMessageText(message: HTMLElement | null): string {
  const selection = window.getSelection();
  const selected = selection?.toString().trim() ?? "";
  if (
    !selected ||
    !message ||
    !selection?.anchorNode ||
    !selection.focusNode ||
    !message.contains(selection.anchorNode) ||
    !message.contains(selection.focusNode)
  )
    return "";
  return selected;
}

function ActivityItem({
  detail,
  icon,
  item,
  title,
}: {
  detail?: string;
  icon: React.ReactNode;
  item: ItemResource;
  title: string;
}) {
  const streaming = item.state === "streaming";
  return (
    <article className={`activity-item${streaming ? " is-streaming" : ""}`}>
      <span className="activity-icon" aria-hidden="true">
        {icon}
      </span>
      <div className="activity-copy">
        <div className="activity-title">{title}</div>
        {detail ? <div className="activity-detail">{detail}</div> : null}
      </div>
      <span
        className="activity-state"
        aria-label={streaming ? "进行中" : "已完成"}
      />
    </article>
  );
}

function formatDuration(durationMs: number | undefined): string | undefined {
  if (durationMs == null) return undefined;
  if (durationMs < 1000) return `${durationMs} 毫秒`;
  return `${Number((durationMs / 1000).toFixed(1))} 秒`;
}

interface AgentMessageBodyProps {
  onFollowup?: (text: string) => void;
  threadId?: string;
  ready: boolean;
  artifactUnavailable: boolean;
  onAnnotate?: (draft: ImageAnnotationDraft) => Promise<void> | void;
  onEdit?: (attachment: TurnAttachment) => Promise<void> | void;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  presentation: GeneratedImageMarkdownPresentation;
  surface: "main" | "side";
  text: string;
}

const AgentMessageBody = memo(function AgentMessageBody({
  onFollowup,
  threadId,
  ready,
  artifactUnavailable,
  onAnnotate,
  onEdit,
  onOpenFilePath,
  presentation,
  surface,
  text,
}: AgentMessageBodyProps) {
  const markdown = (
    <ReactMarkdown
      components={{
        div: ({ node, children, ...props }) => {
          const grouped = node?.properties["data-evidence-group"];
          return typeof grouped === "string" && threadId ? (
            <EvidenceGroup
              key={`${threadId}:${ready}:${grouped}`}
              references={JSON.parse(grouped)}
              threadId={threadId}
              ready={ready}
              unavailable={artifactUnavailable}
              onOpenFilePath={onOpenFilePath}
            />
          ) : (
            <div {...props}>{children}</div>
          );
        },
        ...(surface === "main"
          ? {
              blockquote: ({ children }) =>
                reactNodeText(children).length > 320 ? (
                  <details className="main-chat-disclosure">
                    <summary>查看详情</summary>
                    <blockquote className="main-chat-note">
                      {children}
                    </blockquote>
                  </details>
                ) : (
                  <blockquote className="main-chat-note">{children}</blockquote>
                ),
            }
          : {}),
        pre: ({ children }) => (
          <MainChatCodeBlock
            plainCode={surface === "side"}
            threadId={threadId}
            ready={ready}
            artifactUnavailable={artifactUnavailable}
            onFollowup={onFollowup}
            onOpenFilePath={onOpenFilePath}
          >
            {children}
          </MainChatCodeBlock>
        ),
        a: (props) => {
          if (props.href === UNAVAILABLE_EVIDENCE_HREF || props.href === PENDING_EVIDENCE_HREF) {
            const pending = props.href === PENDING_EVIDENCE_HREF;
            return <span className="evidence-link-unavailable" title={pending ? "正在整理来源引用" : "引用格式有误，暂时无法定位原文"}>
              {props.children}<small>{pending ? "引用整理中" : "来源暂不可用"}</small>
            </span>;
          }
          const evidence = parseEvidenceHref(props.href);
          return evidence && props.href ? (
            <EvidenceLink
              evidence={evidence}
              href={props.href}
              threadId={threadId}
              ready={ready}
              unavailable={artifactUnavailable}
              onOpenFilePath={onOpenFilePath}
            >
              {props.children}
            </EvidenceLink>
          ) : (
            <AutolinkSafeAnchor {...props} onOpenFilePath={onOpenFilePath} />
          );
        },
        img: ({ alt, src }) => {
          const generated = src
            ? presentation.imageByToken.get(src)
            : undefined;
          if (generated) {
            return (
              <GeneratedImagePreview
                image={generated}
                onAnnotate={onAnnotate}
                onEdit={onEdit}
              />
            );
          }
          return isBrowserRenderableImageSource(src) ? (
            <img alt={alt ?? ""} decoding="async" loading="lazy" src={src} />
          ) : (
            <span className="markdown-image-unavailable">
              {alt || "图片不可用"}
            </span>
          );
        },
        table: MarkdownTable,
      }}
      remarkPlugins={[
        ...documentRemarkPlugins,
        remarkInlineFileReferences,
        stripDecorativeHeadingEmojiPlugin,
        presentation.remarkPlugin,
        ...(threadId ? [remarkEvidenceGroups] : []),
      ]}
      rehypePlugins={documentRehypePlugins}
      urlTransform={(url, _key, node) => {
        if (node.tagName === "a" && (url === UNAVAILABLE_EVIDENCE_HREF || url === PENDING_EVIDENCE_HREF)) return url;
        if (node.tagName === "a" && parseEvidenceHref(url)) return url;
        if (node.tagName === "img" && isBrowserRenderableImageSource(url))
          return url;
        return markdownUrlTransform(url);
      }}
    >
      {/* Repair spaced local destinations before parsing; see repairLocalFileLinks. Without this a
          macOS deliverable under "Application Support" renders as literal text, not a link. */}
      {repairLocalFileLinks(presentEvidenceMarkdown(text, !ready && !artifactUnavailable))}
    </ReactMarkdown>
  );
  return surface === "main" ? (
    <div className="main-chat-rich-text">{markdown}</div>
  ) : (
    markdown
  );
});

function searchTitle(
  action: ItemResource["webSearchAction"],
  streaming: boolean,
): string {
  if (action === "openPage") return streaming ? "正在打开网页" : "已打开网页";
  if (action === "findInPage")
    return streaming ? "正在页内查找" : "已完成页内查找";
  return streaming ? "正在搜索网页" : "已搜索网页";
}

function searchDetail(item: ItemResource): string {
  if (item.webSearchAction === "findInPage" && item.webSearchPattern) {
    return item.webSearchPattern;
  }
  if (item.webSearchAction === "openPage" && item.webSearchUrl) {
    return item.webSearchUrl;
  }
  if ((item.webSearchQueries?.length ?? 0) > 0) {
    return item.webSearchQueries!.join(" · ");
  }
  return item.text || "网页搜索";
}

function safeWebUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

function subAgentActivityTitle(status: string | undefined): string {
  if (status === "started") return "子代理已启动";
  if (status === "interrupted") return "子代理已中断";
  return "子代理交互";
}

export const ConversationItem = memo(
  ConversationItemView,
  (previous, next) =>
    previous.threadId === next.threadId &&
    previous.turnState === next.turnState &&
    previous.historicalActions === next.historicalActions &&
    previous.attachments === next.attachments &&
    sameGeneratedImages(previous.generatedImages, next.generatedImages) &&
    previous.onAnnotateGeneratedImage === next.onAnnotateGeneratedImage &&
    previous.onEditGeneratedImage === next.onEditGeneratedImage &&
    previous.onAddToConversation === next.onAddToConversation &&
    previous.onOpenFilePath === next.onOpenFilePath &&
    previous.quotedContext === next.quotedContext &&
    previous.messageRole === next.messageRole &&
    previous.surface === next.surface &&
    sameConversationItem(previous.item, next.item),
);

export function sameGeneratedImages(
  left: readonly GeneratedImageDescriptor[] | undefined,
  right: readonly GeneratedImageDescriptor[] | undefined,
): boolean {
  const leftImages = left ?? EMPTY_GENERATED_IMAGES;
  const rightImages = right ?? EMPTY_GENERATED_IMAGES;
  return (
    leftImages.length === rightImages.length &&
    leftImages.every((image, index) => {
      const other = rightImages[index];
      return (
        image.id === other?.id &&
        image.description === other.description &&
        image.savedPath === other.savedPath
      );
    })
  );
}

export { sameConversationItem };
