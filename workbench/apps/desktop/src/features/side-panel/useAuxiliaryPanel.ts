// Boundary: conversation-local auxiliary mode; owns no file or preview tabs.

import { useCallback, useEffect, useRef, useState } from "react";

import { getBrowserHost } from "../../platform/browser-host";

export type AuxiliaryPanelMode = "preview" | "browser";

export interface AuxiliaryPanelController {
  closePanel(): void;
  mode: AuxiliaryPanelMode | null;
  openMode(mode: AuxiliaryPanelMode): void;
  togglePanel(defaultMode: AuxiliaryPanelMode): void;
}

export function useAuxiliaryPanel({
  active,
  conversationId,
  onBrowserAutoOpen,
}: {
  active: boolean;
  conversationId: string | null;
  onBrowserAutoOpen?: () => void;
}): AuxiliaryPanelController {
  const [mode, setMode] = useState<AuxiliaryPanelMode | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onBrowserAutoOpenRef = useRef(onBrowserAutoOpen);
  onBrowserAutoOpenRef.current = onBrowserAutoOpen;
  const modesByConversation = useRef(new Map<string, AuxiliaryPanelMode | null>());
  const previousConversation = useRef(conversationId);

  useEffect(() => {
    const previousId = previousConversation.current;
    if (previousId === conversationId) return;
    if (previousId) modesByConversation.current.set(previousId, modeRef.current);
    setMode(conversationId
      ? modesByConversation.current.get(conversationId) ?? null
      : null);
    previousConversation.current = conversationId;
  }, [conversationId]);

  useEffect(() => {
    if (!active) return;
    const browser = getBrowserHost(conversationId);
    if (!browser) return;
    return browser.onActivity((activity) => {
      if (activity.action === "navigate" && activity.source === "agent") {
        onBrowserAutoOpenRef.current?.();
        setMode("browser");
      }
    });
  }, [active, conversationId]);

  useEffect(() => {
    if (!active) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey) return;
      const anchor = (event.target as HTMLElement | null)
        ?.closest?.("a[data-inapp-link]") as HTMLAnchorElement | null;
      if (!anchor || !/^https?:\/\//i.test(anchor.href)) return;
      const browser = getBrowserHost(conversationId);
      if (!browser || typeof browser.open !== "function") return;
      event.preventDefault();
      void browser.open(anchor.href);
      setMode("browser");
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [active, conversationId]);

  const closePanel = useCallback(() => setMode(null), []);
  const openMode = useCallback((nextMode: AuxiliaryPanelMode) => setMode(nextMode), []);
  const togglePanel = useCallback((defaultMode: AuxiliaryPanelMode) => {
    setMode((current) => current ? null : defaultMode);
  }, []);

  return {
    closePanel,
    mode,
    openMode,
    togglePanel,
  };
}
