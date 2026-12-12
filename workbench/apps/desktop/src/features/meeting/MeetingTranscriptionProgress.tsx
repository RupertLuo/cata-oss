import type { MeetingTranscriptionProgressResource } from "../../local-backend/contracts";
import { formatElapsed } from "./live/LiveMeetingControls";

export function MeetingTranscriptionProgress({
  progress,
  title,
}: {
  progress: MeetingTranscriptionProgressResource | null;
  title: string;
}) {
  if (!progress) {
    return <div className="live-meeting-progress" role="status">{title}</div>;
  }
  const percent = progress.totalMs && progress.totalMs > 0
    ? Math.floor(progress.processedMs / progress.totalMs * 100)
    : null;
  return (
    <section className="live-meeting-progress" aria-label={title}>
      <div className="live-meeting-progress-heading">
        <strong>{stageLabel(progress.stage)}</strong>
        {percent === null
          ? <span>已处理 {formatDuration(progress.processedMs)}</span>
          : <span>{percent}%</span>}
      </div>
      {percent === null ? null : (
        <div
          aria-valuemax={100}
          aria-valuemin={0}
          aria-valuenow={percent}
          className="live-meeting-progress-track"
          role="progressbar"
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      <div className="live-meeting-progress-detail">
        <span>
          {progress.totalSegments === null
            ? `已完成 ${progress.completedSegments} 个片段`
            : `${progress.completedSegments} / ${progress.totalSegments} 个片段`}
        </span>
        {progress.estimatedRemainingMs === null
          ? null
          : <span>预计剩余约 {formatEta(progress.estimatedRemainingMs)}</span>}
      </div>
    </section>
  );
}

function formatDuration(milliseconds: number): string {
  return formatElapsed(milliseconds).replace(/^00:/u, "");
}

function formatEta(milliseconds: number): string {
  if (milliseconds > 90_000) {
    return `${Math.max(1, Math.round(milliseconds / 60_000))} 分钟`;
  }
  return `${Math.max(1, Math.round(milliseconds / 1_000))} 秒`;
}

function stageLabel(
  stage: MeetingTranscriptionProgressResource["stage"],
): string {
  return ({
    validating: "正在检查音频",
    decoding: "正在读取音频",
    segmenting: "正在分析语音片段",
    transcribing: "正在生成高质量逐字稿",
    diarizing: "正在区分说话人",
    merging: "正在合并逐字稿",
    writing: "正在保存逐字稿",
  })[stage];
}
