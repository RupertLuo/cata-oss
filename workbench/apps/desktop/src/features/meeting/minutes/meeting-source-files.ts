import type { TurnAttachment } from "../../../local-backend/contracts";

const SUPPORTED_EXTENSIONS = new Set([
  "aac",
  "docx",
  "flac",
  "m4a",
  "md",
  "mp3",
  "ogg",
  "srt",
  "txt",
  "vtt",
  "wav",
  "webm",
]);

export function isSupportedMeetingSource(file: TurnAttachment): boolean {
  if (file.entryKind === "directory") return false;
  const dot = file.name.lastIndexOf(".");
  if (dot < 1 || dot === file.name.length - 1) return false;
  return SUPPORTED_EXTENSIONS.has(file.name.slice(dot + 1).toLowerCase());
}
