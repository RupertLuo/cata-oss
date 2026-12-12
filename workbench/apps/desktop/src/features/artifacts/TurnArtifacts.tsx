// Boundary: Renderer deliverable list. Live preview and captured downloads keep their existing owners.
import { ChevronDown, Download, PackageOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ArtifactResource } from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { writeTransferSource } from "../../platform/transfer-station-drag";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { FileTypeIcon } from "../files/FileTypeIcon";
import { FileActionMenu } from "../preview/FileActionMenu";
import type { Deliverable } from "./artifact-model";
import "./TurnArtifacts.css";

export function TurnArtifacts({
  deliverables,
  draggable,
  onDownload,
  onOpenFilePath,
}: {
  deliverables: Deliverable[];
  draggable: boolean;
  onDownload?: (artifact: ArtifactResource) => Promise<unknown>;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
}) {
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState<{
    deliverable: Deliverable;
    x: number;
    y: number;
  } | null>(null);
  const [fileActionFailure, setFileActionFailure] = useState<AppFailure | null>(
    null,
  );
  const fileActionGeneration = useRef(0);
  const deliverableContextKey = deliverables
    .map((deliverable) => `${deliverable.key}:${deliverable.path}`)
    .join("|");
  useEffect(() => {
    fileActionGeneration.current += 1;
    setFileActionFailure(null);
    setExpanded(false);
    setMenu(null);
  }, [deliverableContextKey]);
  const runDownload = (artifact: ArtifactResource) => {
    if (!onDownload) return;
    const operation = ++fileActionGeneration.current;
    setFileActionFailure(null);
    void onDownload(artifact).catch((error) => {
      recordFailure("conversation.artifact.download", error);
      if (fileActionGeneration.current !== operation) return;
      setFileActionFailure(
        toAppFailure(error, {
          status: null,
          code: "artifact_save_failed",
          message: "下载文件失败。",
          action: "请选择可写入的位置后重试。",
          retryable: true,
          diagnostic: null,
        }),
      );
    });
  };
  // Always the live file at the linked path, exactly like clicking the link in the message above.
  const open = (deliverable: Deliverable) =>
    void onOpenFilePath?.(deliverable.path);
  if (deliverables.length === 0) return null;
  return (
    <section
      aria-label={`交付文件 ${deliverables.length} 个`}
      className="turn-artifacts"
    >
      <header>
        <PackageOpen aria-hidden="true" size={15} />
        <strong>交付文件</strong>
        <span className="turn-artifact-count">{deliverables.length}</span>
      </header>
      {fileActionFailure ? (
        <ErrorNotice
          compact
          context="文件操作失败"
          failure={fileActionFailure}
        />
      ) : null}
      <ul className="turn-artifact-list">
        {(expanded ? deliverables : deliverables.slice(0, 3)).map(
          (deliverable) => (
            <li
              className="turn-artifact-row"
              draggable={
                draggable &&
                deliverable.artifact?.completionStatus !== "incomplete"
              }
              key={deliverable.key}
              onDragStart={(event) =>
                writeTransferSource(
                  event.dataTransfer,
                  {
                    kind: "file",
                    absolutePath: deliverable.path,
                  },
                  { title: deliverable.name, sourceLabel: "文件" },
                )
              }
            >
              <button
                aria-label={`打开 ${deliverable.name}`}
                className="turn-artifact-open"
                disabled={!onOpenFilePath}
                title={deliverable.name}
                onClick={() => open(deliverable)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ deliverable, x: event.clientX, y: event.clientY });
                }}
                type="button"
              >
                <span aria-hidden="true" className="turn-artifact-icon">
                  <FileTypeIcon kind="file" name={deliverable.name} />
                </span>
                <span className="turn-artifact-copy">
                  <strong>{deliverable.name}</strong>
                  <small>{describeDeliverable(deliverable)}</small>
                </span>
              </button>
              <button
                aria-label={`预览产物 ${deliverable.name}`}
                className="turn-artifact-preview"
                disabled={!onOpenFilePath}
                onClick={() => open(deliverable)}
                type="button"
              >
                预览
              </button>
              {deliverable.artifact && onDownload ? (
                <button
                  aria-label={`下载 ${deliverable.name}`}
                  className="turn-artifact-download"
                  onClick={() => runDownload(deliverable.artifact!)}
                  type="button"
                >
                  <Download aria-hidden="true" size={16} />
                </button>
              ) : null}
            </li>
          ),
        )}
      </ul>
      {deliverables.length > 3 ? (
        <button
          aria-expanded={expanded}
          className="turn-artifact-more"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          <ChevronDown aria-hidden="true" size={14} />
          {expanded ? "收起文件" : `查看其余 ${deliverables.length - 3} 个文件`}
        </button>
      ) : null}
      {menu ? (
        <FileActionMenu
          canSaveToLibrary={menu.deliverable.artifact?.completionStatus !== "incomplete"}
          anchor={{
            target: {
              path: menu.deliverable.path,
              name: menu.deliverable.name,
            },
            x: menu.x,
            y: menu.y,
          }}
          onActionStart={() => {
            setFileActionFailure(null);
            return ++fileActionGeneration.current;
          }}
          onClose={() => setMenu(null)}
          onFailure={(failure, operation) => {
            if (fileActionGeneration.current === operation)
              setFileActionFailure(failure);
          }}
          onPreview={() => open(menu.deliverable)}
        />
      ) : null}
    </section>
  );
}

function formatArtifactSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function describeDeliverable(deliverable: Deliverable): string {
  const extension = /\.([a-z0-9]{1,12})$/iu.exec(deliverable.name)?.[1];
  const labels = [extension ? extension.toUpperCase() : "文件"];
  const artifact = deliverable.artifact;
  if (artifact && Number.isFinite(artifact.size) && artifact.size >= 0)
    labels.push(formatArtifactSize(artifact.size));
  if (artifact?.completionStatus === "incomplete") labels.push("未完成");
  return labels.join(" · ");
}
