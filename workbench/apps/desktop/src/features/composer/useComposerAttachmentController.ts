import type { AttachmentImportOptions } from "../../platform/turn-attachments";
import { CARD_CONTEXT_MIME, useCardConversation } from "../card-conversation/CardConversationContext";
// Boundary: owns Composer attachment import lifecycles and their user-facing feedback.

import {
  type ClipboardEvent,
  type DragEvent,
  type MutableRefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import type { TurnAttachment } from "../../local-backend/contracts";
import type { DraftInsert } from "../../local-backend/transfer-station";
import { recordFailure } from "../../platform/error-diagnostics";
import { transferredFiles } from "../../platform/file-transfer";
import { readProjectEntryDrag } from "../../platform/project-entry-drag";
import { readTransferStationItem } from "../../platform/transfer-station-drag";
import {
  attachmentLimitNotice,
  mergeAttachmentsWithinLimit,
} from "./composer-attachments";
import { isCollectionReference } from "../library/collection-context";
import { useLibrary } from "../library/LibraryContext";
import { mergeComposerQuotes } from "./composer-quotes";
import type {
  ConversationDraftSnapshot,
  ConversationDraftUpdater,
} from "./conversation-draft";

interface ComposerAttachmentControllerOptions {
  attachmentInputEnabled: boolean;
  attachmentsRef: MutableRefObject<TurnAttachment[]>;
  disabled: boolean;
  injectedAttachments: TurnAttachment[];
  lastDraftPublishAccepted: MutableRefObject<boolean>;
  maximumAttachmentLeaves: number;
  onDraftRecovery?: (
    update: ConversationDraftUpdater,
  ) => ConversationDraftSnapshot | undefined;
  onImportAttachments: (files: File[], source?: "drop" | "paste", options?: AttachmentImportOptions) => Promise<TurnAttachment[]>;
  onInspectAttachment: (path: string) => Promise<TurnAttachment | null>;
  onInspectAttachments: (paths: string[]) => Promise<TurnAttachment[]>;
  onPickAttachments: () => Promise<TurnAttachment[]>;
  onPickDirectories: () => Promise<TurnAttachment[]>;
  onResolveTransferStationItem?: (itemId: string) => Promise<DraftInsert>;
  onTransferStationItemResult?: (itemId: string, error: string | null) => void;
  quotesRef: MutableRefObject<string[]>;
  recoverDraft: (update: ConversationDraftUpdater) => ConversationDraftSnapshot | undefined;
  setQuotes: (update: SetStateAction<string[]>) => ConversationDraftSnapshot;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  updateAttachments: (update: (current: TurnAttachment[]) => TurnAttachment[]) => TurnAttachment[];
}

interface AttachmentOperation {
  generation: number;
  lifecycle: number;
}

export function useComposerAttachmentController({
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
}: ComposerAttachmentControllerOptions) {
  const library = useLibrary();
  const cardConversation = useCardConversation();
  const [libraryReferences, setLibraryReferences] = useState<Record<string, DraftInsert>>({});
  const inFlightLibraryIds = useRef(new Set<string>());
  const [pendingAttachmentImports, setPendingAttachmentImports] = useState(0);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [attachmentFailure, setAttachmentFailure] = useState<AppFailure | null>(null);
  const attachmentOperationGeneration = useRef(0);
  const attachmentLifecycleGeneration = useRef(0);
  const importControllers = useRef(new Set<AbortController>());
  const disposed = useRef(false);
  const cancelImports = () => {
    for (const controller of importControllers.current) controller.abort();
    importControllers.current.clear();
  };
  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
      attachmentLifecycleGeneration.current += 1;
      cancelImports();
    };
  }, []);

  const beginAttachmentOperation = () => {
    const generation = ++attachmentOperationGeneration.current;
    setAttachmentNotice(null);
    setAttachmentFailure(null);
    return { generation, lifecycle: attachmentLifecycleGeneration.current };
  };
  const attachmentOperationIsCurrent = (operation: AttachmentOperation) => (
    attachmentOperationGeneration.current === operation.generation
    && attachmentLifecycleGeneration.current === operation.lifecycle
  );
  const attachmentOperationIsLive = (operation: AttachmentOperation) => (
    attachmentLifecycleGeneration.current === operation.lifecycle
  );
  const addAttachments = (
    selected: TurnAttachment[],
    importFailureNotice: string | null,
    operation: AttachmentOperation,
  ) => {
    if (!attachmentOperationIsLive(operation)) return false;
    const ownsNotice = attachmentOperationIsCurrent(operation);
    if (ownsNotice) setAttachmentFailure(null);
    const result = mergeAttachmentsWithinLimit(
      attachmentsRef.current,
      selected,
      maximumAttachmentLeaves,
    );
    if (result.rejected) {
      if (ownsNotice) setAttachmentNotice(attachmentLimitNotice(maximumAttachmentLeaves));
      return false;
    }
    updateAttachments(() => result.attachments);
    if (!lastDraftPublishAccepted.current && onDraftRecovery) {
      recoverDraft((current) => ({
        ...current,
        attachments: mergeAttachmentsWithinLimit(
          current.attachments,
          selected,
          maximumAttachmentLeaves,
        ).attachments,
      }));
    }
    if (ownsNotice) setAttachmentNotice(importFailureNotice);
    return true;
  };
  const resetAttachmentOperations = () => {
    cancelImports();
    setPendingAttachmentImports(0);
    setAttachmentNotice(null);
    setAttachmentFailure(null);
    attachmentOperationGeneration.current += 1;
    attachmentLifecycleGeneration.current += 1;
  };
  const finishAttachmentImport = (operation: AttachmentOperation) => {
    if (attachmentOperationIsLive(operation)) setPendingAttachmentImports((count) => Math.max(0, count - 1));
  };
  const importFiles = (files: File[], source?: "drop" | "paste") => {
    if (!attachmentInputEnabled || files.length === 0 || disabled) return;
    const operation = beginAttachmentOperation();
    const controller = new AbortController();
    importControllers.current.add(controller);
    let received = false;
    let newlyAddedPaths = new Set<string>();
    const accept = (selected: TurnAttachment[]) => {
      received = true;
      if (!attachmentOperationIsLive(operation)) return false;
      const priorPaths = new Set(attachmentsRef.current.map((file) => file.path));
      const dropped = files.length - selected.length;
      const accepted = addAttachments(selected, dropped > 0
        ? `有 ${dropped} 个文件未能添加为附件（文件可能已移动或无法读取）。请确认文件可用后重试。`
        : null, operation);
      if (accepted) newlyAddedPaths = new Set(selected.filter((file) => !priorPaths.has(file.path)).map((file) => file.path));
      return accepted;
    };
    setPendingAttachmentImports((count) => count + 1);
    void Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return onImportAttachments(files, source, { signal: controller.signal, accept });
    }).then((selected) => {
      // Custom import adapters may not implement the optional draft receipt.
      if (!received) accept(selected);
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (attachmentOperationIsLive(operation) && newlyAddedPaths.size > 0) {
        updateAttachments((current) => current.filter((file) => !newlyAddedPaths.has(file.path)));
      }
      recordFailure("composer.attachment.import", error);
      if (attachmentOperationIsCurrent(operation)) setAttachmentFailure(attachmentImportFailure(
        error, "attachment_import_failed", "无法导入所选附件。",
      ));
    }).finally(() => {
      importControllers.current.delete(controller);
      finishAttachmentImport(operation);
    });
  };
  const importProjectEntries = (paths: string[]) => {
    if (!attachmentInputEnabled || paths.length === 0 || disabled) return;
    const operation = beginAttachmentOperation();
    setPendingAttachmentImports((count) => count + 1);
    void Promise.resolve().then(() => onInspectAttachments(paths)).then((selected) => {
      if (!attachmentOperationIsLive(operation)) return;
      addAttachments(selected, null, operation);
    }).catch((error) => {
      recordFailure("composer.attachment.inspect", error);
      if (attachmentOperationIsCurrent(operation)) setAttachmentFailure(attachmentImportFailure(
        error,
        "attachment_inspect_failed",
        "无法读取拖入的项目文件。",
      ));
    }).finally(() => finishAttachmentImport(operation));
  };
  const importTransferStationItem = async (itemId: string) => {
    if (!onResolveTransferStationItem || disabled || inFlightLibraryIds.current.has(itemId)) return;
    inFlightLibraryIds.current.add(itemId);
    // Publish directly so the sidebar clears the pending state in the same commit as the reference.
    library?.setPendingIds([...inFlightLibraryIds.current]);
    const operation = beginAttachmentOperation();
    try {
      const insert = isCollectionReference(itemId) && library
        ? await library.resolveCollection(itemId)
        : await onResolveTransferStationItem(itemId);
      if (!attachmentOperationIsLive(operation)) return;
      if (insert.kind === "attachment") {
        const attachment = await onInspectAttachment(insert.path);
        if (!attachmentOperationIsLive(operation)) return;
        if (!attachment) {
          const message = "无法读取这个文件，请确认文件仍然可用后重试。";
          if (attachmentOperationIsCurrent(operation)) setAttachmentNotice(message);
          onTransferStationItemResult?.(itemId, message);
          return;
        }
        if (attachmentsRef.current.some((attachment) => attachment.path === insert.path)) {
          setLibraryReferences((current) => ({ ...current, [itemId]: insert }));
          const message = "这个文件已在当前对话中。";
          if (attachmentOperationIsCurrent(operation)) setAttachmentNotice(message);
          onTransferStationItemResult?.(itemId, message);
          return;
        }
        const result = mergeAttachmentsWithinLimit(
          attachmentsRef.current,
          [attachment],
          maximumAttachmentLeaves,
        );
        if (result.rejected) {
          const message = attachmentLimitNotice(maximumAttachmentLeaves);
          if (attachmentOperationIsCurrent(operation)) setAttachmentNotice(message);
          onTransferStationItemResult?.(itemId, message);
          return;
        }
        updateAttachments(() => result.attachments);
        if (attachmentOperationIsCurrent(operation)) setAttachmentNotice(null);
      } else {
        const current = quotesRef.current;
        const next = mergeComposerQuotes(current, [insert.text]);
        if (next.length === current.length) {
          if (current.includes(insert.text.trim())) setLibraryReferences((old) => ({ ...old, [itemId]: insert }));
          const message = current.includes(insert.text.trim())
            ? "这段引用已在当前对话中。"
            : "每次最多加入 8 段引用，请先移除一段后重试。";
          if (attachmentOperationIsCurrent(operation)) setAttachmentNotice(message);
          onTransferStationItemResult?.(itemId, message);
          return;
        }
        setQuotes(next);
      }
      setLibraryReferences((current) => ({ ...current, [itemId]: insert }));
      onTransferStationItemResult?.(itemId, null);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) {
      recordFailure("composer.transfer-station.resolve", error);
      if (attachmentOperationIsCurrent(operation)) setAttachmentFailure(toAppFailure(error, {
        status: null,
        code: "transfer_station_resolve_failed",
        message: "暂时无法加入当前对话，请稍后重试。",
        action: null,
        retryable: true,
        diagnostic: null,
      }));
    } finally {
      inFlightLibraryIds.current.delete(itemId);
      // A replaced composer must not overwrite the pending state its successor publishes.
      if (!disposed.current) library?.setPendingIds([...inFlightLibraryIds.current]);
    }
  };
  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (event.dataTransfer.types?.includes(CARD_CONTEXT_MIME)) {
      event.preventDefault(); event.stopPropagation();
      if (disabled) return;
      const content = cardConversation?.readDrag(event.dataTransfer);
      if (!content) return;
      const next = mergeComposerQuotes(quotesRef.current, [content.text]);
      if (!next.includes(content.text.trim())) {
        setAttachmentNotice("每次最多加入 8 段引用，请先移除一段后重试。");
        return;
      }
      setQuotes(next);
      setAttachmentNotice(null);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    if (!attachmentInputEnabled) return;
    const files = transferredFiles(event.dataTransfer);
    if (files.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      importFiles(files);
      return;
    }
    const projectEntries = readProjectEntryDrag(event.dataTransfer);
    if (projectEntries.length > 0) {
      event.preventDefault();
      importProjectEntries(projectEntries);
      return;
    }
    const stationItem = readTransferStationItem(event.dataTransfer);
    if (!stationItem || !onResolveTransferStationItem) return;
    event.preventDefault();
    void importTransferStationItem(stationItem.itemId);
  };
  const handlePaste = (event: ClipboardEvent<HTMLFormElement>) => {
    if (!attachmentInputEnabled || disabled || event.defaultPrevented) return;
    const files = transferredFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    importFiles(files, "paste");
  };
  const pickAttachments = () => {
    const operation = beginAttachmentOperation();
    setPendingAttachmentImports((count) => count + 1);
    void Promise.resolve().then(onPickAttachments).then((selected) => (
      addAttachments(selected, null, operation)
    )).catch((error) => {
      recordFailure("composer.attachment.pick", error);
      if (attachmentOperationIsCurrent(operation)) setAttachmentFailure(attachmentImportFailure(
        error,
        "attachment_pick_failed",
        "无法选择附件。",
      ));
    }).finally(() => finishAttachmentImport(operation));
  };
  const pickDirectories = () => {
    const operation = beginAttachmentOperation();
    setPendingAttachmentImports((count) => count + 1);
    void Promise.resolve().then(onPickDirectories).then((selected) => (
      addAttachments(selected, null, operation)
    )).catch((error) => {
      recordFailure("composer.attachment.pick-directory", error);
      if (attachmentOperationIsCurrent(operation)) setAttachmentFailure(attachmentImportFailure(
        error,
        "attachment_directory_pick_failed",
        "无法选择附件文件夹。",
      ));
    }).finally(() => finishAttachmentImport(operation));
  };
  const importInjectedAttachments = () => {
    if (injectedAttachments.length === 0) return;
    const operation = beginAttachmentOperation();
    addAttachments(injectedAttachments, null, operation);
  };

  const referencePresent = (insert: DraftInsert) => insert.kind === "attachment"
    ? attachmentsRef.current.some((attachment) => attachment.path === insert.path)
    : quotesRef.current.includes(insert.text.trim());
  const libraryIds = Object.entries(libraryReferences).filter(([, insert]) => referencePresent(insert)).map(([id]) => id);
  const toggleLibraryItem = (id: string) => {
    if (disabled) return;
    const insert = libraryReferences[id];
    if (insert && referencePresent(insert)) {
      if (insert.kind === "attachment") updateAttachments((current) => current.filter((attachment) => attachment.path !== insert.path));
      else setQuotes((current) => current.filter((quote) => quote !== insert.text.trim()));
    } else void importTransferStationItem(id);
  };
  useEffect(() => {
    if (!onResolveTransferStationItem) return;
    library?.registerComposer(toggleLibraryItem);
    library?.setSelectedIds(libraryIds);
  });
  useEffect(() => () => {
    if (onResolveTransferStationItem) { library?.registerComposer(null); library?.setSelectedIds([]); library?.setPendingIds([]); }
  }, [library?.registerComposer, library?.setSelectedIds, library?.setPendingIds, onResolveTransferStationItem]);

  return {
    attachmentLabel: (attachment: TurnAttachment) => {
      const reference = Object.entries(libraryReferences).find(([, insert]) => (
        insert.kind === "attachment" && insert.path === attachment.path
      ));
      return library?.binding.state.items.find((item) => (
        item.id === reference?.[0] && item.sourceKind === "file"
      ))?.title || attachment.name;
    },
    addAttachments,
    attachmentFailure,
    attachmentNotice,
    beginAttachmentOperation,
    handleDrop,
    handlePaste,
    importInjectedAttachments,
    pendingAttachmentImports,
    pickAttachments,
    pickDirectories,
    resetAttachmentOperations,
    setAttachmentFailure,
    setAttachmentNotice,
  };
}

function attachmentImportFailure(
  error: unknown,
  code: string,
  message: string,
): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message,
    action: "请重试添加附件。",
    retryable: true,
    diagnostic: null,
  });
}
