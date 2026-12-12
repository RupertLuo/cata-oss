import { useCallback, useEffect, useRef, useState } from "react";

import type { TurnAttachment } from "../../local-backend/contracts";
import {
  inspectTurnAttachment,
  type ConversationImageThumbnail,
} from "../../platform/turn-attachments";
import { recordFailure } from "../../platform/error-diagnostics";
import { loadConversationThumbnail } from "./conversation-image-loader";

export type ConversationImageThumbnailState =
  | { status: "loading" }
  | { status: "ready"; value: ConversationImageThumbnail }
  | { status: "unavailable" };

export function useConversationImage(path: string | undefined): {
  loadFull(): Promise<TurnAttachment | null>;
  thumbnail: ConversationImageThumbnailState;
} {
  const [thumbnail, setThumbnail] = useState<ConversationImageThumbnailState>(
    path ? { status: "loading" } : { status: "unavailable" },
  );
  const fullRef = useRef<{
    path: string;
    promise: Promise<TurnAttachment | null>;
  } | null>(null);

  useEffect(() => {
    fullRef.current = null;
    if (!path) {
      setThumbnail({ status: "unavailable" });
      return;
    }
    let cancelled = false;
    setThumbnail({ status: "loading" });
    void loadConversationThumbnail(path).then(
      (value) => {
        if (!cancelled) setThumbnail(value
          ? { status: "ready", value }
          : { status: "unavailable" });
      },
      (error) => {
        recordFailure("conversation-image.thumbnail", error);
        acceptRecordedThumbnailFailure(cancelled, setThumbnail);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path]);

  const loadFull = useCallback(() => {
    if (!path) return Promise.resolve(null);
    if (fullRef.current?.path === path) return fullRef.current.promise;
    const promise = inspectTurnAttachment(path).then(
      (attachment) => {
        if (!attachment?.previewUrl && fullRef.current?.promise === promise) {
          fullRef.current = null;
        }
        return attachment;
      },
      (error) => {
        if (fullRef.current?.promise === promise) fullRef.current = null;
        throw error;
      },
    );
    fullRef.current = { path, promise };
    return promise;
  }, [path]);

  return { loadFull, thumbnail };
}

function acceptRecordedThumbnailFailure(
  cancelled: boolean,
  setThumbnail: (value: ConversationImageThumbnailState) => void,
): void {
  // The shared loader owns the single durable record before rejecting its cached Promise.
  if (!cancelled) setThumbnail({ status: "unavailable" });
}
