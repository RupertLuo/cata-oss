// Boundary: PPT Pro Renderer template-polling timer; refreshes Local Backend-owned status into the parent
// workflow state and never invents compilation outcomes or owns a second template state source.

import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import type { PptProTemplate } from "../../local-backend/ppt-pro/contracts";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export function usePptProTemplatePolling({
  active,
  compilingSignature,
  listTemplates,
  pendingSelectionId,
  onTemplateReady,
  setTemplates,
  setUploadError,
  templateMutationRevision,
}: {
  active: boolean;
  compilingSignature: string;
  listTemplates: () => Promise<PptProTemplate[]>;
  pendingSelectionId: MutableRefObject<string | null>;
  onTemplateReady?: (template: PptProTemplate) => void;
  setTemplates: Dispatch<SetStateAction<PptProTemplate[]>>;
  setUploadError: Dispatch<SetStateAction<string | null>>;
  templateMutationRevision: MutableRefObject<number>;
}) {
  useEffect(() => {
    if (!active) return undefined;
    let current = true;
    let timeoutId: number | undefined;
    let elapsedMs = 0;
    let pollIndex = 0;
    const pollDelaysMs = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
    const maximumPollingMs = 210_000;
    const stopWithTimeout = () => {
      pendingSelectionId.current = null;
      setUploadError("模板解析仍未完成，已停止自动刷新。请稍后刷新页面查看状态。");
    };
    const schedulePoll = () => {
      const preferredDelay = pollDelaysMs[Math.min(pollIndex, pollDelaysMs.length - 1)];
      const delay = Math.min(preferredDelay, maximumPollingMs - elapsedMs);
      if (delay <= 0) {
        stopWithTimeout();
        return;
      }
      pollIndex += 1;
      elapsedMs += delay;
      timeoutId = window.setTimeout(() => { void poll(); }, delay);
    };
    const poll = async () => {
      let keepPolling = true;
      const revision = templateMutationRevision.current;
      try {
        const loaded = await listTemplates();
        if (!current) return;
        if (templateMutationRevision.current === revision) {
          setTemplates(loaded);
          keepPolling = loaded.some((template) => template.status === "compiling");
          const pendingId = pendingSelectionId.current;
          if (pendingId) {
            const pending = loaded.find((template) => template.id === pendingId);
            if (pending?.status === "ready") {
              onTemplateReady?.(pending);
              pendingSelectionId.current = null;
            } else if (pending && pending.status !== "compiling") {
              pendingSelectionId.current = null;
            }
          }
        }
      } catch (error) {
        // error-policy: best-effort compile polling cannot replace the last authoritative template state
        recordBestEffortFailure("ppt-pro.templates.compile-poll", error);
      }
      if (current && keepPolling) {
        if (elapsedMs >= maximumPollingMs) stopWithTimeout();
        else schedulePoll();
      }
    };
    schedulePoll();
    return () => {
      current = false;
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
    };
  }, [
    active,
    compilingSignature,
    listTemplates,
    pendingSelectionId,
    onTemplateReady,
    setTemplates,
    setUploadError,
    templateMutationRevision,
  ]);
}
