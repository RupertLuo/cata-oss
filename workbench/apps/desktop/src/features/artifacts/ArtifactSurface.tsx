// Boundary: Workbench Renderer artifact surface; presents projected artifact resources without invoking Runtime directly.

import { Download } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import type { ArtifactResource } from "../../local-backend/contracts";
import { FileTypeIcon } from "../files/FileTypeIcon";
import { FileActionMenu } from "../preview/FileActionMenu";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import type { Deliverable, DeliverableTurnGroup } from "./artifact-model";
import { writeTransferSource } from "../../platform/transfer-station-drag";
import "./artifacts.css";

export function ArtifactSurface({
  groups,
  onDownload,
  onOpenFilePath,
}: {
  /** Files the assistant linked in its replies, newest turn first. */
  groups: DeliverableTurnGroup[];
  onDownload: (artifact: ArtifactResource) => Promise<unknown>;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
}) {
  const [menu, setMenu] = useState<{ deliverable: Deliverable; x: number; y: number } | null>(null);
  const [fileActionFailure, setFileActionFailure] = useState<AppFailure | null>(null);
  const fileActionGeneration = useRef(0);
  const artifactContextKey = groups.flatMap((group) => group.deliverables.map(
    (deliverable) => `${group.turnId}:${deliverable.key}:${deliverable.path}`,
  )).join("|");
  useEffect(() => {
    fileActionGeneration.current += 1;
    setFileActionFailure(null);
  }, [artifactContextKey]);
  const runDownload = (artifact: ArtifactResource) => {
    const operation = ++fileActionGeneration.current;
    setFileActionFailure(null);
    void onDownload(artifact).catch((error) => {
      recordFailure("artifact.download", error);
      if (fileActionGeneration.current !== operation) return;
      setFileActionFailure(toAppFailure(error, {
        status: null,
        code: "artifact_save_failed",
        message: "下载文件失败。",
        action: "请选择可写入的位置后重试。",
        retryable: true,
        diagnostic: null,
      }));
    });
  };
  const total = groups.reduce((count, group) => count + group.deliverables.length, 0);
  // Always open the live file at the linked path, exactly like clicking the link in the message.
  const open = (deliverable: Deliverable) => onOpenFilePath?.(deliverable.path);

  return (
    <div className="artifact-workspace">
      <section aria-label="对话产物" className="artifact-list">
        <header><strong>对话产物</strong><span>{total}</span></header>
        {fileActionFailure ? (
          <ErrorNotice compact context="文件操作失败" failure={fileActionFailure} />
        ) : null}
        {total === 0 ? (
          <p className="artifact-empty-message">这条对话还没有产物。</p>
        ) : null}
        {groups.map((group) => (
          <div className="artifact-turn-group" key={group.turnId}>
            <h3>第 {group.turnNumber} 轮</h3>
            {group.deliverables.map((deliverable) => (
              <div
                className="artifact-row"
                draggable={deliverable.artifact?.completionStatus !== "incomplete"}
                key={deliverable.key}
                onDragStart={(event) => writeTransferSource(
                  event.dataTransfer,
                  {
                    kind: "file",
                    absolutePath: deliverable.path,
                  },
                  { title: deliverable.name, sourceLabel: "文件" },
                )}
              >
                <button
                  aria-label={`打开 ${deliverable.name}`}
                  className="artifact-name"
                  onClick={() => void open(deliverable)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setMenu({ deliverable, x: event.clientX, y: event.clientY });
                  }}
                  type="button"
                >
                  <FileTypeIcon kind="file" name={deliverable.name} />
                  <span>
                    <strong>{deliverable.name}</strong>
                    <small>{describe(deliverable)}</small>
                  </span>
                </button>
                {deliverable.artifact ? (
                  <button
                    aria-label={`下载 ${deliverable.name}`}
                    className="artifact-download"
                    onClick={() => runDownload(deliverable.artifact!)}
                    type="button"
                  >
                    <Download size={14} />
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        ))}
      </section>
      {menu ? (
        <FileActionMenu
          canSaveToLibrary={menu.deliverable.artifact?.completionStatus !== "incomplete"}
          anchor={{
            target: { path: menu.deliverable.path, name: menu.deliverable.name },
            x: menu.x,
            y: menu.y,
          }}
          onActionStart={() => {
            setFileActionFailure(null);
            return ++fileActionGeneration.current;
          }}
          onClose={() => setMenu(null)}
          onFailure={(failure, operation) => {
            if (fileActionGeneration.current === operation) setFileActionFailure(failure);
          }}
          onPreview={() => void open(menu.deliverable)}
        />
      ) : null}
    </div>
  );
}

function describe(deliverable: Deliverable): string {
  const artifact = deliverable.artifact;
  if (!artifact) return deliverable.path;
  return `${formatBytes(artifact.size)}${artifact.completionStatus === "incomplete" ? " · 未完成" : ""}`;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
