/**
 * The Cata editor IPC boundary.
 *
 * Workbench gets preview lease operations through its authorised IPC facade. An embedded editor
 * gets only a sender-bound local workspace session. Neither side can choose a filesystem path,
 * network endpoint, token, file id, or another renderer's session.
 */
import { emitTelemetry, opaqueTelemetryId } from "../telemetry-hooks.mjs";

export function registerCataOfficeEditorIpc({
  ipcMain,
  workbenchIpc,
  hostProvider,
  recordTelemetry,
}) {
  workbenchIpc.handle("cata-office:open", async (_event, request) => {
    const started = Date.now();
    try {
      const result = await (request?.refreshContext !== undefined
        ? requireHost(hostProvider).open(request?.filePath, request?.options, request.refreshContext)
        : request?.options === undefined
        ? requireHost(hostProvider).open(request?.filePath)
        : requireHost(hostProvider).open(request?.filePath, request.options));
      emitTelemetry(recordTelemetry, { eventId: `office-open:${opaqueTelemetryId(request?.filePath)}`, module: "office_editor", action: "opened", success: true, durationMs: Date.now() - started });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `office-open:${opaqueTelemetryId(request?.filePath)}`, module: "office_editor", action: "opened", success: false, durationMs: Date.now() - started, errorCode: "office_open_failed" });
      throw error;
    }
  },
  );
  workbenchIpc.handle("cata-office:navigate", (_event, request) =>
    requireHost(hostProvider).navigate(request?.id, request?.anchor),
  );
  workbenchIpc.handle("cata-office:show", async (_event, request) => {
    try {
      const result = await requireHost(hostProvider).show(request?.id, request?.bounds);
      emitTelemetry(recordTelemetry, { eventId: `office-show:${opaqueTelemetryId(request?.id)}`, module: "office_editor", action: "opened", success: true });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId: `office-show:${opaqueTelemetryId(request?.id)}`, module: "office_editor", action: "opened", success: false, errorCode: "office_show_failed" });
      throw error;
    }
  },
  );
  workbenchIpc.handle("cata-office:hide", async (_event, request) => {
    const result = await requireHost(hostProvider).hide(request?.id);
    emitTelemetry(recordTelemetry, { eventId: `office-hide:${opaqueTelemetryId(request?.id)}`, module: "office_editor", action: "closed", success: true });
    return result;
  },
  );
  workbenchIpc.handle("cata-office:resize", (_event, request) =>
    requireHost(hostProvider).resize(request?.id, request?.bounds),
  );
  workbenchIpc.handle("cata-office:close", async (_event, request) => {
    const result = await requireHost(hostProvider).close(request?.id, {
      retainOnCancel: request?.retainOnCancel === true,
    });
    emitTelemetry(recordTelemetry, { eventId: `office-close:${opaqueTelemetryId(request?.id)}`, module: "office_editor", action: "closed", success: true });
    return result;
  },
  );
  workbenchIpc.handle("cata-office:close-many", (_event, request) =>
    requireHost(hostProvider).closeMany(request?.ids),
  );
  workbenchIpc.handle("cata-office:request-close", (_event, request) =>
    requireHost(hostProvider).requestClose(request?.id),
  );

  ipcMain.handle("cata-office:workspace", (event, ...args) => {
    assertNoArguments(args, "workspace request");
    return requireHost(hostProvider).workspaceForWebContents(event.sender.id);
  });
  ipcMain.handle("cata-office:workspace-load", async (event, ...args) => {
    assertNoArguments(args, "workspace load request");
    const started = Date.now();
    const eventId = `office-workspace-load:${opaqueTelemetryId(event.sender.id)}`;
    try {
      const result = await requireHost(hostProvider).loadForWebContents(event.sender.id);
      emitTelemetry(recordTelemetry, { eventId, module: "office_editor", action: "load_completed", success: true, durationMs: Date.now() - started });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId, module: "office_editor", action: "load_failed", success: false, durationMs: Date.now() - started, errorCode: error?.code ?? "office_workspace_load_failed" });
      throw error;
    }
  });
  ipcMain.handle("cata-office:workspace-save", async (event, ...args) => {
    if (args.length !== 1) {
      throw new TypeError("invalid Cata Office workspace save request");
    }
    const started = Date.now();
    const eventId = `office-workspace-save:${opaqueTelemetryId(event.sender.id)}`;
    try {
      const result = await requireHost(hostProvider).saveForWebContents(event.sender.id, args[0]);
      emitTelemetry(recordTelemetry, { eventId, module: "office_editor", action: "saved", success: true, durationMs: Date.now() - started });
      return result;
    } catch (error) {
      emitTelemetry(recordTelemetry, { eventId, module: "office_editor", action: "saved", success: false, durationMs: Date.now() - started, errorCode: error?.code ?? "office_workspace_save_failed" });
      throw error;
    }
  });
}

function assertNoArguments(args, label) {
  if (args.length !== 0) throw new TypeError(`invalid Cata Office ${label}`);
}

function requireHost(provider) {
  const host = provider();
  if (!host) throw new Error("Cata Office editor host is unavailable.");
  return host;
}
