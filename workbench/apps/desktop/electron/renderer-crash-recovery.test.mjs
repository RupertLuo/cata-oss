import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  appendRendererCrashRecord,
  createRendererCrashRecovery,
  installRendererCrashRecovery,
  RENDERER_CRASH_LOG_MAX_BYTES,
  sendToLiveRenderer,
} from "./renderer-crash-recovery.mjs";

const record = {
  timestamp: "2026-08-07T00:00:00.000Z",
  reason: "crashed",
  exitCode: 9,
  appVersion: "0.1.28",
  platform: "win32",
  arch: "x64",
  action: "auto-reload",
};

async function withTempDirectory(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "catalyst-renderer-crash-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("appendRendererCrashRecord writes only the privacy-reviewed fields", async () => {
  await withTempDirectory(async (directory) => {
    await appendRendererCrashRecord({
      directory,
      record: {
        ...record,
        url: "https://private.example",
        cwd: "D:/private-workspace",
        stack: "private stack",
      },
    });
    const text = await readFile(
      path.join(directory, "renderer-crashes.jsonl"),
      "utf8",
    );
    assert.deepEqual(JSON.parse(text.trim()), record);
  });
});

test("appendRendererCrashRecord normalizes unreviewed scalar values", async () => {
  await withTempDirectory(async (directory) => {
    await appendRendererCrashRecord({
      directory,
      record: { ...record, exitCode: "secret", action: "private-action" },
    });
    const text = await readFile(
      path.join(directory, "renderer-crashes.jsonl"),
      "utf8",
    );
    assert.deepEqual(JSON.parse(text.trim()), {
      ...record,
      exitCode: 0,
      action: "ignored",
    });
  });
});

test("appendRendererCrashRecord rotates before the active file exceeds its cap", async () => {
  await withTempDirectory(async (directory) => {
    const active = path.join(directory, "renderer-crashes.jsonl");
    const previous = path.join(directory, "renderer-crashes.previous.jsonl");
    await writeFile(active, "x".repeat(512), "utf8");
    await writeFile(previous, "old", "utf8");

    await appendRendererCrashRecord({ directory, maxBytes: 600, record });

    assert.equal((await readFile(previous, "utf8")).length, 512);
    const activeLines = (await readFile(active, "utf8")).trim().split("\n");
    assert.deepEqual(JSON.parse(activeLines[0]), record);
    assert.deepEqual(
      (await readdir(directory)).sort(),
      ["renderer-crashes.jsonl", "renderer-crashes.previous.jsonl"],
    );
  });
});

test("the production diagnostic cap is exactly four MiB", () => {
  assert.equal(RENDERER_CRASH_LOG_MAX_BYTES, 4 * 1024 * 1024);
});

function recoveryHarness(overrides = {}) {
  let currentTime = 1_000_000;
  const calls = [];
  const records = [];
  const handle = createRendererCrashRecovery({
    appVersion: "0.1.28",
    arch: "x64",
    isShuttingDown: () => false,
    now: () => currentTime,
    platform: "win32",
    prompt: async () => "reload",
    quit: () => calls.push("quit"),
    reload: () => calls.push("reload"),
    report: () => calls.push("report"),
    writeRecord: async (value) => { records.push(value); },
    ...overrides,
  });
  return {
    calls,
    handle,
    records,
    setTime(value) { currentTime = value; },
  };
}

test("the first recoverable loss reloads once and records auto-reload", async () => {
  const harness = recoveryHarness();
  await harness.handle({ reason: "crashed", exitCode: 9 });
  assert.deepEqual(harness.calls, ["reload"]);
  assert.deepEqual(harness.records, [{
    ...record,
    timestamp: new Date(1_000_000).toISOString(),
  }]);
});

test("a second recoverable loss within 60 seconds prompts instead", async () => {
  const harness = recoveryHarness({
    prompt: async () => "quit",
  });
  await harness.handle({ reason: "oom", exitCode: 1 });
  harness.setTime(1_059_999);
  await harness.handle({ reason: "memory-eviction", exitCode: 2 });
  assert.deepEqual(harness.calls, ["reload", "quit"]);
  assert.deepEqual(
    harness.records.map((value) => value.action),
    ["auto-reload", "quit"],
  );
});

test("a recoverable loss after 60 seconds may auto-reload again", async () => {
  const harness = recoveryHarness();
  await harness.handle({ reason: "abnormal-exit", exitCode: 1 });
  harness.setTime(1_060_001);
  await harness.handle({ reason: "killed", exitCode: 2 });
  assert.deepEqual(harness.calls, ["reload", "reload"]);
  assert.deepEqual(
    harness.records.map((value) => value.action),
    ["auto-reload", "auto-reload"],
  );
});

for (const reason of ["launch-failed", "integrity-failure"]) {
  test(`${reason} prompts without an automatic reload`, async () => {
    const harness = recoveryHarness({ prompt: async () => "reload" });
    await harness.handle({ reason, exitCode: 7 });
    assert.deepEqual(harness.calls, ["reload"]);
    assert.equal(harness.records[0].action, "reload");
  });
}

test("shutdown teardown records ignored without recovery", async () => {
  const harness = recoveryHarness({ isShuttingDown: () => true });
  await harness.handle({ reason: "crashed", exitCode: 9 });
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.records[0].action, "ignored");
});

test("the native quit choice only invokes quit", async () => {
  const harness = recoveryHarness({ prompt: async () => "quit" });
  await harness.handle({ reason: "integrity-failure", exitCode: 3 });
  assert.deepEqual(harness.calls, ["quit"]);
  assert.equal(harness.records[0].action, "quit");
});

test("a diagnostic write failure does not prevent automatic reload", async () => {
  const harness = recoveryHarness({
    writeRecord: async () => { throw new Error("disk unavailable"); },
  });
  await harness.handle({ reason: "crashed", exitCode: 9 });
  assert.deepEqual(harness.calls, ["reload", "report"]);
});

test("an automatic reload failure falls back to the native dialog", async () => {
  const calls = [];
  const harness = recoveryHarness({
    prompt: async () => "reload",
    reload: () => {
      calls.push("reload");
      if (calls.length === 1) throw new Error("renderer unavailable");
    },
  });
  await harness.handle({ reason: "crashed", exitCode: 9 });
  assert.deepEqual(calls, ["reload", "reload"]);
  assert.equal(harness.records[0].action, "reload");
});

test("a dialog failure records prompt-failed without retrying", async () => {
  const harness = recoveryHarness({
    prompt: async () => { throw new Error("dialog unavailable"); },
  });
  await harness.handle({ reason: "launch-failed", exitCode: 7 });
  assert.deepEqual(harness.calls, ["report"]);
  assert.equal(harness.records[0].action, "prompt-failed");
});

test("unknown renderer exit reasons are recorded as ignored", async () => {
  const harness = recoveryHarness();
  await harness.handle({ reason: "future-electron-reason", exitCode: 5 });
  assert.deepEqual(harness.calls, []);
  assert.equal(harness.records[0].action, "ignored");
});

test("an unexpected clean exit follows the recoverable policy", async () => {
  const harness = recoveryHarness();
  await harness.handle({ reason: "clean-exit", exitCode: 0 });
  assert.deepEqual(harness.calls, ["reload"]);
  assert.equal(harness.records[0].action, "auto-reload");
});

test("a diagnostic write failure does not prevent an immediate prompt choice", async () => {
  const harness = recoveryHarness({
    prompt: async () => "reload",
    writeRecord: async () => { throw new Error("disk unavailable"); },
  });
  await harness.handle({ reason: "launch-failed", exitCode: 7 });
  assert.deepEqual(harness.calls, ["reload", "report"]);
});

test("installRendererCrashRecovery registers one persistent main-renderer listener", async () => {
  const contents = new EventEmitter();
  const detailsSeen = [];
  const handler = async (details) => { detailsSeen.push(details); };
  assert.equal(installRendererCrashRecovery(contents, handler), true);
  assert.equal(installRendererCrashRecovery(contents, handler), false);
  assert.equal(contents.listenerCount("render-process-gone"), 1);

  contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 9 });
  await Promise.resolve();
  assert.deepEqual(detailsSeen, [{ reason: "crashed", exitCode: 9 }]);
});

function rendererWindow({
  crashed = false,
  contentsDestroyed = false,
  send = () => undefined,
  windowDestroyed = false,
} = {}) {
  return {
    isDestroyed: () => windowDestroyed,
    webContents: {
      isCrashed: () => crashed,
      isDestroyed: () => contentsDestroyed,
      send,
    },
  };
}

test("sendToLiveRenderer rejects destroyed and crashed destinations", () => {
  assert.equal(
    sendToLiveRenderer(rendererWindow({ windowDestroyed: true }), "event", {}),
    false,
  );
  assert.equal(
    sendToLiveRenderer(rendererWindow({ contentsDestroyed: true }), "event", {}),
    false,
  );
  assert.equal(
    sendToLiveRenderer(rendererWindow({ crashed: true }), "event", {}),
    false,
  );
});

test("sendToLiveRenderer contains a send race without throwing", () => {
  const destination = rendererWindow({
    send: () => { throw new Error("Render frame was disposed"); },
  });
  assert.equal(sendToLiveRenderer(destination, "event", { value: 1 }), false);
});

test("sendToLiveRenderer sends exactly once to a live destination", () => {
  const sends = [];
  const destination = rendererWindow({
    send: (...args) => sends.push(args),
  });
  assert.equal(sendToLiveRenderer(destination, "event", { value: 1 }), true);
  assert.deepEqual(sends, [["event", { value: 1 }]]);
});
