// Boundary: Workbench Renderer image preview dialog; delegates native clipboard operations.

import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordBestEffortFailure, recordFailure } from "../../platform/error-diagnostics";
import { copyImage } from "../../platform/turn-attachments";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";

export function AttachmentPreviewDialog({
  loadFullSource,
  name,
  onClose,
  path,
  source,
}: {
  loadFullSource?: () => Promise<string | null>;
  name: string;
  onClose: () => void;
  path?: string;
  source: string;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [displayedSource, setDisplayedSource] = useState(source);
  const [copyFailure, setCopyFailure] = useState<AppFailure | null>(null);
  const copyGeneration = useRef(0);
  useEffect(() => {
    let cancelled = false;
    ++copyGeneration.current;
    setCopyFailure(null);
    setDisplayedSource(source);
    if (loadFullSource) {
      void loadFullSource().then(
        (fullSource) => {
          if (!cancelled && fullSource) setDisplayedSource(fullSource);
        },
        (error) => {
          // error-policy: best-effort full-resolution preload leaves the authorized preview available
          recordBestEffortFailure("attachment.preview.fullSource", error);
          // eslint-disable-next-line no-console
          console.warn("[attachment-preview] full source preload failed", error);
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [loadFullSource, path, source]);
  return (
    <CatalystDialog.Root
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="attachment-preview-backdrop">
          <CatalystDialog.Popup
            aria-label={`${name} 图片预览`}
            className="attachment-preview-dialog"
            initialFocus={closeRef}
          >
            <header>
              <span title={name}>{name}</span>
              <button aria-label="关闭图片预览" onClick={onClose} ref={closeRef} type="button">
                <X aria-hidden="true" size={18} />
              </button>
            </header>
            {copyFailure ? (
              <ErrorNotice compact context="复制图片失败" failure={copyFailure} />
            ) : null}
            <img
              alt={name}
              decoding="async"
              onContextMenu={(event) => {
                if (!path) return;
                event.preventDefault();
                const generation = ++copyGeneration.current;
                setCopyFailure(null);
                void copyImage(path).catch((error) => {
                  recordFailure("attachment-preview.copy-image", error);
                  if (copyGeneration.current === generation) setCopyFailure(toAppFailure(error, {
                    status: null,
                    code: "attachment_copy_image_failed",
                    message: "无法复制图片。",
                    action: "请重试复制图片。",
                    retryable: true,
                    diagnostic: null,
                  }));
                });
              }}
              src={displayedSource}
              title={path ? "右键复制图片" : undefined}
            />
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}
