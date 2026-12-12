// Boundary: Workbench Renderer shared file action menu; maps a right-clicked artifact/file to preview,
// capability-limited desktop-host actions (open, open-with, reveal, copy) and saving to the library.
// Owns no host or library implementation.

import { useMemo } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import {
  copyArtifactContent,
  copyArtifactPath,
  openArtifactPath,
  openArtifactWith,
  revealArtifact,
} from "../../platform/artifact-open";
import { CatalystMenu } from "../../ui/components/menu/CatalystMenu";
import { LibrarySaveMenuItems } from "../library/LibraryContext";
import type { FilePreviewTarget } from "./preview-format";

export interface FileActionMenuAnchor {
  target: FilePreviewTarget;
  x: number;
  y: number;
}

export function FileActionMenu({
  anchor,
  canSaveToLibrary,
  onClose,
  onPreview,
  onActionStart,
  onFailure,
}: {
  anchor: FileActionMenuAnchor;
  /** Saving copies the file's current content, so callers disallow files that are not finished yet. */
  canSaveToLibrary: boolean;
  onClose: () => void;
  onPreview: (target: FilePreviewTarget) => void;
  onActionStart: () => number;
  onFailure: (failure: AppFailure, operation: number) => void;
}) {
  const virtualAnchor = useMemo(() => ({
    getBoundingClientRect: () => DOMRect.fromRect({
      height: 0,
      width: 0,
      x: anchor.x,
      y: anchor.y,
    }),
  }), [anchor.x, anchor.y]);

  const run = (action: () => Promise<unknown>, fallback: AppFailure) => {
    const operation = onActionStart();
    onClose();
    void (async () => action())().catch((error) => (
      onFailure(toAppFailure(error, fallback), operation)
    ));
  };

  return (
    <CatalystMenu.Root
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
    >
      <CatalystMenu.Portal>
        <CatalystMenu.Positioner
          align="start"
          anchor={virtualAnchor}
          positionMethod="fixed"
          sideOffset={0}
        >
          <CatalystMenu.Popup
            aria-label={`${anchor.target.name} 文件操作`}
            className="catalyst-action-menu"
            finalFocus={false}
          >
      <CatalystMenu.Group>
      <CatalystMenu.Item onClick={() => { onClose(); onPreview(anchor.target); }}>
        预览
      </CatalystMenu.Item>
      <CatalystMenu.Item
        onClick={() => run(() => openArtifactPath(anchor.target.path), fileActionFallback("artifact_open_failed", "无法用默认程序打开该文件。"))}
      >
        用默认程序打开
      </CatalystMenu.Item>
      <CatalystMenu.Item
        onClick={() => run(() => openArtifactWith(anchor.target.path), fileActionFallback("file_open_with_failed", "无法打开“打开方式”对话框。"))}
      >
        打开方式…
      </CatalystMenu.Item>
      </CatalystMenu.Group>
      <CatalystMenu.Group>
      <CatalystMenu.Item
        onClick={() => run(() => copyArtifactPath(anchor.target.path), fileActionFallback("file_copy_path_failed", "复制路径失败。"))}
      >
        复制路径
      </CatalystMenu.Item>
      <CatalystMenu.Item
        onClick={() => run(() => copyArtifactContent(anchor.target.path), fileActionFallback("file_copy_content_failed", "复制文件内容失败。"))}
      >
        复制文件内容
      </CatalystMenu.Item>
      </CatalystMenu.Group>
      <CatalystMenu.Group>
      <CatalystMenu.Item
        onClick={() => run(() => revealArtifact(anchor.target.path), fileActionFallback("attachment_reveal_failed", "无法在文件夹中定位该文件。"))}
      >
        在文件夹中显示
      </CatalystMenu.Item>
      </CatalystMenu.Group>
      {canSaveToLibrary ? (
        <LibrarySaveMenuItems source={{ kind: "file", absolutePath: anchor.target.path }} />
      ) : null}
          </CatalystMenu.Popup>
        </CatalystMenu.Positioner>
      </CatalystMenu.Portal>
    </CatalystMenu.Root>
  );
}

function fileActionFallback(code: string, message: string): AppFailure {
  return {
    status: null,
    code,
    message,
    action: "请检查文件是否仍然存在后重试。",
    retryable: true,
    diagnostic: null,
  };
}

export function clampMenu(
  anchor: { x: number; y: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const margin = 8;
  return {
    x: Math.min(Math.max(anchor.x, margin), Math.max(margin, viewport.width - menu.width - margin)),
    y: Math.min(Math.max(anchor.y, margin), Math.max(margin, viewport.height - menu.height - margin)),
  };
}
