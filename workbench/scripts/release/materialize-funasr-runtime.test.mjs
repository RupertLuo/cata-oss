import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { materializeLockedFunAsrRuntime } from "./materialize-funasr-runtime.mjs";

test("passes the pinned lock and separate cache/output roots to FunASR materialization", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-funasr-wrapper-"));
  try {
    const lockPath = path.join(root, "lock.json");
    await writeFile(lockPath, JSON.stringify({ schemaVersion: 3, marker: "locked" }));
    const calls = [];
    const result = await materializeLockedFunAsrRuntime({
      platform: "darwin-arm64",
      output: path.join(root, "output"),
      cacheRoot: path.join(root, "cache"),
      token: "token",
      lockPath,
      materialize: async (options) => {
        calls.push(options);
        return { contentId: "1".repeat(64), root: path.join(root, "output", "content") };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].lock.marker, "locked");
    assert.equal(calls[0].platform, "darwin-arm64");
    assert.equal(calls[0].token, "token");
    assert.equal(result.contentId, "1".repeat(64));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
