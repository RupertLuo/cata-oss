import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

export function registerBrowserSurfaceIpc({
  ipcMain,
  browserHostProvider,
  beforeShow = () => {},
  recordTelemetry,
}) {
  ipcMain.handle("browser-surface:show", async (_event, request) => {
    const surface = browserSurface(request);
    const browserHost = browserHostProvider();
    if (!surface || !browserHost) return { ready: false };
    beforeShow();
    browserHost.show({
      bounds: surface.bounds,
      session: surface.session,
      surface: "user-browser",
    });
    const result = browserResult(await browserHost.openUrl(surface.url, {
      session: surface.session,
      surface: "user-browser",
    }));
    emitTelemetry(recordTelemetry, {
      eventId: `browser-surface-show:${opaqueTelemetryId(surface.session)}`,
      module: "browser",
      action: "opened",
      success: result.ready,
    });
    return result;
  });

  ipcMain.handle("browser-surface:resize", (_event, request) => {
    const surface = browserSurface(request, { requireUrl: false });
    const browserHost = browserHostProvider();
    if (!surface || !browserHost) return { ready: false };
    const result = browserResult(browserHost.resize(surface.session, surface.bounds));
    emitTelemetry(recordTelemetry, {
      eventId: `browser-surface-resize:${opaqueTelemetryId(surface.session)}`,
      module: "browser",
      action: "zoomed",
      success: result.ready,
    });
    return result;
  });

  ipcMain.handle("browser-surface:close", (_event, request) => {
    const session = browserSession(request);
    const browserHost = browserHostProvider();
    if (!session || !browserHost) return { ready: false };
    const result = browserResult(browserHost.close({ session }));
    emitTelemetry(recordTelemetry, {
      eventId: `browser-surface-close:${opaqueTelemetryId(session)}`,
      module: "browser",
      action: "closed",
      success: result.ready,
    });
    return result;
  });
}

function browserResult(value) {
  return value ? { ready: true, ...value } : { ready: false };
}

const BROWSER_SURFACE_OWNERS = new Set([
  "selected-channel-wechat",
  "selected-channel-rss",
]);

function browserSession(request) {
  if (!request || !BROWSER_SURFACE_OWNERS.has(request.owner)) return null;
  const sessionId = String(request.sessionId || "").trim();
  if (!sessionId || sessionId.length > 200) return null;
  return `${request.owner}:${sessionId}`;
}

function browserSurface(request, { requireUrl = true } = {}) {
  const session = browserSession(request);
  const bounds = request?.bounds;
  const url = String(request?.url || "");
  if (!session || !validBounds(bounds)) return null;
  if (requireUrl && !/^https?:\/\//.test(url)) return null;
  return { bounds, session, url };
}

function validBounds(bounds) {
  return Boolean(
    bounds
    && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
    && bounds.width > 0
    && bounds.height > 0,
  );
}
