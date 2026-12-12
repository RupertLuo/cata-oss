// Boundary: typed access to the optional Browser browser host surface.

const AGENT_BROWSER_SESSION_PREFIX = "catalyst-agent-browser";

type RawBrowserHost = Window["catalystDesktop"]["browserHost"];

export type BrowserHostStatus = Awaited<ReturnType<RawBrowserHost["status"]>>;

export type BrowserHostBounds = NonNullable<
  Parameters<RawBrowserHost["show"]>[0]["bounds"]
>;

export type BrowserHostActivity = Parameters<
  Parameters<RawBrowserHost["onActivity"]>[0]
>[0];

export interface BrowserHostAdapter {
  tabs(op: "list" | "new" | "select" | "close", page?: string, url?: string): Promise<BrowserHostStatus>;
  back(): Promise<BrowserHostStatus>;
  forward(): Promise<BrowserHostStatus>;
  hide(): Promise<BrowserHostStatus>;
  onActivity(callback: (activity: BrowserHostActivity) => void): () => void;
  open(url: string): Promise<BrowserHostStatus>;
  reload(): Promise<BrowserHostStatus>;
  setZoom(factor: number): Promise<BrowserHostStatus>;
  show(bounds?: BrowserHostBounds): Promise<BrowserHostStatus>;
  status(): Promise<BrowserHostStatus>;
}

export function agentBrowserSession(threadId: string): string {
  return `${AGENT_BROWSER_SESSION_PREFIX}:${threadId}`;
}

export function getBrowserHost(threadId: string | null): BrowserHostAdapter | null {
  if (!threadId) return null;
  const surface: unknown = window.catalystDesktop?.browserHost;
  if (!surface || typeof surface !== "object") return null;
  if (typeof (surface as Record<string, unknown>).onActivity !== "function") {
    return null;
  }
  const raw = surface as RawBrowserHost;
  const session = agentBrowserSession(threadId);
  return {
    tabs: (op, page, url) => raw.tabs({ session, op, page, url }),
    back: () => raw.back({ session }),
    forward: () => raw.forward({ session }),
    hide: () => raw.hide({ session }),
    onActivity: (callback) => raw.onActivity((activity) => {
      if ((activity.ownerSession || activity.session) === session) callback(activity);
    }),
    open: (url) => raw.open({ session, url }),
    reload: () => raw.reload({ session }),
    setZoom: (factor) => raw.setZoom({ factor, session }),
    show: (bounds) => raw.show({ bounds, session }),
    status: () => raw.status({ session }),
  };
}

/** The host can hand a URL to the customer's default browser. */
export function canOpenInDefaultBrowser(): boolean {
  return Boolean(window.catalystDesktop?.openInDefaultBrowser);
}

export function openInDefaultBrowser(
  url: string,
): ReturnType<Window["catalystDesktop"]["openInDefaultBrowser"]> {
  return window.catalystDesktop.openInDefaultBrowser(url);
}
