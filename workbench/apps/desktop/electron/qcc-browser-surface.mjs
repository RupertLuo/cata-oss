import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

export function registerQccBrowserSurfaceIpc({ ipcMain, managerProvider, recordTelemetry }) {
  ipcMain.handle("qcc-browser-surface:show", async (_event, ...args) => {
    const bounds = exactBoundsArgument(args);
    const manager = managerProvider();
    const result = bounds && manager ? await manager.show(bounds) : { ready: false };
    emitTelemetry(recordTelemetry, {
      eventId: `qcc-browser-show:${opaqueTelemetryId(result?.handle)}`,
      module: "browser",
      action: "opened",
      success: result?.ready === true,
    });
    return result;
  });

  ipcMain.handle("qcc-browser-surface:resize", (_event, ...args) => {
    const request = exactHandleBoundsArgument(args);
    const manager = managerProvider();
    const result = request && manager
      ? manager.resize(request.handle, request.bounds)
      : { ready: false };
    emitTelemetry(recordTelemetry, {
      eventId: `qcc-browser-resize:${opaqueTelemetryId(request?.handle)}`,
      module: "browser",
      action: "zoomed",
      success: result?.ready === true,
    });
    return result;
  });

  ipcMain.handle("qcc-browser-surface:hide", (_event, ...args) => {
    const request = exactHandleArgument(args);
    const manager = managerProvider();
    const result = request && manager ? manager.hide(request.handle) : { ready: false };
    emitTelemetry(recordTelemetry, {
      eventId: `qcc-browser-hide:${opaqueTelemetryId(request?.handle)}`,
      module: "browser",
      action: "closed",
      success: result?.ready === true,
    });
    return result;
  });

  ipcMain.handle("qcc-browser-surface:set-zoom", (_event, ...args) => {
    const request = exactZoomArgument(args);
    const manager = managerProvider();
    const result = request && manager
      ? manager.setZoom(request.handle, request.factor)
      : { ready: false };
    emitTelemetry(recordTelemetry, {
      eventId: `qcc-browser-zoom:${opaqueTelemetryId(request?.handle)}`,
      module: "browser",
      action: "zoomed",
      success: result?.ready === true,
    });
    return result;
  });
}

function exactBoundsArgument(args) {
  if (args.length !== 1) return null;
  return exactBounds(args[0]);
}

function exactHandleBoundsArgument(args) {
  if (args.length !== 1 || !exactKeys(args[0], ["bounds", "handle"])) return null;
  const bounds = exactBounds(args[0].bounds);
  return validHandle(args[0].handle) && bounds
    ? { handle: args[0].handle, bounds }
    : null;
}

function exactHandleArgument(args) {
  if (args.length !== 1 || !exactKeys(args[0], ["handle"]) || !validHandle(args[0].handle)) {
    return null;
  }
  return { handle: args[0].handle };
}

function exactZoomArgument(args) {
  if (args.length !== 1 || !exactKeys(args[0], ["factor", "handle"])) return null;
  return validHandle(args[0].handle)
    && typeof args[0].factor === "number"
    && Number.isFinite(args[0].factor)
    ? { handle: args[0].handle, factor: args[0].factor }
    : null;
}

function exactBounds(bounds) {
  if (!exactKeys(bounds, ["height", "width", "x", "y"])) return null;
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  if (bounds.width <= 0 || bounds.height <= 0) return null;
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };
}

function exactKeys(value, keys) {
  return Boolean(value
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...keys].sort().join(","));
}

function validHandle(value) {
  return typeof value === "string" && value.length >= 16 && value.length <= 128 && !value.includes("\0");
}
