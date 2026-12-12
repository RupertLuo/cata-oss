import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const preloadUrl = new URL("./preload.cjs", import.meta.url);

async function loadPreload() {
  const invocations = [];
  const sent = [];
  let bridge;
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    ipcRenderer: {
      invoke(channel, ...args) {
        invocations.push([channel, args]);
        if (channel === "diagnostics:navigation-context") {
          return Promise.resolve({
            schemaVersion: 1,
            navigationId: "navigation-token-0123456789abcdef",
          });
        }
        if (channel === "local-backend:business-ready") return Promise.resolve(true);
        return Promise.resolve();
      },
      on() {},
      removeListener() {},
      send(channel, payload) { sent.push([channel, payload]); },
    },
    webUtils: { getPathForFile: () => "" },
  };
  vm.runInNewContext(await readFile(preloadUrl, "utf8"), {
    Buffer,
    Promise,
    process,
    require: (name) => name === "electron" ? electron : assert.fail(`unexpected ${name}`),
  });
  return { bridge, invocations, sent };
}

test("preload keeps the Main-issued navigation token inside its business-ready closure", async () => {
  const { bridge, invocations } = await loadPreload();

  await bridge.localBackend.businessReady({ serviceInstanceId: "service-1", latest: 7 });

  assert.deepEqual(invocations[0], ["diagnostics:navigation-context", []]);
  assert.deepEqual(JSON.parse(JSON.stringify(invocations[1])), ["local-backend:business-ready", [{
      serviceInstanceId: "service-1",
      latest: 7,
      navigationId: "navigation-token-0123456789abcdef",
    }]]);
  assert.equal(bridge.navigationToken, undefined);
  assert.equal(bridge.localBackend.navigationToken, undefined);
  assert.equal(bridge.diagnostics.navigationToken, undefined);
  assert.equal(bridge.navigationId, undefined);
  assert.equal(bridge.localBackend.navigationId, undefined);
  assert.equal(bridge.diagnostics.navigationId, undefined);
});

test("preload forwards only versioned enum-and-number observability events", async () => {
  const { bridge, invocations } = await loadPreload();
  const valid = {
    schemaVersion: 1,
    name: "eventReplay",
    outcome: "succeeded",
    durationMs: 12,
    count: 1,
  };

  await bridge.diagnostics.event(valid);
  await bridge.diagnostics.event({ ...valid, outcome: "stale" });
  await assert.rejects(
    bridge.diagnostics.event({ ...valid, message: "/customer/private/file.txt" }),
    /Invalid Renderer observability event/u,
  );
  await assert.rejects(
    bridge.diagnostics.event({ ...valid, durationMs: Number.MAX_SAFE_INTEGER }),
    /Invalid Renderer observability event/u,
  );

  assert.deepEqual(JSON.parse(JSON.stringify(
    invocations.filter(([channel]) => channel === "diagnostics:event"),
  )), [
    ["diagnostics:event", [{
      navigationId: "navigation-token-0123456789abcdef",
      record: valid,
    }]],
    ["diagnostics:event", [{
      navigationId: "navigation-token-0123456789abcdef",
      record: { ...valid, outcome: "stale" },
    }]],
  ]);
});

test("preload exports diagnostics without accepting or returning a path", async () => {
  const { bridge, invocations } = await loadPreload();

  await bridge.diagnostics.exportBundle();
  await bridge.diagnostics.exportLocalDiagnosis();
  await bridge.diagnostics.copySupportSummary("ignored renderer text");
  await bridge.diagnostics.copyLocalGuidance("/ignored/renderer/path");

  assert.deepEqual(invocations.filter(([channel]) => channel === "diagnostics:export"), [
    ["diagnostics:export", []],
  ]);
  assert.deepEqual(invocations.filter(([channel]) => channel === "diagnostics:export-local"), [
    ["diagnostics:export-local", []],
  ]);
  assert.deepEqual(invocations.filter(([channel]) => channel.startsWith("diagnostics:copy-")), [
    ["diagnostics:copy-support-summary", []],
    ["diagnostics:copy-local-guidance", []],
  ]);
});
