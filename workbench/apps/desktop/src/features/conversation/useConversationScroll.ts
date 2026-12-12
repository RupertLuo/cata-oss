import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export const CONVERSATION_BOTTOM_THRESHOLD_PX = 80;

export interface ConversationVirtualScrollController {
  scrollToBottom: (behavior: ScrollBehavior) => void;
  scrollToOffset: (offset: number) => void;
}

export function useConversationScroll(scrollKey?: string) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const bottomAnchorRef = useRef<HTMLDivElement>(null);
  const virtualScrollControllerRef = useRef<ConversationVirtualScrollController | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);
  // Per-conversation scroll memory: each thread's last scroll position, so switching
  // away and back restores where the user was instead of snapping to the bottom.
  const scrollByKey = useRef(new Map<string, number>());
  const activeKeyRef = useRef<string | undefined | null>(null);

  const checkIsAtBottom = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return true;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      <= CONVERSATION_BOTTOM_THRESHOLD_PX;
  }, []);

  const updateIsAtBottom = useCallback(() => {
    const next = checkIsAtBottom();
    isAtBottomRef.current = next;
    setIsAtBottom(next);
  }, [checkIsAtBottom]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    if (virtualScrollControllerRef.current) {
      virtualScrollControllerRef.current.scrollToBottom(behavior);
      isAtBottomRef.current = true;
      setIsAtBottom(true);
      return;
    }
    const anchor = bottomAnchorRef.current;
    if (anchor && typeof anchor.scrollIntoView === "function") {
      anchor.scrollIntoView({ block: "end", behavior });
    }
    isAtBottomRef.current = true;
    setIsAtBottom(true);
  }, []);

  // On scroll, track bottom-ness and remember this conversation's position.
  const handleScroll = useCallback(() => {
    updateIsAtBottom();
    const viewport = viewportRef.current;
    if (viewport && typeof activeKeyRef.current === "string") {
      scrollByKey.current.set(activeKeyRef.current, viewport.scrollTop);
    }
  }, [updateIsAtBottom]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    updateIsAtBottom();
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, [handleScroll, updateIsAtBottom]);

  // Conversation switch: restore the incoming thread's saved scroll (or drop to the
  // bottom for a thread seen for the first time). Ongoing content changes are owned
  // by the timeline virtualizer instead of this outer scroll controller.
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (activeKeyRef.current === scrollKey) return;
    activeKeyRef.current = scrollKey;
    const saved = scrollKey !== undefined
      ? scrollByKey.current.get(scrollKey)
      : undefined;
    if (saved !== undefined) {
      if (virtualScrollControllerRef.current) {
        virtualScrollControllerRef.current.scrollToOffset(saved);
      } else {
        viewport.scrollTop = saved;
      }
    } else {
      scrollToBottom("auto");
    }
    updateIsAtBottom();
  }, [scrollKey, scrollToBottom, updateIsAtBottom]);

  return {
    bottomAnchorRef,
    isAtBottom,
    scrollToBottom,
    virtualScrollControllerRef,
    viewportRef,
  };
}
