import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  preflightResolvedDataRootInWorker,
  resolveDataRootInWorker,
} from "./data-root-preflight-client.mjs";

class FakeWorker extends EventEmitter {
  unref() {}
  terminate() {
    this.terminated = true;
    return Promise.resolve(0);
  }
}

test("data-root preflight returns the worker result", async () => {
  const worker = new FakeWorker();
  const result = preflightResolvedDataRootInWorker(
    { root: "/customer", source: "env" },
    { createWorker: () => worker, timeoutMs: 100 },
  );
  worker.emit("message", { ok: true, result: { diskSpace: "healthy" } });
  assert.deepEqual(await result, { diskSpace: "healthy" });
});

test("data-root resolution sends only the early appData and explicit root to the worker", async () => {
  const worker = new FakeWorker();
  let payload;
  const result = resolveDataRootInWorker(
    { appDataPath: "/profiles/customer", environmentDataRoot: "/external" },
    {
      createWorker: (value) => {
        payload = value;
        return worker;
      },
      timeoutMs: 100,
    },
  );
  worker.emit("message", {
    ok: true,
    result: { root: "/external", source: "env", warning: null },
  });

  assert.deepEqual(payload, {
    operation: "resolve",
    appDataPath: "/profiles/customer",
    environmentDataRoot: "/external",
  });
  assert.deepEqual(await result, {
    root: "/external",
    source: "env",
    warning: null,
  });
});

test("a blocked data-root preflight keeps its failure boundary alive until the deadline", async () => {
  const worker = new FakeWorker();
  await assert.rejects(
    preflightResolvedDataRootInWorker(
      { root: "/customer", source: "env" },
      { createWorker: () => worker, timeoutMs: 1 },
    ),
    (error) => error?.supportCode === "CAT-DATA-ROOT-PREFLIGHT-TIMEOUT",
  );
  assert.equal(worker.terminated, true);
});

test("a blocked data-root resolution has its own bounded support code", async () => {
  const worker = new FakeWorker();
  await assert.rejects(
    resolveDataRootInWorker(
      { appDataPath: "/profiles/customer" },
      { createWorker: () => worker, timeoutMs: 1 },
    ),
    (error) => error?.supportCode === "CAT-DATA-ROOT-RESOLUTION-TIMEOUT",
  );
  assert.equal(worker.terminated, true);
});

test("a worker that exits without a result fails immediately", async () => {
  const worker = new FakeWorker();
  const result = resolveDataRootInWorker(
    { appDataPath: "/profiles/customer" },
    { createWorker: () => worker, timeoutMs: 100 },
  );
  worker.emit("exit", 0);
  await assert.rejects(result, /resolution worker exited with code 0/u);
});

test("concurrent first-launch resolvers observe only a complete root marker", async (context) => {
  const appDataPath = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-data-root-worker-race-"),
  );
  context.after(() => rm(appDataPath, { force: true, recursive: true }));

  const resolutions = await Promise.all(
    Array.from({ length: 8 }, () => resolveDataRootInWorker({ appDataPath })),
  );

  assert.equal(resolutions.every(({ source }) => source === "default"), true);
  assert.deepEqual(
    JSON.parse(
      await readFile(
        path.join(appDataPath, "catalyst_agent", ".catalyst-data-root.json"),
        "utf8",
      ),
    ),
    { schemaVersion: 1, app: "catalyst-workbench" },
  );
});
