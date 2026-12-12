import { ChevronDown, ChevronUp, FilePlus2, GripVertical, X } from "lucide-react";
import { useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";

import type { TurnAttachment } from "../../../local-backend/contracts";
import { recordFailure } from "../../../platform/error-diagnostics";
import { toAppFailure, type AppFailure } from "../../../local-backend/app-failure";
import type {
  MeetingAddSourcesRequest,
  MeetingAssignableSourceRole,
  MeetingDetailResource,
  MeetingSourceResource,
  MeetingSourcesRequest,
} from "../../../local-backend/meeting";
import { pickTurnAttachments } from "../../../platform/turn-attachment-picker";
import { ErrorNotice } from "../../../ui/patterns/error-notice/ErrorNotice";
import { isSupportedMeetingSource } from "./meeting-source-files";

interface SourceDraft {
  role: MeetingAssignableSourceRole;
  segmentId: string | null;
  source: MeetingSourceResource;
}

export function SourceOrderDialog({
  createSegmentId = randomSegmentId,
  detail,
  onAddSources,
  onCancel,
  onConfirm,
  onConfirmed,
  onDetailChange,
  onPick = pickTurnAttachments,
  onRemoveSource,
}: {
  createSegmentId?: () => string;
  detail: MeetingDetailResource;
  onAddSources(request: MeetingAddSourcesRequest): Promise<MeetingDetailResource>;
  onCancel(): void;
  onConfirm(request: MeetingSourcesRequest): Promise<MeetingDetailResource>;
  onConfirmed(detail: MeetingDetailResource): void;
  onDetailChange(detail: MeetingDetailResource): void;
  onPick?: () => Promise<TurnAttachment[]>;
  onRemoveSource(sourceId: string): Promise<MeetingDetailResource>;
}) {
  const initial = useMemo(
    () => initialDraft(detail, createSegmentId),
    [createSegmentId, detail],
  );
  const [drafts, setDrafts] = useState(initial.drafts);
  const [segmentOrder, setSegmentOrder] = useState(initial.segmentOrder);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sourceMutating, setSourceMutating] = useState(false);
  const sourceMutationOwner = useRef<number | null>(null);
  const sourceMutationGeneration = useRef(0);
  const [failure, setFailure] = useState<AppFailure | null>(null);
  const busy = submitting || sourceMutating;
  const visibleOrder = visibleSegmentOrder(segmentOrder, drafts);
  const liveDrafts = detail.sources.filter(
    (source) => source.role === "liveDraftTranscript",
  );
  const replaceDetail = (next: MeetingDetailResource) => {
    const replacement = initialDraft(next, createSegmentId);
    setDrafts(replacement.drafts);
    setSegmentOrder(replacement.segmentOrder);
    onDetailChange(next);
  };
  const addSources = async () => {
    if (busy || sourceMutationOwner.current !== null || detail.sourcesFrozen) return;
    const generation = ++sourceMutationGeneration.current;
    sourceMutationOwner.current = generation;
    setSourceMutating(true);
    setFailure(null);
    try {
      const selected = (await onPick())
        .filter(isSupportedMeetingSource)
        .filter((file, index, files) => (
          files.findIndex((candidate) => candidate.path === file.path) === index
        ))
        .slice(0, 32);
      if (sourceMutationOwner.current !== generation) return;
      if (selected.length === 0) return;
      const next = await onAddSources({
        sources: selected.map((file) => ({
          originalName: file.name,
          path: file.path,
        })),
      });
      if (sourceMutationOwner.current === generation) replaceDetail(next);
    } catch (error) {
      recordFailure("meeting.source.add", error);
      if (sourceMutationOwner.current === generation) setFailure(sourceFailure(
        error,
        "meeting_source_add_failed",
        "会议资料未能添加。",
        "请检查所选文件后重试。",
      ));
    } finally {
      if (sourceMutationOwner.current === generation) {
        sourceMutationOwner.current = null;
        setSourceMutating(false);
      }
    }
  };
  const removeSource = async (sourceId: string) => {
    if (busy || sourceMutationOwner.current !== null || detail.sourcesFrozen) return;
    const generation = ++sourceMutationGeneration.current;
    sourceMutationOwner.current = generation;
    setSourceMutating(true);
    setFailure(null);
    try {
      const next = await onRemoveSource(sourceId);
      if (sourceMutationOwner.current === generation) replaceDetail(next);
    } catch (error) {
      recordFailure("meeting.source.remove", error);
      if (sourceMutationOwner.current === generation) setFailure(sourceFailure(
        error,
        "meeting_source_remove_failed",
        "会议资料未能移除。",
        "请刷新会议资料后重试。",
      ));
    } finally {
      if (sourceMutationOwner.current === generation) {
        sourceMutationOwner.current = null;
        setSourceMutating(false);
      }
    }
  };

  const moveSegment = (segmentId: string, direction: -1 | 1) => {
    const currentIndex = visibleOrder.indexOf(segmentId);
    const nextIndex = currentIndex + direction;
    if (currentIndex < 0 || nextIndex < 0 || nextIndex >= visibleOrder.length) return;
    const next = [...visibleOrder];
    [next[currentIndex], next[nextIndex]] = [next[nextIndex], next[currentIndex]];
    setSegmentOrder(next);
  };
  const moveBefore = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    const next = visibleOrder.filter((id) => id !== sourceId);
    const targetIndex = next.indexOf(targetId);
    if (targetIndex < 0) return;
    next.splice(targetIndex, 0, sourceId);
    setSegmentOrder(next);
  };
  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setFailure(null);
    const supplementIds = drafts
      .filter((draft) => draft.role === "supplement")
      .map((draft) => draft.source.sourceId);
    try {
      const confirmed = await onConfirm({
        sources: drafts.map((draft) => ({
          mediaType: draft.source.mediaType,
          role: draft.role,
          segmentId: draft.role === "segmentMaterial" ? draft.segmentId : null,
          sortOrder: draft.role === "segmentMaterial"
            ? visibleOrder.indexOf(draft.segmentId!)
            : visibleOrder.length + supplementIds.indexOf(draft.source.sourceId),
          sourceId: draft.source.sourceId,
        })),
      });
      onConfirmed(confirmed);
    } catch (error) {
      recordFailure("meeting.source.confirm", error);
      setFailure(sourceFailure(
        error,
        "meeting_sources_confirm_failed",
        "资料顺序未能保存。",
        "请检查资料顺序后重试。",
      ));
    } finally {
      setSubmitting(false);
    }
  };
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="dialog-backdrop">
      <div
        aria-label="确认会议资料顺序"
        aria-modal="true"
        className="meeting-dialog meeting-source-dialog thread-action-dialog"
        onKeyDown={keyDown}
        role="dialog"
      >
        <header>
          <div>
            <small>{detail.title}</small>
            <h2>确认会议资料顺序</h2>
            <p>把同一段录音和逐字稿放在一起，并按会议发生顺序排列。</p>
          </div>
          <button
            aria-label="关闭资料顺序"
            className="icon-button"
            disabled={busy}
            onClick={onCancel}
            type="button"
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        <div className="meeting-source-scroll">
          {!detail.sourcesFrozen ? (
            <button
              aria-label="添加录音或逐字稿"
              className="meeting-file-picker meeting-source-add"
              disabled={busy}
              onClick={() => void addSources()}
              type="button"
            >
              <FilePlus2 aria-hidden="true" size={18} />
              <span>
                <strong>添加录音或逐字稿</strong>
                <small>继续添加会议内容，再整理同一部分和前后顺序</small>
              </span>
            </button>
          ) : null}
          <ol aria-label="会议片段顺序" className="meeting-segment-list">
            {visibleOrder.map((segmentId, index) => (
              <li
                draggable={!detail.sourcesFrozen}
                key={segmentId}
                onDragEnd={() => setDraggingId(null)}
                onDragOver={(event) => event.preventDefault()}
                onDragStart={(event) => {
                  if (!detail.sourcesFrozen) startDrag(event, segmentId, setDraggingId);
                }}
                onDrop={() => {
                  if (draggingId) moveBefore(draggingId, segmentId);
                  setDraggingId(null);
                }}
              >
                <header>
                  <GripVertical aria-hidden="true" size={16} />
                  <strong>会议第 {index + 1} 段</strong>
                  <span className="meeting-segment-order-actions">
                    <button
                      aria-label={`上移 会议第 ${index + 1} 段`}
                      disabled={detail.sourcesFrozen || index === 0}
                      onClick={() => moveSegment(segmentId, -1)}
                      type="button"
                    >
                      <ChevronUp aria-hidden="true" size={15} />
                    </button>
                    <button
                      aria-label={`下移 会议第 ${index + 1} 段`}
                      disabled={
                        detail.sourcesFrozen || index === visibleOrder.length - 1
                      }
                      onClick={() => moveSegment(segmentId, 1)}
                      type="button"
                    >
                      <ChevronDown aria-hidden="true" size={15} />
                    </button>
                  </span>
                </header>
                <ul>
                  {drafts.filter((draft) => draft.segmentId === segmentId).map((draft) => (
                    <SourceRow
                      draft={draft}
                      frozen={detail.sourcesFrozen}
                      key={draft.source.sourceId}
                      onRemove={() => void removeSource(draft.source.sourceId)}
                      onSegmentChange={(nextId) => setDrafts((current) => (
                        current.map((candidate) => candidate.source.sourceId
                          === draft.source.sourceId
                          ? { ...candidate, segmentId: nextId }
                          : candidate)
                      ))}
                      segmentOrder={visibleOrder}
                    />
                  ))}
                </ul>
              </li>
            ))}
          </ol>
          {drafts.some((draft) => draft.role === "supplement") ? (
            <section className="meeting-supplements">
              <h3>补充资料</h3>
              <p>补充资料会参与纪要生成，但不会被当作会议录制的一部分。</p>
              <ul>
                {drafts.filter((draft) => draft.role === "supplement").map((draft) => (
                  <SourceRow
                    draft={draft}
                    frozen={detail.sourcesFrozen}
                    key={draft.source.sourceId}
                    onRemove={() => void removeSource(draft.source.sourceId)}
                    onSegmentChange={() => undefined}
                    segmentOrder={visibleOrder}
                  />
                ))}
              </ul>
            </section>
          ) : null}
          {liveDrafts.length > 0 ? (
            <section className="meeting-supplements">
              <h3>现场逐字稿</h3>
              <p>现场逐字稿由会议录制生成，会参与高质量逐字稿整理。</p>
              <ul>
                {liveDrafts.map((source) => (
                  <li className="meeting-source-row" key={source.sourceId}>
                    <span>
                      <strong>{source.originalName}</strong>
                      <small>现场逐字稿</small>
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        {failure ? <ErrorNotice compact context="会议资料操作失败" failure={failure} /> : null}
        <div className="dialog-actions">
          <button
            className="secondary-button"
            disabled={busy}
            onClick={onCancel}
            type="button"
          >
            稍后确认
          </button>
          <button
            className="primary-button"
            disabled={detail.sourcesFrozen || visibleOrder.length === 0 || busy}
            onClick={() => void submit()}
            type="button"
          >
            {submitting ? "正在保存…" : "确认资料顺序"}
          </button>
        </div>
      </div>
    </div>
  );
}

function sourceFailure(
  error: unknown,
  code: string,
  message: string,
  action: string,
): AppFailure {
  return toAppFailure(error, {
    status: null,
    code,
    message,
    action,
    retryable: null,
    diagnostic: null,
  });
}

function SourceRow({
  draft,
  frozen,
  onRemove,
  onSegmentChange,
  segmentOrder,
}: {
  draft: SourceDraft;
  frozen: boolean;
  onRemove(): void;
  onSegmentChange(segmentId: string): void;
  segmentOrder: string[];
}) {
  return (
    <li className="meeting-source-row">
      <span>
        <strong>{draft.source.originalName}</strong>
        <small>{mediaLabel(draft.source.mediaType)}</small>
      </span>
      {draft.role === "segmentMaterial" ? (
        <label>
          <span className="sr-only">{draft.source.originalName} 所属会议段</span>
          <select
            aria-label={`${draft.source.originalName} 所属会议段`}
            disabled={frozen}
            onChange={(event) => onSegmentChange(event.currentTarget.value)}
            value={draft.segmentId ?? ""}
          >
            {segmentOrder.map((segmentId, index) => (
              <option key={segmentId} value={segmentId}>会议第 {index + 1} 段</option>
            ))}
          </select>
        </label>
      ) : null}
      {!frozen ? (
        <button
          aria-label={`移除 ${draft.source.originalName}（${mediaLabel(
            draft.source.mediaType,
          )}）`}
          className="icon-button"
          onClick={onRemove}
          type="button"
        >
          <X aria-hidden="true" size={14} />
        </button>
      ) : null}
    </li>
  );
}

function initialDraft(
  detail: MeetingDetailResource,
  createSegmentId: () => string,
): { drafts: SourceDraft[]; segmentOrder: string[] } {
  const segmentOrder = [...detail.segments]
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((segment) => segment.segmentId);
  const drafts = [...detail.sources]
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .filter((source): source is MeetingSourceResource & {
      role: MeetingAssignableSourceRole;
    } => source.role !== "liveDraftTranscript")
    .map((source) => {
      const role = source.role;
      const segmentId = role === "segmentMaterial"
        ? source.segmentId ?? createSegmentId()
        : null;
      if (segmentId && !segmentOrder.includes(segmentId)) segmentOrder.push(segmentId);
      return { role, segmentId, source };
    });
  return { drafts, segmentOrder };
}

function visibleSegmentOrder(order: string[], drafts: SourceDraft[]): string[] {
  const used = new Set(drafts.flatMap((draft) => (
    draft.role === "segmentMaterial" && draft.segmentId ? [draft.segmentId] : []
  )));
  const visible = order.filter((segmentId) => used.has(segmentId));
  for (const segmentId of used) {
    if (!visible.includes(segmentId)) visible.push(segmentId);
  }
  return visible;
}

function startDrag(
  event: DragEvent<HTMLLIElement>,
  segmentId: string,
  setDraggingId: (segmentId: string) => void,
) {
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", segmentId);
  setDraggingId(segmentId);
}

function randomSegmentId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function mediaLabel(mediaType: MeetingSourceResource["mediaType"]): string {
  switch (mediaType) {
    case "audio": return "录音";
    case "transcript": return "逐字稿";
    case "document": return "文档";
  }
}
