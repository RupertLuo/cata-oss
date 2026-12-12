import {
  inspectConversationImageThumbnail,
  type ConversationImageThumbnail,
} from "../../platform/turn-attachments";
import { LocalApiError, markFailureDiagnosticRecorded } from "../../local-backend/local-api-error";
import { recordBestEffortFailure } from "../../platform/error-diagnostics";
import { sanitizeDiagnosticText } from "../../platform/safe-diagnostic-text";

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_STALE_MS = 5 * 60_000;

export function createConversationImageLoader({
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  maxEntries = DEFAULT_MAX_ENTRIES,
  nativeLoad,
  now = Date.now,
  recordFailure = () => {},
  staleMs = DEFAULT_STALE_MS,
}: {
  maxConcurrent?: number;
  maxEntries?: number;
  nativeLoad(path: string): Promise<ConversationImageThumbnail | null>;
  now?: () => number;
  recordFailure?: (operation: string, error: unknown) => void;
  staleMs?: number;
}) {
  const cache = new Map<string, {
    expiresAt: number;
    promise: Promise<ConversationImageThumbnail | null>;
  }>();
  const queue: Array<() => Promise<void>> = [];
  let active = 0;

  const pump = () => {
    while (active < Math.max(1, maxConcurrent) && queue.length > 0) {
      const run = queue.shift();
      if (!run) return;
      active += 1;
      void run().finally(() => {
        active -= 1;
        pump();
      });
    }
  };

  const loadConversationThumbnail = function loadConversationThumbnail(
    path: string,
  ): Promise<ConversationImageThumbnail | null> {
    const existing = cache.get(path);
    if (existing && existing.expiresAt > now()) {
      cache.delete(path);
      cache.set(path, existing);
      return existing.promise;
    }
    if (existing) cache.delete(path);

    let resolvePromise!: (value: ConversationImageThumbnail | null) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const promise = new Promise<ConversationImageThumbnail | null>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    cache.set(path, { expiresAt: now() + Math.max(0, staleMs), promise });
    while (cache.size > Math.max(1, maxEntries)) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    queue.push(async () => {
      try {
        const value = await nativeLoad(path);
        if (!value && cache.get(path)?.promise === promise) cache.delete(path);
        resolvePromise(value);
      } catch (error) {
        if (cache.get(path)?.promise === promise) cache.delete(path);
        const rejection = normalizeThumbnailFailure(error);
        recordFailure("conversation-image.thumbnail", rejection);
        markFailureDiagnosticRecorded(rejection);
        rejectPromise(rejection);
      }
    });
    pump();
    return promise;
  };
  loadConversationThumbnail.clear = () => cache.clear();
  return loadConversationThumbnail;
}

function normalizeThumbnailFailure(error: unknown): unknown {
  if (error !== null && (typeof error === "object" || typeof error === "function")) return error;
  const rawMessage = sanitizeDiagnosticText(String(error))
    ?? "The thumbnail loader rejected with an empty primitive value.";
  return new LocalApiError(0, {
    code: "conversation_image_thumbnail_failed",
    message: "The conversation image thumbnail could not be loaded.",
    action: "Open the original image or retry after checking the source file.",
    retryable: true,
    diagnostic: {
      source: "renderer",
      rawCode: null,
      rawMessage,
      rawAction: null,
    },
  });
}

const sharedConversationImageLoader = createConversationImageLoader({
  nativeLoad: inspectConversationImageThumbnail,
  recordFailure: recordBestEffortFailure,
});

export const loadConversationThumbnail = sharedConversationImageLoader;

export function clearConversationThumbnailCache(): void {
  sharedConversationImageLoader.clear();
}
