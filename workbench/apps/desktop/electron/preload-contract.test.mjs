// Pathless import lifecycle and bounded-memory regressions live in preload-file-import.test.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import {
  desktopBridgeShape,
  invokeContracts,
  subscriptionContracts,
} from "./ipc-contract.fixture.mjs";

const preloadUrl = new URL("./preload.cjs", import.meta.url);

async function loadPreload({
  getPathForFile = () => "",
  invokeResult = () => undefined,
  hostProcess = process,
} = {}) {
  const invocations = [];
  const listeners = new Map();
  const removed = [];
  const sent = [];
  let exposedName;
  let bridge;
  const ipcRenderer = {
    invoke(channel, ...args) {
      invocations.push([channel, args]);
      if (channel === "diagnostics:navigation-context") {
        return Promise.resolve({
          schemaVersion: 1,
          navigationId: "navigation-token-0123456789abcdef",
        });
      }
      if (channel === "local-backend:business-ready") return Promise.resolve(true);
      return Promise.resolve(invokeResult(channel, ...args));
    },
    on(channel, listener) { listeners.set(channel, listener); },
    removeListener(channel, listener) { removed.push([channel, listener]); },
    send(channel, payload) { sent.push([channel, payload]); },
  };
  const electron = {
    contextBridge: {
      exposeInMainWorld(name, value) {
        exposedName = name;
        bridge = value;
      },
    },
    ipcRenderer,
    webUtils: { getPathForFile },
  };
  const preloadSource = await readFile(preloadUrl, "utf8");
  vm.runInNewContext(preloadSource, {
    Buffer,
    Promise,
    process: hostProcess,
    require: (name) => name === "electron" ? electron : assert.fail(`unexpected ${name}`),
  });
  return { bridge, exposedName, invocations, listeners, removed, sent };
}

test("packaged macOS exposes only the Share Inbox channels and a payload-free notification", async () => {
  const { bridge, invocations, listeners, removed } = await loadPreload({ hostProcess: { ...process, platform: "darwin", argv: ["--cata-share-inbox"] } });
  await bridge.shareInbox.list();
  await bridge.shareInbox.attachments("batch-id");
  await bridge.shareInbox.acknowledge("batch-id");
  assert.deepEqual(invocations.filter(([channel]) => channel.startsWith("share-inbox:")), [
    ["share-inbox:list", []], ["share-inbox:attachments", ["batch-id"]], ["share-inbox:acknowledge", ["batch-id"]],
  ]);
  let received;
  const stop = bridge.shareInbox.onChange((...args) => { received = args; });
  const listener = listeners.get("share-inbox:changed");
  listener({ sender: "untrusted" }, { data: "not forwarded" });
  assert.deepEqual(received, []);
  stop();
  assert.equal(removed.at(-1)[1], listener);
});

function valueAtPath(root, path) {
  return path.split(".").reduce((value, key) => value[key], root);
}

test("preload exposes the complete allowlisted desktop bridge shape", async () => {
  const { bridge, exposedName } = await loadPreload();

  assert.equal(exposedName, "catalystDesktop");
  assert.deepEqual(Object.keys(bridge), Object.keys(desktopBridgeShape));
  for (const [key, nestedKeys] of Object.entries(desktopBridgeShape)) {
    if (nestedKeys === null) continue;
    assert.deepEqual(Object.keys(bridge[key]), nestedKeys, key);
  }
});
test("preload direct commands invoke only their declared Main channels", async () => {
  const { bridge, invocations } = await loadPreload();
  await Promise.resolve();
  invocations.length = 0;

  for (const [path, channel] of invokeContracts) {
    const before = invocations.length;
    await valueAtPath(bridge, path)("first", "second", "third");
    assert.equal(invocations.length, before + 1, path);
    assert.equal(invocations.at(-1)[0], channel, path);
  }
});

test("preload gets the desktop version from Main", async () => {
  const { bridge, invocations } = await loadPreload({
    invokeResult: (channel) => channel === "app:get-version" ? "1.2.3" : undefined,
  });

  assert.equal(await bridge.getVersion(), "1.2.3");
  assert.deepEqual(invocations.at(-1), ["app:get-version", []]);
});

test("attachment File batches inspect all path-backed files through one Main call", async () => {
  const files = [
    { name: "a.txt", path: "/attachments/a.txt", size: 3, type: "text/plain" },
    { name: "b.txt", path: "/attachments/b.txt", size: 4, type: "text/plain" },
  ];
  const { bridge, invocations } = await loadPreload({
    getPathForFile: (file) => file.path,
    invokeResult: (channel, request) => channel === "attachment:inspect-batch"
      ? request.paths.map((path) => ({ kind: "file", name: path.split("/").at(-1), path }))
      : undefined,
  });
  await Promise.resolve();
  invocations.length = 0;

  const result = await bridge.importTurnAttachments(files);

  assert.deepEqual(JSON.parse(JSON.stringify(result)), [
    { kind: "file", name: "a.txt", path: "/attachments/a.txt" },
    { kind: "file", name: "b.txt", path: "/attachments/b.txt" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(invocations)), [[
    "attachment:inspect-batch",
    [{ paths: ["/attachments/a.txt", "/attachments/b.txt"] }],
  ]]);
});

test("attachment File batches reject count before resolving any path", async () => {
  let pathResolutions = 0;
  const { bridge, invocations } = await loadPreload({
    getPathForFile: () => { pathResolutions += 1; return "/unused"; },
  });
  await Promise.resolve();
  invocations.length = 0;
  const sized = (name, size) => ({ name, size, type: "application/octet-stream" });

  const count = await bridge.importTurnAttachments(Array.from(
    { length: 33 },
    (_, index) => sized(`${index}.bin`, 1),
  ));

  assert.equal(count.code, "attachment_count_limit_exceeded");
  assert.equal(pathResolutions, 0);
  assert.deepEqual(invocations, []);
});

test("mixed attachment batches return no partial acceptance when path inspection fails", async () => {
  let pathlessReads = 0;
  const pathFile = { name: "local.txt", path: "/local.txt", size: 1, type: "text/plain" };
  const pathlessFile = {
    name: "paste.txt",
    size: 1,
    type: "text/plain",
    arrayBuffer: async () => { pathlessReads += 1; return Uint8Array.of(1).buffer; },
  };
  const failure = {
    status: "failed",
    code: "attachment_aggregate_size_limit_exceeded",
    message: "Selected attachments must total 256 MiB or less.",
  };
  const { bridge, invocations } = await loadPreload({
    getPathForFile: (file) => file.path ?? "",
    invokeResult: (channel) => channel === "attachment:inspect-batch" ? failure : undefined,
  });
  await Promise.resolve();
  invocations.length = 0;

  const result = await bridge.importTurnAttachments([pathFile, pathlessFile]);

  assert.equal(result, failure);
  assert.equal(pathlessReads, 0);
  assert.deepEqual(invocations.map(([channel]) => channel), ["attachment:inspect-batch"]);
});

test("preload subscriptions forward payloads and remove the exact registered listener", async () => {
  const { bridge, listeners, removed } = await loadPreload();

  for (const [path, channel] of subscriptionContracts) {
    const received = [];
    const unsubscribe = valueAtPath(bridge, path)((payload) => received.push(payload));
    const listener = listeners.get(channel);
    assert.equal(typeof listener, "function", path);
    listener({ sender: "untrusted-event-shape" }, { channel });
    assert.deepEqual(received, [{ channel }], path);
    unsubscribe();
    assert.deepEqual(removed.at(-1), [channel, listener], path);
  }
});
