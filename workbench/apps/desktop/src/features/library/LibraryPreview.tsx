import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";
import type {
  DraftInsert,
  TransferStationItem,
} from "../../local-backend/transfer-station";
import { DockedSidePanel } from "../../ui/patterns/docked-panel/DockedPanel";
import {
  readPreference,
  storePreference,
  sourceLabels,
} from "./library-presentation";

export function LibraryPreview({
  preview,
  renderFilePreview,
  onClose,
  compact,
}: {
  preview: { item: TransferStationItem; insert: DraftInsert };
  renderFilePreview(path: string, title: string): ReactNode;
  onClose(): void;
  compact: boolean;
}) {
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [onClose]);
  return (
    <>
      <button
        aria-label="关闭资料预览背景"
        className="library-preview-backdrop"
        onClick={onClose}
      />
      <DockedSidePanel
        className={`library-preview${compact ? " is-conversation" : ""}`}
        aria-label="资料预览"
        open
        defaultWidth={
          Number(readPreference("catalyst:library-preview-width", "460")) || 460
        }
        minWidth={320}
        maxWidth={700}
        onWidthChange={(width) =>
          storePreference("catalyst:library-preview-width", String(width))
        }
      >
        <header>
          <strong>{preview.item.title}</strong>
          <button aria-label="关闭资料预览" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        {preview.insert.kind === "attachment" ? (
          renderFilePreview(preview.insert.path, preview.item.title)
        ) : (
          <article>
            <p className="library-preview-source">
              {sourceLabels[preview.item.sourceKind]}
            </p>
            <h2>{preview.insert.title}</h2>
            <p>{preview.insert.text}</p>
          </article>
        )}
      </DockedSidePanel>
    </>
  );
}
