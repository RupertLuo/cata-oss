// Boundary: Workbench Renderer attachment presentation; delegates file and clipboard operations to Electron.

import { ChevronDown, ChevronUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import type { TurnAttachment } from "../../local-backend/contracts";
import {
  copyImage,
  openTurnAttachment,
  revealTurnAttachment,
} from "../../platform/turn-attachments";
import { FileTypeIcon } from "../files/FileTypeIcon";
import { AttachmentTypeIcon } from "../composer/AttachmentTypeIcon";
import { AttachmentPreviewDialog } from "./AttachmentPreviewDialog";
import { useConversationImage } from "./useConversationImage";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

const VISIBLE_LIMIT = 4;

export function UserMessageAttachments({
  attachments,
}: {
  attachments: TurnAttachment[];
}) {
  const [expanded, setExpanded] = useState(false);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const actionGeneration = useRef(0);
  const [preview, setPreview] = useState<{
    loadFullSource: () => Promise<string | null>;
    name: string;
    path: string;
    source: string;
  } | null>(null);
  const visible = expanded ? attachments : attachments.slice(0, VISIBLE_LIMIT);
  const primaryImage = visible.find((attachment) => attachment.kind === "image");
  const secondary = primaryImage
    ? visible.filter((attachment) => attachment.path !== primaryImage.path)
    : visible;
  const imageNumbers = useMemo(() => new Map(
    attachments
      .filter((attachment) => attachment.kind === "image")
      .map((attachment, index) => [attachment.path, index + 1]),
  ), [attachments]);
  const runAction = (
    action: () => Promise<unknown>,
    fallbackCode: string,
    fallbackMessage: string,
  ) => {
    const generation = ++actionGeneration.current;
    setFailure(null);
    void action().catch((error) => {
      recordFailure("conversation.attachment.action", error);
      if (actionGeneration.current !== generation) return;
      setFailure(toAppFailure(error, {
        status: null,
        code: fallbackCode,
        message: fallbackMessage,
        action: "请重试附件操作。",
        retryable: true,
        diagnostic: null,
      }));
    });
  };
  if (attachments.length === 0) return null;
  return (
    <div className="user-message-inputs">
      {attachments.length > 0 ? (
        <div className={`user-message-attachments${primaryImage ? " has-primary-image" : ""}${primaryImage && secondary.length === 0 ? " is-image-only" : ""}`}>
          {primaryImage ? (
            <AttachmentCard
              attachment={primaryImage}
              imageNumber={imageNumbers.get(primaryImage.path)}
              onPreview={(value) => setPreview({
                ...value,
                name: primaryImage.name,
                path: primaryImage.path,
              })}
              onRunAction={runAction}
            />
          ) : null}
          <div className="user-message-attachment-stack">
            {secondary.map((attachment) => (
              <AttachmentCard
                attachment={attachment}
                imageNumber={imageNumbers.get(attachment.path)}
                key={attachment.path}
                onPreview={(value) => setPreview({
                  ...value,
                  name: attachment.name,
                  path: attachment.path,
                })}
                onRunAction={runAction}
              />
            ))}
          </div>
        </div>
      ) : null}
      {failure ? <ErrorNotice compact context="附件操作失败" failure={failure} /> : null}
      {attachments.length > VISIBLE_LIMIT ? (
        <button
          className="attachment-expand-button"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? <ChevronUp aria-hidden="true" size={14} /> : <ChevronDown aria-hidden="true" size={14} />}
          {expanded ? "收起附件" : `展开其余 ${attachments.length - VISIBLE_LIMIT} 个附件`}
        </button>
      ) : null}
      {preview ? (
        <AttachmentPreviewDialog
          loadFullSource={preview.loadFullSource}
          name={preview.name}
          onClose={() => setPreview(null)}
          path={preview.path}
          source={preview.source}
        />
      ) : null}
    </div>
  );
}

function AttachmentCard({
  attachment,
  imageNumber,
  onPreview,
  onRunAction,
}: {
  attachment: TurnAttachment;
  imageNumber?: number;
  onPreview: (value: {
    loadFullSource: () => Promise<string | null>;
    source: string;
  }) => void;
  onRunAction: (
    action: () => Promise<unknown>,
    fallbackCode: string,
    fallbackMessage: string,
  ) => void;
}) {
  const directory = attachment.entryKind === "directory";
  const image = attachment.kind === "image";
  const { loadFull, thumbnail } = useConversationImage(image ? attachment.path : undefined);
  const ready = thumbnail.status === "ready" ? thumbnail.value : null;
  const action = () => {
    if (image && ready) onPreview({
      loadFullSource: async () => (await loadFull())?.previewUrl ?? null,
      source: ready.previewUrl,
    });
    else if (directory) onRunAction(
      () => revealTurnAttachment(attachment.path),
      "attachment_reveal_failed",
      "无法在资源管理器中显示该文件夹。",
    );
    else onRunAction(
      () => openTurnAttachment(attachment.path),
      "attachment_open_failed",
      "无法打开该附件。",
    );
  };
  return (
    <button
      aria-label={directory
        ? `显示文件夹 ${attachment.name}`
        : image
          ? `预览图片${imageNumber ? ` 图${imageNumber}` : ""} ${attachment.name}`
          : `打开文件 ${attachment.name}`}
      className={`user-message-attachment-card${image ? " is-image" : ""}`}
      onClick={action}
      title={attachment.path}
      type="button"
    >
      {image && ready ? (
        <img
          alt={`${attachment.name} 缩略图`}
          decoding="async"
          height={ready.height}
          loading="lazy"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onRunAction(
              () => copyImage(attachment.path),
              "attachment_copy_image_failed",
              "无法复制图片。",
            );
          }}
          src={ready.previewUrl}
          title="右键复制图片"
          width={ready.width}
        />
      ) : (
        <span className="attachment-card-icon">
          <AttachmentTypeIcon attachment={attachment} />
        </span>
      )}
      {image && imageNumber ? (
        <span aria-hidden="true" className="attachment-image-number">图{imageNumber}</span>
      ) : null}
      <span className="attachment-card-copy">
        <strong>{attachment.name}</strong>
        <small>{directory ? `${attachment.files?.length ?? 0} 个文件` : image ? "图片" : "文件"}</small>
      </span>
    </button>
  );
}
