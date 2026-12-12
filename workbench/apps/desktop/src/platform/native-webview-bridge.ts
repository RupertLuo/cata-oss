import { decodeStableError } from "../local-backend/app-failure";
import { LocalApiError } from "../local-backend/local-api-error";

export interface NativeWebviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeWebviewViewport {
  width: number;
  height: number;
}

export type NativeWebviewOwner = "selected-channel-wechat" | "selected-channel-rss";

export interface NativeWebviewRequest {
  owner: NativeWebviewOwner;
  sessionId: string;
  url: string;
  bounds: NativeWebviewBounds;
  viewport: NativeWebviewViewport;
}

export interface NativeWebviewBridge {
  show(request: NativeWebviewRequest): Promise<void>;
  resize(
    owner: NativeWebviewOwner,
    sessionId: string,
    bounds: NativeWebviewBounds,
    viewport: NativeWebviewViewport,
  ): Promise<void>;
  close(owner: NativeWebviewOwner, sessionId: string): Promise<void>;
}

type SurfaceDesktop = Window["catalystDesktop"]["browserSurface"];
type BrowserSurfaceStatus = Awaited<ReturnType<SurfaceDesktop["show"]>>;

let nextSurfaceInstanceId = 0;

export function allocateNativeWebviewSessionId(logicalSessionId: string): string {
  const logicalId = logicalSessionId.trim();
  if (!logicalId) throw new Error("Native webview logical session is required.");
  const wallClockFloor = Date.now() * 1_000;
  nextSurfaceInstanceId = Math.max(nextSurfaceInstanceId + 1, wallClockFloor);
  return `${logicalId}:surface:${nextSurfaceInstanceId.toString(36)}`;
}

export async function showNativeWebviewSurface(
  request: NativeWebviewRequest,
  desktop: SurfaceDesktop = window.catalystDesktop.browserSurface,
): Promise<void> {
  const status = await desktop.show({
    owner: request.owner,
    sessionId: request.sessionId,
    url: request.url,
    bounds: request.bounds,
  });
  assertBrowserSurfaceReady(status, "show");
}

export async function resizeNativeWebviewSurface(
  owner: NativeWebviewOwner,
  sessionId: string,
  bounds: NativeWebviewBounds,
  viewport: NativeWebviewViewport,
  desktop: SurfaceDesktop = window.catalystDesktop.browserSurface,
): Promise<void> {
  void viewport;
  const status = await desktop.resize({ owner, sessionId, bounds });
  assertBrowserSurfaceReady(status, "resize");
}

export async function closeNativeWebviewSurface(
  owner: NativeWebviewOwner,
  sessionId: string,
  desktop: SurfaceDesktop = window.catalystDesktop.browserSurface,
): Promise<void> {
  const status = await desktop.close({ owner, sessionId });
  assertBrowserSurfaceReady(status, "close");
}

export const nativeWebviewBridge: NativeWebviewBridge = {
  show: (request) => showNativeWebviewSurface(request),
  resize: (owner, sessionId, bounds, viewport) => (
    resizeNativeWebviewSurface(owner, sessionId, bounds, viewport)
  ),
  close: (owner, sessionId) => closeNativeWebviewSurface(owner, sessionId),
};

function assertBrowserSurfaceReady(
  status: BrowserSurfaceStatus,
  action: "show" | "resize" | "close",
): void {
  if (status?.ready === true && status.ok !== false) return;
  const fallbackMessage = `Native webview ${action} failed.`;
  const rawMessage = typeof status?.error === "string" ? status.error : fallbackMessage;
  const failure = decodeStableError({
    code: `native_webview_${action}_failed`,
    message: rawMessage,
    action: "Retry after checking the embedded browser connection.",
    retryable: true,
    diagnostic: {
      source: "electron",
      rawMessage,
    },
  });
  throw new LocalApiError(0, failure);
}
