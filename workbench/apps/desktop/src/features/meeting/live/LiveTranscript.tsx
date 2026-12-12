import { useEffect, useMemo, useRef, useState } from "react";

import type { MeetingTranscriptSegmentResource } from "../../../local-backend/contracts";
import { useVariableListVirtualizer } from "../../../ui/variable-list-virtualizer";

const FOLLOW_THRESHOLD_PX = 24;

export function LiveTranscript({
  segments,
  sessionKey = "meeting-live",
}: {
  segments: MeetingTranscriptSegmentResource[];
  sessionKey?: string;
}) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const followingRef = useRef(true);
  const [detached, setDetached] = useState(false);
  const latestText = segments.at(-1)?.text ?? "";
  const segmentKeys = useMemo(() => stableSegmentKeys(segments), [segments]);
  const virtualizer = useVariableListVirtualizer({
    enabled: true,
    estimatedHeight: 96,
    itemKeys: segmentKeys,
    namespace: sessionKey,
    overscan: 5,
    pinnedToEnd: !detached,
    viewportRef: transcriptRef,
  });
  const visibleSegments = segments.slice(virtualizer.window.start, virtualizer.window.end);

  useEffect(() => {
    followingRef.current = true;
    setDetached(false);
  }, [sessionKey]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript && followingRef.current) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }, [latestText, segments.length]);

  const updateFollowing = () => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    const distance = transcript.scrollHeight
      - transcript.clientHeight
      - transcript.scrollTop;
    const following = distance <= FOLLOW_THRESHOLD_PX;
    followingRef.current = following;
    setDetached(!following);
  };
  const returnToLatest = () => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    followingRef.current = true;
    transcript.scrollTop = transcript.scrollHeight;
    setDetached(false);
  };

  if (segments.length === 0) {
    return (
      <div className="live-transcript-empty">
        识别到语音后，逐字稿会在这里持续出现。
      </div>
    );
  }

  return (
    <div className="live-transcript-shell">
      <div
        aria-label="实时逐字稿"
        aria-live="off"
        className="live-transcript"
        onScroll={updateFollowing}
        ref={transcriptRef}
        role="log"
      >
        <div aria-hidden="true" style={{ height: virtualizer.window.top }} />
        {visibleSegments.map((segment, localIndex) => {
          const index = virtualizer.window.start + localIndex;
          const key = segmentKeys[index];
          return (
            <div className="live-transcript-item" key={key} ref={virtualizer.itemRef(key)}>
              <article
                className={segment.endMs === null ? "is-live" : undefined}
                data-speaker-index={speakerColorIndex(segment.speaker)}
              >
                <header>
                  <strong>{segment.speaker ?? (segment.endMs === null ? "识别中" : "说话人未确定")}</strong>
                  <time title={preciseRange(segment)}>
                    {formatTimestamp(segment.startMs)}
                  </time>
                </header>
                <p>{segment.text}</p>
              </article>
            </div>
          );
        })}
        <div aria-hidden="true" style={{ height: virtualizer.window.bottom }} />
      </div>
      <span aria-live="polite" className="live-transcript-announcer">{latestText}</span>
      {detached ? (
        <button className="live-transcript-return" onClick={returnToLatest} type="button">
          回到最新
        </button>
      ) : null}
    </div>
  );
}

function stableSegmentKeys(segments: MeetingTranscriptSegmentResource[]): string[] {
  const occurrences = new Map<string, number>();
  return segments.map((segment) => {
    const identity = String(segment.startMs);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return `${identity}:${occurrence}`;
  });
}

function formatTimestamp(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainder = seconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

function preciseRange(segment: MeetingTranscriptSegmentResource): string {
  const start = preciseTimestamp(segment.startMs);
  return segment.endMs === null
    ? start
    : `${start} – ${preciseTimestamp(segment.endMs)}`;
}

function preciseTimestamp(milliseconds: number): string {
  const millis = milliseconds % 1_000;
  return `${formatTimestamp(milliseconds)}.${String(millis).padStart(3, "0")}`;
}

function speakerColorIndex(speaker: string | null): number {
  const match = /^(?:(MIC|SYS)-)?SPK(\d+)$/u.exec(speaker ?? "");
  if (!match) return -1;
  const sourceOffset = match[1] === "SYS" ? 3 : 0;
  return (Number(match[2]) + sourceOffset) % 6;
}
