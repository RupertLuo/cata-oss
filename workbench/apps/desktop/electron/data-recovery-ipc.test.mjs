import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAuthorizedRendererIpc } from "./authorized-renderer-ipc.mjs";
import { registerDataRecoveryIpc } from "./data-recovery-ipc.mjs";
import { createDesktopOperationalLifecycle } from "./desktop-operational-lifecycle.mjs";
import { createDesktopInstallLifecycleGate } from "./desktop-update-install-lifecycle.mjs";
import {
  createWindowCapabilityRegistry,
  WINDOW_CAPABILITIES,
  WINDOW_ROLES,
} from "./window-capability-registry.mjs";

async function fixture(
  context,
  { artifacts = true, responses = [2, 1], shutdownError, startupError } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-recovery-ipc-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const artifact = path.join(root, "settings-v1.json");
  if (artifacts) await writeFile(artifact, "{}\n");
  const calls = [];
  const failures = [];
  const dialogs = [];
  const starts = [];
  const handlers = new Map();
  const event = { sender: { id: 1 } };
  const authorizedIpc = createAuthorizedRendererIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    authorize(received) {
      calls.push("authorize");
      if (received !== event) throw new Error("Unauthorized renderer.");
    },
  });
  const operational = createDesktopOperationalLifecycle({});
  operational.begin();
  const gate = createDesktopInstallLifecycleGate();
  const windowRegistry = createWindowCapabilityRegistry();
  function window(
    name,
    capabilities,
    { destroyed = false, registered = true } = {},
  ) {
    const result = new EventEmitter();
    result.isDestroyed = () => false;
    result.webContents = { reload: () => calls.push(`reload:${name}`) };
    if (registered) {
      windowRegistry.register(result, {
        role: WINDOW_ROLES.MAIN_WORKBENCH,
        capabilities,
      });
    }
    result.isDestroyed = () => destroyed;
    return result;
  }
  const mainWindow = window("main", [
    WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT,
  ]);
  window("secondary", [WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT]);
  window("without-capability", [WINDOW_CAPABILITIES.UPDATE_STATE]);
  window("destroyed", [WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT], {
    destroyed: true,
  });
  window("unregistered", [WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT], {
    registered: false,
  });
  const pendingResponses = [...responses];
  registerDataRecoveryIpc({
    ipcMain: authorizedIpc,
    app: {
      getPath(name) {
        calls.push("getPath");
        assert.equal(name, "userData");
        return root;
      },
    },
    dialog: {
      async showMessageBox(parent, options) {
        calls.push("dialog");
        assert.equal(parent, mainWindow);
        dialogs.push(options);
        assert.ok(
          pendingResponses.length > 0,
          "unexpected native confirmation",
        );
        return { response: pendingResponses.shift() };
      },
    },
    shell: { showItemInFolder: (file) => calls.push(["reveal", file]) },
    getMainWindow: () => mainWindow,
    getVendor: () => ({ runtimeContentId: "a".repeat(64) }),
    development: false,
    requireDesktopOperationalWork(operation) {
      calls.push("requireWork");
      operational.requireWork(operation);
    },
    desktopInstallLifecycle: gate,
    async shutdownLocalBackendProcess() {
      calls.push("shutdown");
      if (shutdownError) throw shutdownError;
    },
    async startLocalBackend(options) {
      calls.push("start");
      starts.push(options);
      if (startupError) throw startupError;
    },
    windowRegistry,
    nativeFailure(operation, code, error) {
      calls.push("nativeFailure");
      failures.push({ operation, code, error });
      return { code, message: error.message };
    },
  });
  return {
    root,
    artifact,
    calls,
    dialogs,
    failures,
    starts,
    gate,
    operational,
    invoke: (request = { domain: "settings" }, sender = event) =>
      handlers.get("data-recovery:recover")(sender, request),
  };
}

test("recovery authorization rejects before lifecycle, native UI, or backend effects", async (context) => {
  const host = await fixture(context);

  assert.throws(
    () => host.invoke({ domain: "settings" }, { sender: { id: 2 } }),
    /Unauthorized/u,
  );

  assert.deepEqual(host.calls, ["authorize"]);
});

test("sealed operational generation rejects recovery before native UI or backend effects", async (context) => {
  const host = await fixture(context);
  host.operational.current().seal();

  assert.throws(() => host.invoke(), /data-recovery:recover/u);

  assert.deepEqual(host.calls, ["authorize", "requireWork"]);
});

test("update installation gate rejects recovery before describing data or showing native UI", async (context) => {
  const host = await fixture(context);
  await host.gate.beginInstall();

  await assert.rejects(
    host.invoke(),
    /unavailable during update installation/u,
  );

  assert.deepEqual(host.calls, ["authorize", "requireWork"]);
});

test("invalid recovery domain returns native failure without confirmation or backend effects", async (context) => {
  const host = await fixture(context);

  assert.deepEqual(
    await host.invoke({
      domain: "all",
      localStoreRecoveryApproval: "settings",
    }),
    {
      status: "failed",
      code: "data_recovery_invalid",
      message: "Local store recovery request is invalid.",
    },
  );

  assert.deepEqual(host.calls, ["authorize", "requireWork", "nativeFailure"]);
  assert.equal(host.failures[0].operation, "data-recovery.describe");
});

for (const responses of [[0], [2, 0, 0]]) {
  test(`cancelling recovery with responses ${responses} leaves backend and source unchanged`, async (context) => {
    const host = await fixture(context, { responses });

    assert.deepEqual(await host.invoke(), { status: "cancelled" });

    assert.deepEqual(host.calls, [
      "authorize",
      "requireWork",
      "getPath",
      ...responses.map(() => "dialog"),
    ]);
    assert.equal(await readFile(host.artifact, "utf8"), "{}\n");
    assert.deepEqual(await readdir(host.root), ["settings-v1.json"]);
  });
}

test("empty recovery inventory reports a failure without stopping the backend", async (context) => {
  const host = await fixture(context, { artifacts: false, responses: [0] });

  assert.deepEqual(await host.invoke(), {
    status: "failed",
    code: "no_recoverable_artifacts",
    message: "未找到可安全隔离的原数据。",
  });

  assert.deepEqual(host.calls, [
    "authorize",
    "requireWork",
    "getPath",
    "dialog",
  ]);
  assert.equal(host.dialogs[0].type, "error");
  assert.deepEqual(await readdir(host.root), []);
});

test("confirmed recovery cannot start the backend when shutdown fails", async (context) => {
  const error = new Error("backend shutdown failed");
  const host = await fixture(context, { shutdownError: error });

  assert.deepEqual(await host.invoke(), {
    status: "failed",
    code: "data_recovery_failed",
    message: error.message,
  });

  assert.deepEqual(host.calls, [
    "authorize",
    "requireWork",
    "getPath",
    "dialog",
    "dialog",
    "shutdown",
    "nativeFailure",
  ]);
  assert.deepEqual(host.failures, [
    { operation: "data-recovery.recover", code: "data_recovery_failed", error },
  ]);
  assert.deepEqual(host.starts, []);
});

test("confirmed recovery startup failure does not reload any renderer", async (context) => {
  const error = new Error("backend startup failed");
  const host = await fixture(context, { startupError: error });

  assert.deepEqual(await host.invoke(), {
    status: "failed",
    code: "data_recovery_failed",
    message: error.message,
  });

  assert.deepEqual(host.calls, [
    "authorize",
    "requireWork",
    "getPath",
    "dialog",
    "dialog",
    "shutdown",
    "start",
    "nativeFailure",
  ]);
  assert.deepEqual(host.starts, [{ localStoreRecoveryApproval: "settings" }]);
  assert.deepEqual(host.failures, [
    { operation: "data-recovery.recover", code: "data_recovery_failed", error },
  ]);
});

test("two native confirmations forward only the selected domain and reload live capable windows", async (context) => {
  const host = await fixture(context);

  assert.deepEqual(
    await host.invoke({
      domain: "settings",
      localStoreRecoveryApproval: "todos",
      quarantineRoot: "/renderer-controlled",
      artifacts: ["/renderer-controlled"],
      confirmed: true,
    }),
    {
      status: "ok",
      domain: "settings",
      quarantineRoot: path.join(host.root, ".quarantined-data"),
    },
  );

  assert.deepEqual(host.calls, [
    "authorize",
    "requireWork",
    "getPath",
    "dialog",
    "dialog",
    "shutdown",
    "start",
    "reload:main",
    "reload:secondary",
  ]);
  assert.deepEqual(host.starts, [{ localStoreRecoveryApproval: "settings" }]);
  assert.ok(host.dialogs[0].detail.includes(host.artifact));
  assert.equal(host.dialogs[1].title, "确认重建设置模块");
  assert.deepEqual(host.failures, []);
});
