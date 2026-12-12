import type { MeetingFileResource } from "../local-backend/meeting";
import { decodeStableError } from "../local-backend/app-failure";
import { LocalApiError } from "../local-backend/local-api-error";

interface NativeFailure {
  code: string;
  message?: string;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

type ReadResult =
  | { status: "ok"; base64: string; mimeType: string; name?: string }
  | ({ status: "failed" } & NativeFailure);

type SaveResult =
  | { status: "saved"; path: string }
  | { status: "cancelled" }
  | ({ status: "failed" } & NativeFailure);

export async function exportMeetingFile(
  file: MeetingFileResource,
  read: (path: string) => Promise<ReadResult> = (
    path,
  ) => window.catalystDesktop.readFileBytes(path),
  save: (name: string, base64: string) => Promise<SaveResult> = (
    name,
    base64,
  ) => window.catalystDesktop.saveArtifactBytes(name, base64),
): Promise<SaveResult> {
  if (!file.exportPath) {
    throw new Error("meeting_file_not_exportable");
  }
  const result = await read(file.exportPath);
  if (result.status !== "ok") {
    throw new LocalApiError(0, decodeStableError({
      code: result.code,
      message: result.message ?? "The meeting file could not be read.",
      diagnostic: result.diagnostic,
    }));
  }
  const saved = await save(file.name, result.base64);
  if (saved.status === "failed") {
    throw new LocalApiError(0, decodeStableError({
      code: saved.code,
      message: saved.message ?? "The meeting file could not be saved.",
      diagnostic: saved.diagnostic,
    }));
  }
  return saved;
}
