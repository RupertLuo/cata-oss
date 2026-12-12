import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  inspectDataRootRelocationInWorker,
  processDataRootRelocationInWorker,
} from "./data-root-relocation-worker-client.mjs";

class FakeWorker extends EventEmitter {
  terminated = false;

  async terminate() {
    this.terminated = true;
    return 0;
  }
}

test("relocation result is returned only after the isolated worker stops", async () => {
  const worker = new FakeWorker();
  const pending = processDataRootRelocationInWorker(
    { activeRoot: "/source", controlRoot: "/control" },
    { createWorker: () => worker, timeoutMs: 1_000 },
  );

  worker.emit("message", { ok: true, result: { status: "activate" } });

  assert.deepEqual(await pending, { status: "activate" });
  assert.equal(worker.terminated, true);
});

test("relocation timeout terminates the writer before rejecting", async () => {
  const worker = new FakeWorker();
  const pending = processDataRootRelocationInWorker(
    { activeRoot: "/source", controlRoot: "/control" },
    { createWorker: () => worker, timeoutMs: 5 },
  );

  await assert.rejects(pending, {
    code: "data_root_relocation_timeout",
    supportCode: "CAT-DATA-ROOT-RELOCATION-TIMEOUT",
  });
  assert.equal(worker.terminated, true);
});

test("bounded inspection returns the authoritative control record", async () => {
  const worker = new FakeWorker();
  const pending = inspectDataRootRelocationInWorker("/control", {
    createWorker: () => worker,
    timeoutMs: 1_000,
  });
  const record = { status: "pending", transactionId: "transaction" };

  worker.emit("message", { ok: true, result: record });

  assert.deepEqual(await pending, record);
  assert.equal(worker.terminated, true);
});
