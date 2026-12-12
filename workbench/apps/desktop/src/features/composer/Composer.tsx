import { DeliveryTemplatePicker } from "../delivery-templates/DeliveryTemplatePicker";
import { CARD_CONTEXT_MIME } from "../card-conversation/CardConversationContext";
// Boundary: Workbench Renderer composer; owns draft UI state and delegates all execution to Workbench Local Backend.

import {
  ArrowUp,
  Check,
  File,
  FolderClosed,
  Hand,
  Plus,
  Quote,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import {
  memo,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import type {
  PermissionMode,
  SkillReference,
} from "../../local-backend/contracts";
import {
  importTurnAttachments,
  pickTurnAttachmentDirectories,
  pickTurnAttachments,
} from "../../platform/turn-attachment-picker";
import { hasFileTransfer } from "../../platform/file-transfer";
import {
  inspectTurnAttachment,
  inspectTurnAttachments,
} from "../../platform/turn-attachments";
import { PROJECT_ENTRY_DRAG_TYPE } from "../../platform/project-entry-drag";
import { TRANSFER_STATION_ITEM_MIME } from "../../platform/transfer-station-drag";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { PlacementPicker } from "../workspace/PlacementPicker";
import { AttachmentTypeIcon } from "./AttachmentTypeIcon";
import {
  copyAttachment,
  mergeAttachmentsWithinLimit,
  middleTruncateName,
  serializeTurnAttachment,
} from "./composer-attachments";
export {
  attachmentLeafCount,
  middleTruncateName,
} from "./composer-attachments";
import {
  COMPOSER_INPUT_HEIGHT_STEP,
  DEFAULT_COMPOSER_INPUT_HEIGHT,
  MIN_COMPOSER_INPUT_HEIGHT,
  clearStoredComposerInputHeight,
  composerInputHeightLimit,
  readStoredComposerInputHeight,
  storeComposerInputHeight,
} from "./composer-input-height";
import {
  composePromptWithQuotes,
  mergeComposerQuotes,
} from "./composer-quotes";
import type { ConversationDraftUpdater } from "./conversation-draft";
import type { ComposerProps } from "./composer-types";
export type { ComposerDraftInjection, ComposerProps } from "./composer-types";
import { ModelReasoningControls } from "./ModelReasoningControls";
import { defaultReasoningEffortForModel } from "../model-selection/product-models";
import { PermissionModeDialog } from "./PermissionModeDialog";
import { SkillPicker } from "./SkillPicker";
import { useDropActiveReset } from "../common/useDropActiveReset";
import { useComposerAttachmentController } from "./useComposerAttachmentController";
import { useComposerDraftController } from "./useComposerDraftController";
import { useSkillPrewarm } from "./useSkillPrewarm";

type ComposerMenu = "add" | "permission" | "skill";

function ComposerView({
  attachmentInputEnabled = true,
  capabilities,
  controlsLocked = false,
  disabled,
  submitDisabled = false,
  fixedSkillLabel,
  focusRevision,
  injectedAttachments = [],
  injectedDraft = null,
  inputLabel = "发送消息",
  initialDraft,
  initialReasoningEffort,
  initialPrompt = "",
  initialSkills = [],
  initialPermissionMode = "ask",
  onPermissionModeChange,
  leadingControl = null,
  deliveryTemplates,
  lockedSkillIds = [],
  maximumAttachmentLeaves = 32,
  onPlacementChange = () => undefined,
  onCreateProject,
  onModelChange = () => undefined,
  onOpenProject,
  onOpenProviderSettings = () => undefined,
  onInspectAttachment = inspectTurnAttachment,
  onInspectAttachments = inspectTurnAttachments,
  onInterrupt = () => undefined,
  onImportAttachments = importTurnAttachments,
  onPickAttachments = pickTurnAttachments,
  onPickDirectories = pickTurnAttachmentDirectories,
  onPrewarm,
  onDraftChange = () => undefined,
  onDraftRecovery,
  onPromptChange = () => undefined,
  onReasoningEffortChange,
  onResolveTransferStationItem,
  onTransferStationItemResult,
  onSend,
  placementFailure = null,
  placementValue = { type: "temporary" },
  projects = [],
  models = [],
  selectedModelId = null,
  showAddButton = true,
  showContext = true,
  showModel = true,
  showPermissionMode = true,
  showPlacement = true,
  showReasoning = true,
  showSkillReadyStatus = true,
  showSkillPicker = true,
  tasksByProject = {},
  running = false,
}: ComposerProps) {
  const selectedModel =
    models.find((model) => model.modelId === selectedModelId) ?? null;
  const {
    attachmentsRef,
    changeReasoningEffort,
    draft,
    draftRef,
    lastDraftPublishAccepted,
    quotesRef,
    recoverDraft,
    setPrompt,
    setQuotes,
    setReasoningEffort,
    setSkills,
    updateAttachments,
    updateDraft,
  } = useComposerDraftController({
    initialDraft,
    initialPrompt,
    initialReasoningEffort,
    initialSkills,
    onDraftChange,
    onDraftRecovery,
    onPromptChange,
    onReasoningEffortChange,
    selectedModel,
  });
  const { attachments, prompt, quotes, reasoningEffort, skills } = draft;
  const [activeMenu, setActiveMenu] = useState<ComposerMenu | null>(null);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    visiblePermissionMode(initialPermissionMode),
  );
  const [fullAccessConfirmationOpen, setFullAccessConfirmationOpen] =
    useState(false);
  const [busy, setBusy] = useState(false);
  const { prewarm, prewarmSkills } = useSkillPrewarm(onPrewarm);
  const locked = useRef(false);
  const [dropActive, setDropActive] = useState(false);
  useDropActiveReset(dropActive, setDropActive);
  const composerRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [inputHeight, setInputHeight] = useState<number | null>(
    readStoredComposerInputHeight,
  );
  const resizeCleanup = useRef<(() => void) | null>(null);
  const injectedDraftRevision = useRef<number | null>(null);
  const lastComposerResetToken = useRef<string | null>(null);
  const initialSkillKey = initialSkills
    .map((skill) => `${skill.id}@${skill.version}`)
    .join("|");
  const composerResetToken = `${focusRevision}:${initialSkillKey}`;
  const {
    addAttachments,
    attachmentFailure,
    attachmentNotice,
    beginAttachmentOperation,
    attachmentLabel,
    handleDrop,
    handlePaste,
    importInjectedAttachments,
    pendingAttachmentImports,
    pickAttachments,
    pickDirectories,
    resetAttachmentOperations,
    setAttachmentNotice,
  } = useComposerAttachmentController({
    attachmentInputEnabled,
    attachmentsRef,
    disabled,
    injectedAttachments,
    lastDraftPublishAccepted,
    maximumAttachmentLeaves,
    onDraftRecovery,
    onImportAttachments,
    onInspectAttachment,
    onInspectAttachments,
    onPickAttachments,
    onPickDirectories,
    onResolveTransferStationItem,
    onTransferStationItemResult,
    quotesRef,
    recoverDraft,
    setQuotes,
    textareaRef,
    updateAttachments,
  });
  useEffect(() => {
    textareaRef.current?.focus();
    const firstRun = lastComposerResetToken.current === null;
    const resetRequested =
      !firstRun && lastComposerResetToken.current !== composerResetToken;
    lastComposerResetToken.current = composerResetToken;
    const resetSkills = resetRequested
      ? copySkills(initialSkills)
      : copySkills(draftRef.current.skills);
    if (firstRun && initialDraft === undefined) {
      setReasoningEffort(
        initialReasoningEffort ?? defaultReasoningEffortForModel(selectedModel),
      );
    } else if (resetRequested) {
      updateDraft((current) => ({
        ...current,
        attachments: [],
        quotes: [],
        reasoningEffort:
          initialReasoningEffort ??
          defaultReasoningEffortForModel(selectedModel),
        skills: resetSkills,
      }));
      resetAttachmentOperations();
      setActiveMenu(null);
    }
    prewarmSkills(resetSkills);
  }, [composerResetToken]);
  useEffect(() => {
    importInjectedAttachments();
  }, [injectedAttachments]);
  useEffect(() => {
    if (
      !injectedDraft ||
      injectedDraftRevision.current === injectedDraft.revision
    )
      return;
    injectedDraftRevision.current = injectedDraft.revision;
    if (injectedDraft.prompt !== undefined) setPrompt(injectedDraft.prompt);
    const attachmentGeneration = beginAttachmentOperation();
    addAttachments(injectedDraft.attachments, null, attachmentGeneration);
    if (injectedDraft.quotes) {
      setQuotes((current) =>
        mergeComposerQuotes(current, injectedDraft.quotes ?? []),
      );
    }
    if (injectedDraft.skills) {
      const nextSkills = copySkills(injectedDraft.skills);
      setSkills(nextSkills);
      prewarmSkills(nextSkills);
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [injectedDraft]);
  useEffect(() => () => resizeCleanup.current?.(), []);
  useEffect(() => {
    setPermissionMode(visiblePermissionMode(initialPermissionMode));
    setActiveMenu(null);
    setFullAccessConfirmationOpen(false);
  }, [initialPermissionMode]);
  const lockedInitialSkills = () => {
    const lockedIds = new Set(lockedSkillIds);
    return copySkills(initialSkills.filter((skill) => lockedIds.has(skill.id)));
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const submittedPrompt = prompt.trim();
    const value = composePromptWithQuotes(
      prompt.trim() ||
        (attachments.length || quotes.length ? "查看这些资料" : ""),
      quotes,
    );
    if (
      !value ||
      disabled ||
      submitDisabled ||
      locked.current ||
      pendingAttachmentImports > 0
    )
      return;
    locked.current = true;
    const submittedDraftAttachments = attachments.map(copyAttachment);
    const submittedQuotes = [...quotes];
    const submittedSkills = copySkills(skills);
    const submittedAttachments = submittedDraftAttachments.map(
      serializeTurnAttachment,
    );
    setBusy(true);
    setPrompt("");
    updateAttachments(() => []);
    resetAttachmentOperations();
    setQuotes([]);
    // A manually selected Skill applies to this submission only; locked Skills stay.
    const remainingSkills = lockedInitialSkills();
    setSkills(remainingSkills);
    if (remainingSkills.length !== skills.length) prewarmSkills(remainingSkills);
    try {
      await onSend(
        value,
        skills,
        submittedAttachments,
        reasoningEffort,
        permissionMode,
      );
    } catch {
      // The command controller exposes a stable error state and retains the
      // request ID for retry. Do not overwrite a new draft typed meanwhile.
      const restoreSubmittedDraft: ConversationDraftUpdater = (current) => ({
        ...current,
        attachments: mergeAttachmentsWithinLimit(
          submittedDraftAttachments,
          current.attachments,
          maximumAttachmentLeaves,
        ).attachments,
        prompt: current.prompt || submittedPrompt,
        quotes: mergeComposerQuotes(submittedQuotes, current.quotes),
        skills: [
          ...submittedSkills,
          ...current.skills.filter(
            (skill) =>
              !submittedSkills.some((submitted) => submitted.id === skill.id),
          ),
        ],
      });
      const restored = onDraftRecovery
        ? recoverDraft(restoreSubmittedDraft)
        : updateDraft(restoreSubmittedDraft);
      if (restored) prewarmSkills(restored.skills);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing
    )
      return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };
  // The drag writes the custom property straight to the DOM so moving the
  // pointer never re-renders the composer; React owns the value again once the
  // drag ends and the preference is stored.
  const applyInputHeight = (height: number) => {
    composerRef.current?.style.setProperty(
      "--composer-input-min",
      `${height}px`,
    );
  };
  // Without a stored preference the surface stylesheets own the resting height,
  // so a drag starts from what the input currently measures rather than from
  // this module's default.
  const currentInputHeight = () =>
    inputHeight ??
    textareaRef.current?.offsetHeight ??
    DEFAULT_COMPOSER_INPUT_HEIGHT;
  const startInputResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    resizeCleanup.current?.();
    const limit = composerInputHeightLimit(window.innerHeight);
    const startY = event.clientY;
    const startHeight = currentInputHeight() || DEFAULT_COMPOSER_INPUT_HEIGHT;
    let pendingHeight: number | null = null;

    const move = (moveEvent: PointerEvent) => {
      pendingHeight = Math.min(
        limit,
        Math.max(
          MIN_COMPOSER_INPUT_HEIGHT,
          startHeight + startY - moveEvent.clientY,
        ),
      );
      applyInputHeight(pendingHeight);
    };
    const stopListening = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
    // A cancelled pointer must release the move listener too, or the input
    // would keep following the bare cursor with no button held down.
    const finish = () => {
      stopListening();
      resizeCleanup.current = null;
      // A click that never moved is not a height choice.
      if (pendingHeight === null) return;
      setInputHeight(storeComposerInputHeight(pendingHeight));
    };
    resizeCleanup.current = stopListening;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  };
  const nudgeInputHeight = (event: KeyboardEvent<HTMLDivElement>) => {
    const limit = composerInputHeightLimit(window.innerHeight);
    const current = currentInputHeight() || DEFAULT_COMPOSER_INPUT_HEIGHT;
    const requested =
      event.key === "ArrowUp"
        ? current + COMPOSER_INPUT_HEIGHT_STEP
        : event.key === "ArrowDown"
          ? current - COMPOSER_INPUT_HEIGHT_STEP
          : event.key === "Home"
            ? MIN_COMPOSER_INPUT_HEIGHT
            : event.key === "End"
              ? limit
              : null;
    if (requested === null) return;
    event.preventDefault();
    setInputHeight(storeComposerInputHeight(Math.min(limit, requested)));
  };
  // Dropping the preference hands the resting height back to whichever surface
  // stylesheet owns it, which is not always this module's default.
  const resetInputHeight = () => {
    clearStoredComposerInputHeight();
    composerRef.current?.style.removeProperty("--composer-input-min");
    setInputHeight(null);
  };
  const selectSkills = (next: SkillReference[]) => {
    const lockedIds = new Set(lockedSkillIds);
    const merged = [
      ...lockedInitialSkills(),
      ...next.filter((skill) => !lockedIds.has(skill.id)),
    ];
    setSkills(merged);
    prewarmSkills(merged);
  };
  const selectPermissionMode = (mode: "ask" | "fullAccess") => {
    setActiveMenu(null);
    if (mode === permissionMode) return;
    if (mode === "fullAccess") {
      setFullAccessConfirmationOpen(true);
      return;
    }
    setPermissionMode("ask");
    onPermissionModeChange?.({ mode: "ask" });
  };
  const confirmFullAccess = () => {
    setFullAccessConfirmationOpen(false);
    setPermissionMode("fullAccess");
    onPermissionModeChange?.({
      mode: "fullAccess",
      dangerousAccessConfirmed: true,
    });
  };
  return (
    <div className="composer-stack">
      <form
        className={`composer${dropActive ? " is-drop-active" : ""}`}
        onDragOver={(event) => {
          if (
            !disabled &&
            (event.dataTransfer.types.includes(CARD_CONTEXT_MIME) ||
              (attachmentInputEnabled &&
                (hasFileTransfer(event.dataTransfer) ||
                  event.dataTransfer.types.includes(PROJECT_ENTRY_DRAG_TYPE) ||
                  event.dataTransfer.types.includes(
                    TRANSFER_STATION_ITEM_MIME,
                  ))))
          ) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setDropActive(true);
          }
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setDropActive(false);
        }}
        onDrop={(event) => {
          setDropActive(false);
          handleDrop(event);
        }}
        onPaste={handlePaste}
        onSubmit={submit}
        ref={composerRef}
        style={
          inputHeight === null
            ? undefined
            : ({ "--composer-input-min": `${inputHeight}px` } as CSSProperties)
        }
      >
        {disabled ? null : (
          <div
            aria-label="调整输入框高度"
            aria-orientation="horizontal"
            aria-valuemax={composerInputHeightLimit(window.innerHeight)}
            aria-valuemin={MIN_COMPOSER_INPUT_HEIGHT}
            aria-valuenow={inputHeight ?? DEFAULT_COMPOSER_INPUT_HEIGHT}
            className="composer-input-resize-handle"
            onDoubleClick={resetInputHeight}
            onKeyDown={nudgeInputHeight}
            onPointerDown={startInputResize}
            role="separator"
            tabIndex={0}
          />
        )}
        <div className="composer-input-scroll">
          {quotes.length ? (
            <div aria-label="已引用内容" className="composer-quote-list">
              {quotes.map((quote) => (
                <blockquote className="composer-quote-card" key={quote}>
                  <Quote aria-hidden="true" size={14} />
                  <span>{quote}</span>
                  <button
                    aria-label="移除引用"
                    onClick={() =>
                      setQuotes((current) =>
                        current.filter((item) => item !== quote),
                      )
                    }
                    type="button"
                  >
                    <X aria-hidden="true" size={13} />
                  </button>
                </blockquote>
              ))}
            </div>
          ) : null}
          {attachments.length ? (
            <div aria-label="已选上下文" className="composer-context-chips">
              {attachments.map((attachment) => (
                <span
                  aria-label={
                    attachment.draftRole === "imageEditTarget"
                      ? `正在编辑这张图：${attachment.name}`
                      : undefined
                  }
                  className={`composer-context-chip${
                    attachment.draftRole === "imageEditTarget"
                      ? " is-image-edit-target"
                      : ""
                  }`}
                  key={attachment.path}
                >
                  {attachment.kind === "image" && attachment.previewUrl ? (
                    <img
                      alt={`${attachment.name} 缩略图`}
                      className="composer-context-thumbnail"
                      src={attachment.previewUrl}
                    />
                  ) : (
                    <AttachmentTypeIcon attachment={attachment} />
                  )}
                  <span title={attachmentLabel(attachment)}>
                    {attachment.draftRole === "imageEditTarget"
                      ? "正在编辑这张图"
                      : middleTruncateName(
                          attachmentLabel(attachment),
                          attachment.entryKind === "directory"
                            ? "directory"
                            : "file",
                        )}
                  </span>
                  <button
                    aria-label={`移除 ${attachmentLabel(attachment)}`}
                    onClick={() =>
                      updateAttachments((current) =>
                        current.filter((item) => item.path !== attachment.path),
                      )
                    }
                    type="button"
                  >
                    <X aria-hidden="true" size={12} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}
          {pendingAttachmentImports > 0 ? (
            <div className="composer-attachment-notice" role="status">
              正在添加文件，请稍候…
            </div>
          ) : null}
          {attachmentNotice ? (
            <div className="composer-attachment-notice" role="status">
              <span>{attachmentNotice}</span>
              <button
                aria-label="关闭提示"
                className="composer-attachment-notice-dismiss"
                onClick={() => setAttachmentNotice(null)}
                type="button"
              >
                <X aria-hidden="true" size={12} />
              </button>
            </div>
          ) : null}
          {attachmentFailure ? (
            <ErrorNotice
              compact
              context="添加到对话失败"
              failure={attachmentFailure}
            />
          ) : null}
          <textarea
            aria-label={inputLabel}
            disabled={disabled}
            onChange={(event) => setPrompt(event.currentTarget.value)}
            onKeyDown={handleKeyDown}
            placeholder={running ? "要求后续变更" : "描述你想完成的任务"}
            ref={textareaRef}
            rows={1}
            value={prompt}
          />
        </div>
        <div className="composer-toolbar">
          {leadingControl}
          {deliveryTemplates ? (
            <DeliveryTemplatePicker
              catalog={deliveryTemplates}
              pickFiles={onPickAttachments}
              disabled={disabled || busy || running || !attachmentInputEnabled}
              onSelect={(choice) => {
                const selected = choice.attachment ? [choice.attachment] : [];
                const merged = mergeAttachmentsWithinLimit(
                  attachmentsRef.current,
                  selected,
                  maximumAttachmentLeaves,
                );
                if (merged.rejected)
                  throw new Error(
                    "附件数量已达上限，请移除部分附件后再选择模板。",
                  );
                const apply = (current: typeof draft) => ({
                  ...current,
                  attachments: mergeAttachmentsWithinLimit(
                    current.attachments,
                    selected,
                    maximumAttachmentLeaves,
                  ).attachments,
                  quotes: [
                    ...current.quotes.filter(
                      (quote) => !quote.startsWith("交付模板："),
                    ),
                    choice.instruction,
                  ],
                });
                updateDraft(apply);
                if (!lastDraftPublishAccepted.current) recoverDraft(apply);
              }}
            />
          ) : null}
          {showAddButton ? (
            <ComposerAddControl
              disabled={disabled || !attachmentInputEnabled}
              onPickAttachments={() => {
                setActiveMenu(null);
                pickAttachments();
              }}
              onPickDirectories={() => {
                setActiveMenu(null);
                pickDirectories();
              }}
              onOpenChange={(open) => setActiveMenu(open ? "add" : null)}
              open={activeMenu === "add"}
            />
          ) : null}
          {showPermissionMode ? (
            <span className="permission-picker">
              <CatalystMenu.Root
                onOpenChange={(open) =>
                  setActiveMenu(open ? "permission" : null)
                }
                open={activeMenu === "permission"}
              >
                <CatalystMenu.Trigger
                  aria-label={permissionModeLabel(permissionMode)}
                  className="approval-chip composer-control-pill"
                  disabled={disabled}
                  title={`当前权限模式：${permissionModeLabel(permissionMode)}`}
                >
                  <ShieldCheck aria-hidden="true" size={15} />
                  <span className="composer-control-label">
                    {permissionModeLabel(permissionMode)}
                  </span>
                </CatalystMenu.Trigger>
                <CatalystMenu.Portal>
                  <CatalystMenu.Positioner
                    align="start"
                    side="top"
                    sideOffset={8}
                  >
                    <CatalystMenu.Popup
                      aria-label="权限模式"
                      className="permission-menu"
                    >
                      <CatalystMenu.RadioGroup
                        onValueChange={(mode: PermissionMode) => {
                          selectPermissionMode(
                            mode === "fullAccess" ? mode : "ask",
                          );
                        }}
                        value={permissionMode}
                      >
                        {permissionModeOptions.map((option) => {
                          const Icon = option.icon;
                          const selected = option.id === permissionMode;
                          return (
                            <CatalystMenu.RadioItem
                              closeOnClick
                              key={option.id}
                              value={option.id}
                            >
                              <Icon aria-hidden="true" size={19} />
                              <span>
                                <strong>{option.label}</strong>
                                <small>{option.description}</small>
                              </span>
                              {selected ? (
                                <Check aria-hidden="true" size={18} />
                              ) : null}
                            </CatalystMenu.RadioItem>
                          );
                        })}
                      </CatalystMenu.RadioGroup>
                    </CatalystMenu.Popup>
                  </CatalystMenu.Positioner>
                </CatalystMenu.Portal>
              </CatalystMenu.Root>
            </span>
          ) : null}
          {showSkillPicker ? (
            <SkillPicker
              capabilities={capabilities}
              disabled={controlsLocked}
              lockedSkillIds={lockedSkillIds}
              onChange={selectSkills}
              onOpenChange={(open) => setActiveMenu(open ? "skill" : null)}
              open={activeMenu === "skill"}
              selected={skills}
            />
          ) : fixedSkillLabel ? (
            <span
              aria-label={`固定技能：${fixedSkillLabel}`}
              className="composer-control-pill fixed-skill-pill"
            >
              <Sparkles aria-hidden="true" size={15} />
              <span>{fixedSkillLabel}</span>
            </span>
          ) : null}
          {typeof prewarm === "object" ? (
            <ErrorNotice compact context="技能准备失败" failure={prewarm} />
          ) : prewarm !== "idle" &&
            (prewarm !== "ready" || showSkillReadyStatus) ? (
            <span
              className="skill-prewarm-status"
              data-status={prewarm}
              role="status"
            >
              {prewarm === "preparing"
                ? "正在准备 Skill…"
                : prewarm === "ready"
                  ? "Skill 已就绪"
                  : "技能暂不可用"}
            </span>
          ) : null}
          <span className="composer-spacer" />
          <ModelReasoningControls
            disabled={controlsLocked}
            modelId={selectedModelId}
            models={models}
            onModelChange={onModelChange}
            onOpenProviderSettings={onOpenProviderSettings}
            onReasoningEffortChange={changeReasoningEffort}
            preserveInitialReasoningEffort={
              initialDraft !== undefined || initialReasoningEffort !== undefined
            }
            reasoningEffort={reasoningEffort}
            showModel={showModel}
            showReasoning={showReasoning}
          />
          {running ? (
            <>
              <button
                aria-label={busy ? "正在处理上一条消息" : "排队发送"}
                className="send-button is-follow-up"
                disabled={
                  disabled ||
                  submitDisabled ||
                  busy ||
                  pendingAttachmentImports > 0 ||
                  !prompt.trim()
                }
                title="排队发送"
                type="submit"
              >
                <ArrowUp aria-hidden="true" size={19} />
              </button>
              <button
                aria-label="停止生成"
                className="send-button is-stop"
                onClick={onInterrupt}
                title="停止生成"
                type="button"
              >
                <Square aria-hidden="true" fill="currentColor" size={13} />
              </button>
            </>
          ) : (
            <button
              aria-label={busy ? "正在处理上一条消息" : "发送"}
              className="send-button"
              disabled={
                disabled ||
                submitDisabled ||
                pendingAttachmentImports > 0 ||
                busy ||
                (!prompt.trim() &&
                  quotes.length === 0 &&
                  attachments.length === 0)
              }
              type="submit"
            >
              <ArrowUp aria-hidden="true" size={19} />
            </button>
          )}
        </div>
        {showContext && showPlacement ? (
          <div className="composer-context" aria-label="运行上下文">
            <PlacementPicker
              failure={placementFailure}
              onChange={onPlacementChange}
              onCreateProject={onCreateProject}
              onOpenProject={onOpenProject}
              projects={projects}
              tasksByProject={tasksByProject}
              value={placementValue}
            />
          </div>
        ) : null}
      </form>
      {fullAccessConfirmationOpen ? (
        <PermissionModeDialog
          onCancel={() => setFullAccessConfirmationOpen(false)}
          onConfirm={confirmFullAccess}
        />
      ) : null}
    </div>
  );
}

function ComposerAddControl({
  disabled,
  onPickAttachments,
  onPickDirectories,
  onOpenChange,
  open,
}: {
  disabled: boolean;
  onPickAttachments(): void;
  onPickDirectories(): void;
  onOpenChange(open: boolean): void;
  open: boolean;
}) {
  return (
    <span className="composer-add-wrap">
      <CatalystMenu.Root onOpenChange={onOpenChange} open={open}>
        <CatalystMenu.Trigger
          aria-label="添加内容"
          className="composer-control-pill is-icon"
          disabled={disabled}
        >
          <Plus aria-hidden="true" size={18} />
        </CatalystMenu.Trigger>
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner align="start" side="top" sideOffset={4}>
            <CatalystMenu.Popup
              aria-label="添加内容"
              className="composer-add-menu"
            >
              <CatalystMenu.Item onClick={onPickAttachments}>
                <File aria-hidden="true" size={15} /> 添加文件
              </CatalystMenu.Item>
              <CatalystMenu.Item onClick={onPickDirectories}>
                <FolderClosed aria-hidden="true" size={15} /> 添加文件夹
              </CatalystMenu.Item>
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
      </CatalystMenu.Root>
    </span>
  );
}

function copySkills(skills: SkillReference[]): SkillReference[] {
  return skills.map((skill) => ({ ...skill }));
}

const permissionModeOptions = [
  {
    id: "ask",
    label: "默认权限",
    description: "工作区内正常执行，仅在高风险操作时确认",
    icon: Hand,
  },
  {
    id: "fullAccess",
    label: "完全访问权限",
    description: "关闭文件、网络、命令和外部程序的逐步确认",
    icon: ShieldAlert,
  },
] as const satisfies ReadonlyArray<{
  id: PermissionMode;
  label: string;
  description: string;
  icon: typeof ShieldCheck;
}>;

function permissionModeLabel(mode: PermissionMode): string {
  return (
    permissionModeOptions.find((option) => option.id === mode)?.label ??
    "默认权限"
  );
}

function visiblePermissionMode(mode: PermissionMode): PermissionMode {
  return mode === "fullAccess" ? mode : "ask";
}

export const Composer = memo(ComposerView);
