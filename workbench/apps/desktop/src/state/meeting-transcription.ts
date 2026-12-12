import type { MeetingTranscriptionResource } from "../local-backend/contracts";

export const idleMeetingTranscription = (): MeetingTranscriptionResource => ({
  sessionId: null,
  source: null,
  state: "idle",
  elapsedMs: 0,
  inputName: null,
  progress: null,
  segments: [],
  transcriptPath: null,
  recordingPaths: [],
  recordingAvailable: false,
  errorCode: null,
});
