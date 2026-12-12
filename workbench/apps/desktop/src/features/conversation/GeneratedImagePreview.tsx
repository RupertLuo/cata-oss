// Boundary: Workbench Renderer generated-image presentation; delegates native file and clipboard operations.

import { FolderOpen, Maximize2, PencilLine, ScanLine } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { TurnAttachment } from "../../local-backend/contracts";
import {
  decodeStableError,
  toAppFailure,
  type AppFailure,
} from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import {
  copyImage,
  revealTurnAttachment,
} from "../../platform/turn-attachments";
import { CwSpinner } from "../../ui/components/feedback/Loading";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";
import type { GeneratedImageDescriptor } from "./generated-image-presentation";
import {
  ImageAnnotationDialog,
  type ImageAnnotationDraft,
} from "./ImageAnnotationDialog";
import { useConversationImage } from "./useConversationImage";

export function GeneratedImagePreview({
  image,
  onAnnotate,
  onEdit,
}: {
  image: GeneratedImageDescriptor;
  onAnnotate?: (draft: ImageAnnotationDraft) => Promise<void> | void;
  onEdit?: (attachment: TurnAttachment) => Promise<void> | void;
}) {
  const { loadFull, thumbnail } = useConversationImage(image.savedPath);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [annotationSource, setAnnotationSource] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editFailure, setEditFailure] = useState<AppFailure | null>(null);
  const operationGeneration = useRef(0);

  useEffect(() => {
    ++operationGeneration.current;
    setPreviewOpen(false);
    setAnnotationSource(null);
    setEditing(false);
    setEditFailure(null);
  }, [image.savedPath]);

  const beginOperation = (pending = false) => {
    const generation = ++operationGeneration.current;
    setEditing(pending);
    setEditFailure(null);
    return generation;
  };
  const operationIsCurrent = (generation: number) => (
    operationGeneration.current === generation
  );

  const ready = thumbnail.status === "ready" ? thumbnail.value : null;
  const beginEdit = async () => {
    if (!onEdit) return;
    const generation = beginOperation(true);
    try {
      const attachment = await loadFull();
      if (!attachment || attachment.kind !== "image") throw new Error("image unavailable");
      if (!operationIsCurrent(generation)) return;
      await onEdit(attachment);
    } catch (error) {
      recordFailure("generated-image.edit.prepare", error);
      if (operationIsCurrent(generation)) setEditFailure(imagePreparationFailure(error));
    } finally {
      if (operationIsCurrent(generation)) setEditing(false);
    }
  };
  const beginAnnotation = async () => {
    if (!onAnnotate) return;
    const generation = beginOperation(true);
    try {
      const attachment = await loadFull();
      if (!attachment?.previewUrl) throw new Error("image unavailable");
      if (operationIsCurrent(generation)) setAnnotationSource(attachment.previewUrl);
    } catch (error) {
      recordFailure("generated-image.annotation.prepare", error);
      if (operationIsCurrent(generation)) setEditFailure(imagePreparationFailure(error));
    } finally {
      if (operationIsCurrent(generation)) setEditing(false);
    }
  };
  const loadFullSource = useCallback(
    async () => (await loadFull())?.previewUrl ?? null,
    [loadFull],
  );
  const revealImage = async () => {
    const generation = beginOperation();
    try {
      const result = await revealTurnAttachment(ready?.path ?? "");
      if (operationIsCurrent(generation) && result.status === "failed") {
        setEditFailure(nativeImageFailure(
          result,
          "attachment_reveal_failed",
          "无法在文件夹中显示图片。",
        ));
      }
    } catch (error) {
      recordFailure("generated-image.reveal", error);
      if (operationIsCurrent(generation)) setEditFailure(imageActionFailure(
        error,
        "attachment_reveal_failed",
        "无法在文件夹中显示图片。",
      ));
    }
  };
  const copyReadyImage = async () => {
    const generation = beginOperation();
    try {
      const result = await copyImage(ready?.path ?? "");
      if (operationIsCurrent(generation) && result.status === "failed") {
        setEditFailure(nativeImageFailure(
          result,
          "attachment_copy_image_failed",
          "无法复制图片。",
        ));
      }
    } catch (error) {
      recordFailure("generated-image.copy", error);
      if (operationIsCurrent(generation)) setEditFailure(imageActionFailure(
        error,
        "attachment_copy_image_failed",
        "无法复制图片。",
      ));
    }
  };

  return (
    <>
      <span className="generated-image-preview">
        {thumbnail.status === "loading" ? (
          <span className="generated-image-loading" role="status"><CwSpinner size={14} /> 正在加载图片</span>
        ) : null}
        {thumbnail.status === "unavailable" ? (
          <span className="generated-image-unavailable">图片预览不可用</span>
        ) : null}
        {ready ? (
          <>
            <button
              aria-label="查看大图"
              className="generated-image-button"
              onClick={() => setPreviewOpen(true)}
              type="button"
            >
              <img
                alt={image.description}
                decoding="async"
                height={ready.height}
                loading="lazy"
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void copyReadyImage();
                }}
                src={ready.previewUrl}
                title="右键复制图片"
                width={ready.width}
              />
              <span aria-hidden="true" className="generated-image-zoom">
                <Maximize2 size={15} />
              </span>
            </button>
            <span className="generated-image-actions">
              <button
                onClick={() => void revealImage()}
                type="button"
              >
                <FolderOpen aria-hidden="true" size={14} />
                在文件夹中显示
              </button>
              {onEdit ? (
                <button disabled={editing} onClick={() => void beginEdit()} type="button">
                  <PencilLine aria-hidden="true" size={14} />
                  编辑这张图
                </button>
              ) : null}
              {onAnnotate ? (
                <button
                  disabled={editing}
                  onClick={() => void beginAnnotation()}
                  type="button"
                >
                  <ScanLine aria-hidden="true" size={14} />
                  标注局部编辑
                </button>
              ) : null}
            </span>
          </>
        ) : null}
      </span>
      {editFailure ? (
        <ErrorNotice compact context="图片操作失败" failure={editFailure} />
      ) : null}
      {previewOpen && ready ? (
        <AttachmentPreviewDialog
          loadFullSource={loadFullSource}
          name={ready.name}
          onClose={() => setPreviewOpen(false)}
          path={ready.path}
          source={ready.previewUrl}
        />
      ) : null}
      {annotationSource && ready && onAnnotate ? (
        <ImageAnnotationDialog
          name={ready.name}
          onApply={async (draft) => {
            await onAnnotate(draft);
            setAnnotationSource(null);
          }}
          onClose={() => setAnnotationSource(null)}
          source={annotationSource}
        />
      ) : null}
    </>
  );
}

function imagePreparationFailure(error: unknown): AppFailure {
  return toAppFailure(error, {
    status: null,
    code: "image_edit_import_failed",
    message: "无法准备图片编辑，请重试。",
    action: null,
    retryable: true,
    diagnostic: null,
  });
}

function imageActionFailure(error: unknown, code: string, message: string): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message,
    action: "请重试该操作。",
    retryable: true,
    diagnostic: null,
  });
}

function nativeImageFailure(
  result: {
    code: string;
    message?: string;
    diagnostic?: {
      source: "electron" | "native";
      rawCode?: string;
      rawMessage?: string;
      rawAction?: string;
    };
  },
  code: string,
  message: string,
): AppFailure {
  return decodeStableError({
    code: result.code || code,
    message: result.message || message,
    action: "请重试该操作。",
    retryable: true,
    diagnostic: result.diagnostic,
  });
}
