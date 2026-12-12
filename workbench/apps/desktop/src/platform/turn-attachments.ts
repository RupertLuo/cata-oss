// Boundary: typed renderer access to native turn-attachment operations.

import type { TurnAttachment } from "../local-backend/contracts";
import { decodeStableError } from "../local-backend/app-failure";
import { recordBestEffortFailure } from "./error-diagnostics";
import { LocalApiError } from "../local-backend/local-api-error";

interface NativeAttachmentFailure {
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

export type DesktopOpenResult =
  | { status: "opened" }
  | NativeAttachmentFailure;

export type DesktopRevealResult =
  | { status: "shown" }
  | NativeAttachmentFailure;

export type DesktopCopyResult =
  | { status: "copied" }
  | NativeAttachmentFailure;

export interface ConversationImageThumbnail {
  height: number;
  modifiedAtMs: number;
  name: string;
  path: string;
  previewUrl: string;
  width: number;
}

export async function inspectTurnAttachment(path: string): Promise<TurnAttachment | null> {
  const result = await window.catalystDesktop.inspectTurnAttachment(path);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_inspect_failed");
  }
  return result;
}

export async function inspectTurnAttachments(paths: string[]): Promise<TurnAttachment[]> {
  const result = await window.catalystDesktop.inspectTurnAttachments(paths);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_inspect_failed");
  }
  return result;
}

export function inspectConversationImageThumbnail(
  path: string,
): Promise<ConversationImageThumbnail | null> {
  return window.catalystDesktop.inspectConversationImageThumbnail(path);
}

export async function importTurnAttachment(file: File): Promise<TurnAttachment | null> {
  const result = await window.catalystDesktop.importTurnAttachment(file);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_persist_failed");
  }
  return result;
}

export interface AttachmentImportOptions {
  signal?: AbortSignal;
  /** Synchronous draft receipt. False means the new staging files are unclaimed. */
  accept?: (attachments: TurnAttachment[]) => boolean;
}

export async function importTurnAttachments(
  files: File[], source?: "drop" | "paste", options?: AttachmentImportOptions,
): Promise<TurnAttachment[]> {
  const bridge = window.catalystDesktop;
  if (!options) {
    const result = await (source ? bridge.importTurnAttachments(files, source) : bridge.importTurnAttachments(files));
    if (isNativeAttachmentFailure(result)) throw nativeAttachmentError(result, "attachment_persist_failed");
    return result;
  }
  const { signal, accept } = options;
  signal?.throwIfAborted();
  const key = crypto.randomUUID();
  const cancel = () => { void bridge.cancelAttachmentImport(key).catch((error) => {
    // error-policy: Main also reclaims unaccepted staging on navigation and timeout.
    recordBestEffortFailure("attachment.import.cancel", error);
  }); };
  signal?.addEventListener("abort", cancel, { once: true });
  let finished = false;
  try {
    const result = await bridge.importTurnAttachments(files, source, key);
    signal?.throwIfAborted();
    if (isNativeAttachmentFailure(result)) throw nativeAttachmentError(result, "attachment_persist_failed");
    const accepted = accept?.(result) ?? true;
    const receipt = await bridge.finishAttachmentImport(key, accepted);
    if (isNativeAttachmentFailure(receipt)) throw nativeAttachmentError(receipt, "attachment_persist_failed");
    finished = true;
    return accepted ? result : [];
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!finished) {
      try { await bridge.cancelAttachmentImport(key); }
      catch (error) { recordBestEffortFailure("attachment.import.cancel", error); }
    }
  }
}

export async function openTurnAttachment(path: string): Promise<DesktopOpenResult> {
  const result = await window.catalystDesktop.openTurnAttachment(path);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_open_failed");
  }
  return result;
}

export async function revealTurnAttachment(path: string): Promise<DesktopRevealResult> {
  const result = await window.catalystDesktop.revealTurnAttachment(path);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_reveal_failed");
  }
  return result;
}

export async function copyImage(path: string): Promise<DesktopCopyResult> {
  const result = await window.catalystDesktop.copyImage(path);
  if (isNativeAttachmentFailure(result)) {
    throw nativeAttachmentError(result, "attachment_copy_image_failed");
  }
  return result;
}

function nativeAttachmentError(
  result: NativeAttachmentFailure,
  fallbackCode: string,
): LocalApiError {
  return new LocalApiError(0, decodeStableError({
    code: result.code || fallbackCode,
    message: result.message ?? "The attachment operation failed.",
    action: result.action ?? "Retry the attachment operation.",
    retryable: result.retryable ?? true,
    diagnostic: result.diagnostic,
  }));
}

function isNativeAttachmentFailure(value: unknown): value is NativeAttachmentFailure {
  return typeof value === "object"
    && value !== null
    && "status" in value
    && value.status === "failed";
}
