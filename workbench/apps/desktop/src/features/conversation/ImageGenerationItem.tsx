// Boundary: Workbench Renderer image-generation status and preview; never invokes Runtime, Local Backend, or model services.

import { Sparkles } from "lucide-react";

import type { ItemResource, TurnAttachment } from "../../local-backend/contracts";
import { GeneratedImagePreview } from "./GeneratedImagePreview";
import type { ImageAnnotationDraft } from "./ImageAnnotationDialog";

export function ImageGenerationItem({
  announceStatus = true,
  item,
  onAnnotate,
  onEdit,
}: {
  announceStatus?: boolean;
  item: ItemResource;
  onAnnotate?: (draft: ImageAnnotationDraft) => Promise<void> | void;
  onEdit?: (attachment: TurnAttachment) => Promise<void> | void;
}) {
  if (item.state === "streaming") {
    return (
      <div
        aria-live={announceStatus ? "polite" : undefined}
        className="image-generation-status-card"
        role={announceStatus ? "status" : undefined}
      >
        <span aria-hidden="true" className="image-generation-icon">
          <Sparkles size={16} />
        </span>
        <span className="image-generation-status-copy">
          <strong>正在生成图片</strong>
          <small>正在绘制，请稍候</small>
        </span>
        <span aria-hidden="true" className="image-generation-dots">
          <i />
          <i />
          <i />
        </span>
      </div>
    );
  }

  return (
    <GeneratedImagePreview
      image={{
        id: item.id,
        description: item.text?.trim() || "生成的图片",
        savedPath: item.savedPath,
      }}
      onAnnotate={onAnnotate}
      onEdit={onEdit}
    />
  );
}
