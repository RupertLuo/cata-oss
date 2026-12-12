import type { MeetingTranscriptionResource } from "../../local-backend/contracts";

export function MeetingGlobalStatus({
  onOpen,
  resource,
}: {
  onOpen(): void;
  resource: MeetingTranscriptionResource;
}) {
  const saving = resource.state === "stopping" || resource.state === "transcribing";
  const recording = resource.state === "starting"
    || resource.state === "recording"
    || resource.state === "paused";
  if (!saving && !recording) return null;
  const label = saving ? "会议正在保存" : "会议正在录制";
  return (
    <button
      aria-label={`返回会议：${label}`}
      className={`meeting-global-status${recording ? " is-recording" : ""}`}
      onClick={onOpen}
      type="button"
    >
      {recording ? <i aria-hidden="true" /> : null}
      <span>{label}</span>
    </button>
  );
}
