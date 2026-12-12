// Owns one conversation browser session and status subscription; shared by the tab bar and viewport.
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  getBrowserHost,
  type BrowserHostStatus,
} from "../../../platform/browser-host";
import {
  normalizeAppFailure,
  type AppFailure,
} from "../../../presentation/customer-error";

export const ZOOM_STEPS = [
  0.4, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2,
];

export function steppedZoom(current: number, direction: 1 | -1): number {
  const nearest = ZOOM_STEPS.reduce(
    (best, step, at) =>
      Math.abs(step - current) < Math.abs(ZOOM_STEPS[best] - current)
        ? at
        : best,
    0,
  );
  const next = nearest + direction;
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, next))];
}

export function useBrowserController(
  conversationId: string | null,
  enabled = true,
  polling = true,
) {
  const browser = useMemo(
    () => getBrowserHost(conversationId),
    [conversationId],
  );
  const [url, setUrl] = useState("https://example.com");
  // Native status polling must not overwrite an unfinished address edit.
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [tabs, setTabs] = useState<NonNullable<BrowserHostStatus["sessions"]>>(
    [],
  );
  const [pageId, setPageId] = useState("");
  const navigationRequest = useRef(0);
  useEffect(() => {
    navigationRequest.current += 1;
    setAddressDraft(null);
  }, [browser, pageId]);
  const [error, setError] = useState<AppFailure | null>(null);
  const showFailure = useCallback((code: string, cause: unknown) => {
    const next = browserFailure(code, cause);
    setError((previous) =>
      previous?.code === next.code &&
      previous.diagnostic?.rawMessage === next.diagnostic?.rawMessage
        ? previous
        : next,
    );
  }, []);
  const zoomRequests = useRef(0);
  const currentBrowser = useRef(browser);
  currentBrowser.current = browser;
  const receiveStatus = useCallback(
    (next: BrowserHostStatus, failureCode = "browser_operation_failed") => {
      if (next.ok === false) {
        showFailure(failureCode, next.error);
        return;
      }
      setError(null);
      if (typeof next.url === "string") setUrl(next.url);
      if (next.sessions) {
        const sessions = next.sessions;
        setTabs((current) =>
          current.length === sessions.length &&
          current.every((tab, index) => {
            const other = sessions[index];
            return (
              tab.page === other.page &&
              tab.title === other.title &&
              tab.url === other.url &&
              tab.active === other.active
            );
          })
            ? current
            : sessions,
        );
      }
      if (next.page !== undefined) setPageId(next.page);
      if (typeof next.zoom === "number" && zoomRequests.current === 0)
        setZoom(next.zoom);
    },
    [showFailure],
  );

  useEffect(() => {
    setTabs([]);
    setPageId("");
    setAddressDraft(null);
    setUrl("https://example.com");
    setZoom(1);
    setError(null);
  }, [browser]);

  useEffect(() => {
    if (!browser || !enabled) return;
    let disposed = false;
    let pending = false;
    const refresh = () => {
      if (disposed || pending) return;
      pending = true;
      void browser
        .status()
        .then((next) => {
          if (!disposed) receiveStatus(next);
        })
        .catch((error: unknown) => {
          if (!disposed) showFailure("browser_status_failed", error);
        })
        .finally(() => {
          pending = false;
        });
    };
    refresh();
    const unsubscribe = browser.onActivity(refresh);
    const timer = polling ? window.setInterval(refresh, 1_000) : undefined;
    return () => {
      disposed = true;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [browser, enabled, polling, receiveStatus, showFailure]);

  const changeTab = async (op: "new" | "select" | "close", page?: string) => {
    if (!browser) return;
    try {
      const next = await browser.tabs(op, page);
      if (currentBrowser.current === browser) {
        receiveStatus(next, "browser_tabs_failed");
        return next;
      }
    } catch (error) {
      if (currentBrowser.current === browser)
        showFailure("browser_tabs_failed", error);
    }
  };

  const navigate = async (event: FormEvent) => {
    event.preventDefault();
    const address = (addressDraft ?? url).trim();
    if (!browser || !address) return;
    const normalized = /^https?:\/\//i.test(address)
      ? address
      : `https://${address}`;
    const request = ++navigationRequest.current;
    try {
      const next = await browser.open(normalized);
      if (
        currentBrowser.current !== browser ||
        request !== navigationRequest.current
      )
        return;
      receiveStatus(next, "browser_navigation_failed");
      if (next.ok !== false) {
        setAddressDraft((current) =>
          current === addressDraft ? null : current,
        );
      }
    } catch (error) {
      if (
        currentBrowser.current === browser &&
        request === navigationRequest.current
      )
        showFailure("browser_navigation_failed", error);
    }
  };
  const applyZoom = (factor: number) => {
    if (!browser) return;
    setZoom(factor);
    zoomRequests.current += 1;
    void browser.setZoom(factor).finally(() => {
      zoomRequests.current -= 1;
    });
  };

  return {
    browser,
    url,
    addressDraft,
    setAddressDraft,
    zoom,
    tabs,
    pageId,
    error,
    showFailure,
    receiveStatus,
    currentBrowser,
    changeTab,
    navigate,
    applyZoom,
  };
}
export type BrowserController = ReturnType<typeof useBrowserController>;

function browserFailure(code: string, error: unknown): AppFailure {
  return normalizeAppFailure({
    code,
    message: "浏览器操作未完成。",
    action: null,
    retryable: null,
    status: null,
    diagnostic: {
      source: "electron",
      rawCode: null,
      rawMessage: error instanceof Error ? error.message : error,
      rawAction: null,
    },
  });
}
