import type { TurnAttachment } from "../local-backend/contracts";
import { decodeStableError } from "../local-backend/app-failure";
import { LocalApiError } from "../local-backend/local-api-error";
import { importTurnAttachments as importNativeTurnAttachments, type AttachmentImportOptions } from "./turn-attachments";

interface NativePickerFailure {
  status: "failed";
  action?: string;
  code: string;
  message?: string;
  retryable?: boolean;
  diagnostic?: {
    source: "electron" | "native";
    rawCode?: string;
    rawMessage?: string;
    rawAction?: string;
  };
}

export type FileDialog = () => Promise<Array<string | TurnAttachment> | null | NativePickerFailure>;

const IMAGE_EXTENSIONS = new Set(["bmp", "gif", "jpeg", "jpg", "png", "webp"]);
const MAX_ATTACHMENT_COUNT = 32;

export async function pickTurnAttachments(
  dialog: FileDialog = () => window.catalystDesktop.pickTurnAttachments(),
): Promise<TurnAttachment[]> {
  const selected = await dialog();
  if (!selected) return [];
  if (!Array.isArray(selected)) throw pickerFailure(selected, "attachment_pick_failed");
  const descriptors = selected.map((item) => typeof item === "string" ? fromPath(item) : item);
  const unique = descriptors.filter((item, index) => descriptors.findIndex(
    (candidate) => candidate.path === item.path,
  ) === index);
  if (unique.length > MAX_ATTACHMENT_COUNT) throw attachmentAdmissionError("count");
  return unique.map((attachment) => copyAttachment(attachment));
}

export async function pickTurnAttachmentDirectories(): Promise<TurnAttachment[]> {
  const selected = await window.catalystDesktop.pickTurnAttachmentDirectories();
  if (!selected) return [];
  if (!Array.isArray(selected)) {
    throw pickerFailure(selected, "attachment_directory_pick_failed");
  }
  if (selected.length > MAX_ATTACHMENT_COUNT) throw attachmentAdmissionError("count");
  return selected.map(copyAttachment);
}

function pickerFailure(result: NativePickerFailure, fallbackCode: string): LocalApiError {
  const failure = decodeStableError({
    code: result.code || fallbackCode,
    message: result.message ?? "The attachment chooser could not be opened.",
    action: result.action ?? "Retry opening the attachment chooser.",
    retryable: result.retryable ?? true,
    diagnostic: result.diagnostic,
  });
  return new LocalApiError(0, failure);
}

export async function importTurnAttachments(files: File[], source?: "drop" | "paste", options?: AttachmentImportOptions): Promise<TurnAttachment[]> {
  admitFiles(files);
  const selected = await importNativeTurnAttachments(files, source, options);
  return selected.map(copyAttachment);
}

function admitFiles(files: File[]): void {
  if (files.length > MAX_ATTACHMENT_COUNT) throw attachmentAdmissionError("count");
  // Only the host can resolve disk paths. Its byte budgets apply to pathless
  // payloads that cross IPC, not to files inspected in place.
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      throw attachmentAdmissionError("item");
    }
  }
}

function attachmentAdmissionError(kind: "count" | "item"): LocalApiError {
  const failures = {
    count: {
      code: "attachment_count_limit_exceeded",
      message: "No more than 32 attachments can be selected at once.",
      action: "Remove attachments until no more than 32 remain.",
    },
    item: {
      code: "attachment_import_invalid",
      message: "The attachment metadata is invalid.",
      action: "Select the file again and retry.",
    },
  } as const;
  return new LocalApiError(0, { ...failures[kind], retryable: false });
}

function fromPath(path: string): TurnAttachment {
    const name = path.split(/[\\/]/).at(-1) ?? path;
    const extension = name.includes(".") ? name.split(".").at(-1)?.toLowerCase() ?? "" : "";
    return {
      name,
      path,
      kind: IMAGE_EXTENSIONS.has(extension) ? "image" : "file",
    };
}

function copyAttachment(attachment: TurnAttachment): TurnAttachment {
  return {
    name: attachment.name,
    path: attachment.path,
    kind: attachment.kind,
    ...(attachment.entryKind ? { entryKind: attachment.entryKind } : {}),
    ...(attachment.previewUrl ? { previewUrl: attachment.previewUrl } : {}),
    ...(attachment.files ? { files: attachment.files.map(copyAttachment) } : {}),
  };
}
