const MAX_SESSION_LENGTH = 500;

import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

export function registerBrowserHostIpc({
  ipcMain,
  browserHostProvider,
  beforeShow = () => {},
  recordTelemetry,
}) {
  ipcMain.handle("browser-host:tabs", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host || !["list", "new", "select", "close"].includes(target.op)) return { ready: false };
    const result = browserResult(await host.tabs({ session: target.session, op: target.op, page: target.page, url: target.url }));
    emitTelemetry(recordTelemetry, { eventId: `browser-tabs:${opaqueTelemetryId(target.session)}`, module: "browser", action: "opened", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:status", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    return target && host ? browserResult(await host.status(target.session)) : { ready: false };
  });
  ipcMain.handle("browser-host:show", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host) return { ready: false };
    beforeShow();
    const result = browserResult(await host.show({
        bounds: target.bounds,
        session: target.session,
        surface: "agent-fronted",
      }));
    emitTelemetry(recordTelemetry, { eventId: `browser-show:${opaqueTelemetryId(target.session)}`, module: "browser", action: "opened", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:hide", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    const result = target && host
      ? browserResult(await host.hide(target.session, { force: true }))
      : { ready: false };
    emitTelemetry(recordTelemetry, { eventId: `browser-hide:${opaqueTelemetryId(target?.session)}`, module: "browser", action: "closed", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:set-bounds", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    const result = target && host
      ? browserResult(await host.resize(target.session, target.bounds))
      : { ready: false };
    emitTelemetry(recordTelemetry, { eventId: `browser-resize:${opaqueTelemetryId(target?.session)}`, module: "browser", action: "zoomed", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:open", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host) return { ready: false };
    beforeShow();
    const result = browserResult(await host.openUrl(target.url, {
        session: target.session,
        surface: "agent-fronted",
      }));
    emitTelemetry(recordTelemetry, { eventId: `browser-open:${opaqueTelemetryId(target.session)}`, module: "browser", action: "navigated", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:back", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host) return { ready: false };
    beforeShow();
    const result = browserResult(await host.goBack({ session: target.session }));
    emitTelemetry(recordTelemetry, { eventId: `browser-back:${opaqueTelemetryId(target.session)}`, module: "browser", action: "navigated", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:forward", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host) return { ready: false };
    beforeShow();
    const result = browserResult(await host.goForward({ session: target.session }));
    emitTelemetry(recordTelemetry, { eventId: `browser-forward:${opaqueTelemetryId(target.session)}`, module: "browser", action: "navigated", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:reload", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    if (!target || !host) return { ready: false };
    beforeShow();
    const result = browserResult(await host.reload({ session: target.session }));
    emitTelemetry(recordTelemetry, { eventId: `browser-reload:${opaqueTelemetryId(target.session)}`, module: "browser", action: "navigated", success: result.ready });
    return result;
  });
  ipcMain.handle("browser-host:set-zoom", async (_event, request) => {
    const target = browserRequest(request);
    const host = browserHostProvider();
    const result = target && host
      ? browserResult(await host.setZoom(target.session, target.factor))
      : { ready: false };
    emitTelemetry(recordTelemetry, { eventId: `browser-zoom:${opaqueTelemetryId(target?.session)}`, module: "browser", action: "zoomed", success: result.ready });
    return result;
  });
}

function browserRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) return null;
  const session = typeof request.session === "string" ? request.session.trim() : "";
  if (!session || session.length > MAX_SESSION_LENGTH) return null;
  return { ...request, session };
}

function browserResult(value) {
  return value ? { ready: true, ...value } : { ready: false };
}
