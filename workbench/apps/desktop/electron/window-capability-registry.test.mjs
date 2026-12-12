import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";
import {
  createWindowCapabilityRegistry,
  reloadLiveCapabilityWindows,
  WINDOW_CAPABILITIES,
  WINDOW_ROLES,
} from "./window-capability-registry.mjs";

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
  }

  isDestroyed() {
    return this.destroyed;
  }
  close() {
    this.destroyed = true;
    this.emit("closed");
  }
}

test("keeps each window capability independent", () => {
  const registry = createWindowCapabilityRegistry();
  const customerEvents = new FakeWindow();
  const backendReload = new FakeWindow();
  registry.register(customerEvents, {
    role: WINDOW_ROLES.MAIN_WORKBENCH,
    capabilities: [WINDOW_CAPABILITIES.LOCAL_BACKEND_CUSTOMER_EVENT],
  });
  registry.register(backendReload, {
    role: WINDOW_ROLES.MAIN_WORKBENCH,
    capabilities: [WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT],
  });

  assert.deepEqual(
    registry.windowsWithCapability(
      WINDOW_CAPABILITIES.LOCAL_BACKEND_CUSTOMER_EVENT,
    ),
    [customerEvents],
  );
  assert.deepEqual(
    registry.windowsWithCapability(WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT),
    [backendReload],
  );
  assert.deepEqual(
    registry.windowsWithCapability(WINDOW_CAPABILITIES.STARTUP_PROGRESS),
    [],
  );
  assert.deepEqual(
    registry.windowsWithCapability(WINDOW_CAPABILITIES.UPDATE_STATE),
    [],
  );
});

test("fails closed for unknown roles, capabilities, and unregistered windows", () => {
  const registry = createWindowCapabilityRegistry();
  const window = new FakeWindow();

  assert.throws(
    () =>
      registry.register(window, {
        role: "unknown",
        capabilities: [],
      }),
    /unknown window role/iu,
  );
  assert.throws(
    () =>
      registry.register(window, {
        role: WINDOW_ROLES.MAIN_WORKBENCH,
        capabilities: ["all"],
      }),
    /unknown window capability/iu,
  );
  assert.equal(
    registry.hasCapability(window, WINDOW_CAPABILITIES.UPDATE_STATE),
    false,
  );
  assert.equal(registry.hasCapability(window, "all"), false);
  assert.deepEqual(registry.windowsWithCapability("all"), []);
});

test("automatically removes closed and observed-destroyed windows", () => {
  const registry = createWindowCapabilityRegistry();
  const closed = new FakeWindow();
  const destroyed = new FakeWindow();
  for (const window of [closed, destroyed]) {
    registry.register(window, {
      role: WINDOW_ROLES.MAIN_WORKBENCH,
      capabilities: [WINDOW_CAPABILITIES.UPDATE_STATE],
    });
  }

  closed.close();
  destroyed.destroyed = true;

  assert.deepEqual(
    registry.windowsWithCapability(WINDOW_CAPABILITIES.UPDATE_STATE),
    [],
  );
  assert.equal(registry.roleOf(closed), null);
  assert.equal(registry.roleOf(destroyed), null);
});

test("reloads only live capability-targeted windows and isolates reload failures", () => {
  const registry = createWindowCapabilityRegistry();
  const auxiliary = new FakeWindow();
  const destroyed = new FakeWindow();
  const failing = new FakeWindow();
  const healthy = new FakeWindow();
  registry.register(auxiliary, {
    role: WINDOW_ROLES.OFFICE_BROWSER_RENDERER,
    capabilities: [],
  });
  for (const window of [destroyed, failing, healthy]) {
    registry.register(window, {
      role: WINDOW_ROLES.MAIN_WORKBENCH,
      capabilities: [WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT],
    });
  }
  destroyed.destroyed = true;
  const reloaded = [];
  const failures = [];

  configureElectronDiagnosticWriter((record) => failures.push(record));
  try {
    reloadLiveCapabilityWindows({
      registry,
      capability: WINDOW_CAPABILITIES.RELOAD_ON_BACKEND_EXIT,
      reloadWindow: (window) => {
        reloaded.push(window);
        if (window === failing) throw new Error("reload failed");
      },
    });
  } finally {
    configureElectronDiagnosticWriter(null);
  }

  assert.deepEqual(reloaded, [failing, healthy]);
  assert.equal(reloaded.includes(auxiliary), false);
  assert.equal(reloaded.includes(destroyed), false);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].operation, "core.crash.reload");
});

test("Main uses capability fanout and Local Backend process has no Electron window authority", async () => {
  const main = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  const backend = await readFile(
    new URL("./local-backend-process.mjs", import.meta.url),
    "utf8",
  );

  const windowRuntime = await readFile(new URL("./workbench-window-runtime.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(windowRuntime, /BrowserWindow\.getAllWindows/u);
  assert.doesNotMatch(main, /BrowserWindow\.getAllWindows/u);
  assert.doesNotMatch(
    backend,
    /BrowserWindow|getAllWindows|import\(["']electron["']\)/u,
  );
  for (const capability of Object.keys(WINDOW_CAPABILITIES)) {
    assert.match(windowRuntime, new RegExp(`WINDOW_CAPABILITIES\\.${capability}`, "u"));
  }
  assert.match(
    windowRuntime,
    /role: WINDOW_ROLES\.MAIN_WORKBENCH,[\s\S]*capabilities: \[[\s\S]*LOCAL_BACKEND_CUSTOMER_EVENT[\s\S]*RELOAD_ON_BACKEND_EXIT[\s\S]*STARTUP_PROGRESS[\s\S]*UPDATE_STATE/u,
  );
  assert.match(
    backend,
    /unexpectedExitPublished\s*&&\s*!localBackend\.shutdownRequested[\s\S]*unexpectedExitReaped/u,
  );
  assert.match(
    main,
    /createLocalBackendRecovery\(\{[\s\S]*reloadLiveCapabilityWindows/u,
  );
  assert.match(
    main,
    /event\?\.kind === "unexpectedExitReaped"\s+&&\s+!quitting\s+&&\s+desktopInstallLifecycle\.phase\(\) === "idle"[\s\S]*localBackendRecovery\.recoverAfterCrash\(\)/u,
  );
  assert.match(
    main,
    /mainWindow\.webContents\.reload\(\);/u,
    "update recovery keeps its explicit reload",
  );
});
