import { History, PackageCheck } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import type { ArtifactResource } from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { CatalystPopover } from "../../ui/components/popover/CatalystPopover";
import { ErrorNotice } from "../../ui/patterns/error-notice/ErrorNotice";
import { ArtifactSurface } from "../artifacts/ArtifactSurface";
import type { DeliverableTurnGroup } from "../artifacts/artifact-model";
import type { ConversationInstruction } from "./conversation-navigator-model";

type NavigatorMode = "history" | "artifacts" | null;

export function ConversationNavigator({
  artifactLoadFailed = false,
  artifactLoadFailure = null,
  deliverableGroups,
  containerRef,
  instructions,
  onDownloadArtifact,
  onLocateInstruction,
  onOpenFilePath,
  onRetryArtifacts,
}: {
  artifactLoadFailed?: boolean;
  artifactLoadFailure?: AppFailure | null;
  deliverableGroups: DeliverableTurnGroup[];
  containerRef?: RefObject<HTMLDivElement | null>;
  instructions: ConversationInstruction[];
  onDownloadArtifact: (artifact: ArtifactResource) => Promise<unknown> | unknown;
  onLocateInstruction: (itemId: string) => void;
  onOpenFilePath?: (path: string) => Promise<unknown> | unknown;
  onRetryArtifacts?: () => void;
}) {
  // The badge counts deliverables, not captures: the sweep records every new file in the workspace,
  // and showing that number next to a two-row box would be a different, meaningless count.
  const deliverableCount = deliverableGroups
    .reduce((count, group) => count + group.deliverables.length, 0);
  const [mode, setMode] = useState<NavigatorMode>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const artifactsButtonRef = useRef<HTMLButtonElement>(null);
  const lastTriggerModeRef = useRef<Exclude<NavigatorMode, null>>("history");
  const historyScrollRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // The shell owns the toolbar DOM; the workspace continues to own navigation data.
  // Check each commit so hiding/remounting the titlebar also moves the portal.
  useLayoutEffect(() => {
    setContainer(containerRef?.current ?? null);
  });
  useEffect(() => {
    if (mode !== "history") return;
    const scroll = historyScrollRef.current;
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
  }, [instructions.length, mode]);

  const controls = (
    <CatalystPopover.Root
      onOpenChange={(open, details) => {
        if (open) {
          const next = details.trigger?.id === `${popoverId}-history` ? "history" : "artifacts";
          lastTriggerModeRef.current = next;
          setMode(next);
        } else {
          setMode(null);
        }
      }}
      open={mode !== null}
      triggerId={mode ? `${popoverId}-${mode}` : null}
    >
    <div aria-label="对话导航" className="conversation-navigator" role="group">
      <CatalystPopover.Trigger
        id={`${popoverId}-history`}
        aria-controls={mode === "history" ? popoverId : undefined}
        aria-expanded={mode === "history"}
        aria-label="历史指令"
        className="conversation-navigator-button"
        disabled={instructions.length === 0}
        ref={historyButtonRef}
        title={instructions.length ? `查看并定位 ${instructions.length} 条历史指令` : "暂无历史指令"}
        type="button"
      >
        <History aria-hidden="true" size={14} />
        <span>历史</span>
        {instructions.length > 0 ? (
          <span aria-hidden="true" className="conversation-navigator-count">{displayCount(instructions.length)}</span>
        ) : null}
      </CatalystPopover.Trigger>
      <CatalystPopover.Trigger
        id={`${popoverId}-artifacts`}
        aria-controls={mode === "artifacts" ? popoverId : undefined}
        aria-expanded={mode === "artifacts"}
        aria-label={artifactLoadFailed ? "文件加载失败" : "对话文件"}
        className="conversation-navigator-button"
        disabled={deliverableCount === 0 && !artifactLoadFailed}
        ref={artifactsButtonRef}
        title={artifactLoadFailed ? "文件加载失败，点击重试" : deliverableCount ? `查看本任务的 ${deliverableCount} 个文件` : "暂无交付文件"}
        type="button"
      >
        <PackageCheck aria-hidden="true" size={14} />
        <span>文件</span>
        {deliverableCount > 0 || artifactLoadFailed ? (
          <span aria-hidden="true" className="conversation-navigator-count">
            {artifactLoadFailed ? "!" : displayCount(deliverableCount)}
          </span>
        ) : null}
      </CatalystPopover.Trigger>
      {mode ? (
        <CatalystPopover.Portal>
          <CatalystPopover.Positioner
            align="end"
            anchor={mode === "history" ? historyButtonRef : artifactsButtonRef}
            side="bottom"
            sideOffset={6}
          >
            <CatalystPopover.Popup
              className="conversation-navigator-popover"
              finalFocus={() => lastTriggerModeRef.current === "history"
                ? historyButtonRef.current
                : artifactsButtonRef.current}
              id={popoverId}
              initialFocus={false}
              role="dialog"
              aria-label={mode === "history" ? "历史指令" : "对话文件"}
            >
          {mode === "history" ? (
            <section aria-label="历史指令" className="conversation-instruction-list">
              <header><strong>历史指令</strong><span>{instructions.length}</span></header>
              <div
                className="conversation-navigator-scroll"
                ref={(node) => {
                  historyScrollRef.current = node;
                  if (node) node.scrollTop = node.scrollHeight;
                }}
              >
                {instructions.map((instruction) => (
                  <button
                    aria-label={`定位到指令 ${instruction.sequence}：${instruction.text}`}
                    className="conversation-instruction-row"
                    key={instruction.id}
                    onClick={() => {
                      setMode(null);
                      onLocateInstruction(instruction.id);
                    }}
                    type="button"
                  >
                    <span>{String(instruction.sequence).padStart(2, "0")}</span>
                    <strong title={instruction.text}>{instruction.text}</strong>
                  </button>
                ))}
              </div>
            </section>
          ) : artifactLoadFailure ? (
            <div className="conversation-navigator-error">
              <ErrorNotice compact context="产物加载失败" failure={artifactLoadFailure} />
              <button
                aria-label="重试加载产物"
                onClick={onRetryArtifacts}
                type="button"
              >
                重试
              </button>
            </div>
          ) : artifactLoadFailed ? (
            <div className="conversation-navigator-error" role="alert">
              <strong>产物加载失败</strong>
              <span>请检查连接后重试。</span>
              <button
                aria-label="重试加载产物"
                onClick={onRetryArtifacts}
                type="button"
              >
                重试
              </button>
            </div>
          ) : (
            <ArtifactSurface
              groups={deliverableGroups}
              onDownload={(artifact) => (async () => onDownloadArtifact(artifact))()}
              onOpenFilePath={onOpenFilePath}
            />
          )}
            </CatalystPopover.Popup>
          </CatalystPopover.Positioner>
        </CatalystPopover.Portal>
      ) : null}
    </div>
    </CatalystPopover.Root>
  );
  return container ? createPortal(controls, container) : controls;
}

function displayCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}
