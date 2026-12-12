// Boundary: unit tests for storage-manager.mjs — scan, clean, and reveal logic.
// Uses real temp directories on disk so size calculation and deletion are tested end-to-end.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { scanStorage, cleanStorage, revealPath } from "./storage-manager.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-storage-test-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

/** Write `size` bytes to a file so its fs.stat().size is deterministic. */
async function writeBlob(filePath, size) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, Buffer.alloc(size, 0x41));
}

function buildCtx(dataRoot, overrides = {}) {
  return {
    dataRoot,
    homedir: os.homedir(),
    cachePath: null,
    session: null,
    runtimePreparationActive: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// scanStorage
// ---------------------------------------------------------------------------

test("scanStorage returns size > 0 for populated directories and 0 for missing ones", async (context) => {
  const root = await fixture(context);
  // Populate "Cache" (safe module: app-cache) and "logs" (safe module: logs).
  await writeBlob(path.join(root, "Cache", "data.bin"), 1024);
  await writeBlob(path.join(root, "logs", "error.log"), 512);
  const ctx = buildCtx(root);

  const result = await scanStorage(ctx);

  assert.equal(result.totalBytes > 0, true, "totalBytes should be positive");
  const appCache = result.modules.find((m) => m.id === "app-cache");
  assert.ok(appCache, "app-cache module exists");
  assert.equal(appCache.sizeBytes >= 1024, true, "app-cache should include Cache dir");

  const logs = result.modules.find((m) => m.id === "logs");
  assert.ok(logs, "logs module exists");
  assert.equal(logs.sizeBytes >= 512, true, "logs should include log file");

  // Empty module should report 0.
  const updateCache = result.modules.find((m) => m.id === "update-cache");
  assert.ok(updateCache, "update-cache module exists");
  assert.equal(updateCache.sizeBytes, 0, "no updater cache dir");
});

test("scanStorage fires onProgress for each module", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);
  const progressIds = [];

  await scanStorage(ctx, (mod) => progressIds.push(mod.id));

  const result = await scanStorage(ctx);
  assert.equal(progressIds.length, result.modules.length,
    "onProgress called once per module");
});

test("scanStorage includes all expected module IDs", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);
  const result = await scanStorage(ctx);

  const ids = result.modules.map((m) => m.id);
  for (const expected of [
    "app-cache", "logs", "update-cache",
    "browser-data", "voice-model",
    "conversations", "workspaces", "meetings", "transcriptions",
    "ppt-pro", "research", "transfer-station", "selected-channel",
  ]) {
    assert.ok(ids.includes(expected), `missing module: ${expected}`);
  }
});

test("scanStorage classifies modules with correct safety levels", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);
  const result = await scanStorage(ctx);
  const byId = new Map(result.modules.map((m) => [m.id, m]));

  assert.equal(byId.get("app-cache").safety, "safe");
  assert.equal(byId.get("logs").safety, "safe");
  assert.equal(byId.get("update-cache").safety, "safe");
  assert.equal(byId.get("browser-data").safety, "caution-restart");
  assert.equal(byId.get("voice-model").safety, "caution");
  assert.equal(byId.get("conversations").safety, "readonly");
  assert.equal(byId.get("workspaces").safety, "readonly");
});

test("scanStorage uses the resolved development roots for business data", async (context) => {
  const root = await fixture(context);
  const codexHome = path.join(root, "isolated-codex-home");
  const workspaceRoot = path.join(root, "cw-d", "environment");
  const pptRoot = path.join(root, "ppt-pro-d", "environment");
  await writeBlob(path.join(codexHome, "meetings", "meeting-v1.sqlite3"), 101);
  await writeBlob(path.join(codexHome, "state_5.sqlite"), 102);
  await writeBlob(path.join(workspaceRoot, "artifact.bin"), 103);
  await writeBlob(path.join(pptRoot, "deck.bin"), 104);

  const result = await scanStorage(buildCtx(root, {
    codexHome,
    domainDataRoot: codexHome,
    conversationWorkspaceRoot: workspaceRoot,
    pptProDataRoot: pptRoot,
  }));
  const byId = new Map(result.modules.map((module) => [module.id, module]));

  assert.equal(byId.get("meetings").sizeBytes >= 101, true);
  assert.equal(byId.get("conversations").sizeBytes >= 102, true);
  assert.equal(byId.get("workspaces").sizeBytes >= 103, true);
  assert.equal(byId.get("ppt-pro").sizeBytes >= 104, true);
});

// ---------------------------------------------------------------------------
// cleanStorage — the bug regression suite
// ---------------------------------------------------------------------------

test("cleanStorage reports freedBytes equal to pre-scan size, not post-clean size", async (context) => {
  // This is the exact regression that caused the "74 MB scanned, 5.9 MB freed" bug.
  // The session.clearCache() API empties the directory before safeRemove measures it.
  const root = await fixture(context);
  await writeBlob(path.join(root, "Cache", "http-cache.bin"), 50_000);
  await writeBlob(path.join(root, "Code Cache", "compiled.bin"), 20_000);
  await writeBlob(path.join(root, "GPUCache", "gpu.bin"), 5_000);

  // Mock session that empties Cache and Code Cache (simulates Chromium API behavior).
  const clearedBySession = [];
  const mockSession = {
    async clearCache() { clearedBySession.push("cache"); await rm(path.join(root, "Cache"), { recursive: true, force: true }); },
    async clearCodeCaches() { clearedBySession.push("codeCaches"); await rm(path.join(root, "Code Cache"), { recursive: true, force: true }); },
  };

  const ctx = buildCtx(root, { session: mockSession });
  const result = await cleanStorage(ctx, ["app-cache"]);

  assert.equal(result.errors.length, 0, "no errors");
  assert.equal(result.cleaned.length, 1);
  // The freed amount must reflect the ORIGINAL size, not the post-session-clear size.
  assert.equal(result.cleaned[0].freedBytes >= 75_000, true,
    `freedBytes (${result.cleaned[0].freedBytes}) should be >= 75000 (original size)`);
  // Session APIs were actually called.
  assert.deepEqual(clearedBySession, ["cache", "codeCaches"]);
  // Directories should be gone.
  assert.equal(existsSync(path.join(root, "GPUCache")), false, "GPUCache removed");
});

test("cleanStorage removes log directories and reports correct size", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "logs", "errors.ndjson"), 4_000);
  await writeBlob(path.join(root, "diagnostics", "events.ndjson"), 2_000);
  await writeBlob(path.join(root, "Crashpad", "dump.dmp"), 8_000);

  const ctx = buildCtx(root);
  const result = await cleanStorage(ctx, ["logs"]);

  assert.equal(result.errors.length, 0);
  assert.equal(result.cleaned.length, 1);
  assert.equal(result.cleaned[0].freedBytes >= 14_000, true,
    `freedBytes (${result.cleaned[0].freedBytes}) should be >= 14000`);
  assert.equal(existsSync(path.join(root, "logs")), false);
  assert.equal(existsSync(path.join(root, "diagnostics")), false);
  assert.equal(existsSync(path.join(root, "Crashpad")), false);
});

test("cleanStorage refuses to clean readonly modules", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "runtime", "agent-home", "state_5.sqlite"), 10_000);
  const ctx = buildCtx(root);

  const result = await cleanStorage(ctx, ["conversations"]);

  assert.equal(result.cleaned.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /not.*cleanable/i);
  // Data must still be there.
  assert.equal(existsSync(path.join(root, "runtime", "agent-home", "state_5.sqlite")), true);
});

test("retained recovery data can be revealed but cannot be cleaned", async (context) => {
  const root = await fixture(context);
  const retained = path.join(root, ".quarantined-data", "meeting-test", "old.sqlite3");
  await writeBlob(retained, 48);
  const ctx = buildCtx(root);
  assert.equal(revealPath(ctx, "retained-data"), path.join(root, ".quarantined-data"));
  const result = await cleanStorage(ctx, ["retained-data"]);
  assert.equal(result.cleaned.length, 0);
  assert.equal(result.errors.length, 1);
  assert.equal(existsSync(retained), true);
});

test("cleanStorage rejects unknown module IDs", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);

  const result = await cleanStorage(ctx, ["nonexistent-module"]);

  assert.equal(result.cleaned.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /not found/i);
});

test("cleanStorage blocks voice-model when runtime preparation is active", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root, { runtimePreparationActive: true });

  const result = await cleanStorage(ctx, ["voice-model"]);

  assert.equal(result.cleaned.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /使用中/);
});

test("cleanStorage marks caution-restart modules in pendingRestart", async (context) => {
  const root = await fixture(context);
  await mkdir(path.join(root, "Local Storage"), { recursive: true });
  const mockSession = {
    async clearStorageData() {},
  };
  const ctx = buildCtx(root, { session: mockSession });

  const result = await cleanStorage(ctx, ["browser-data"]);

  assert.ok(result.pendingRestart.includes("browser-data"));
});

test("cleanStorage handles multiple modules: one fail does not block others", async (context) => {
  const root = await fixture(context);
  await writeBlob(path.join(root, "logs", "error.log"), 1_000);
  const ctx = buildCtx(root);

  // "nonexistent" will error, "logs" should still succeed.
  const result = await cleanStorage(ctx, ["nonexistent", "logs"]);

  assert.equal(result.errors.length, 1, "one error for nonexistent");
  assert.equal(result.cleaned.length, 1, "logs still cleaned");
  assert.equal(result.cleaned[0].moduleId, "logs");
  assert.equal(result.cleaned[0].freedBytes >= 1_000, true);
});

test("cleanStorage on empty directories reports 0 freedBytes", async (context) => {
  const root = await fixture(context);
  // Don't create any cache dirs — everything is 0.
  const ctx = buildCtx(root);

  const result = await cleanStorage(ctx, ["app-cache"]);

  assert.equal(result.errors.length, 0);
  assert.equal(result.cleaned.length, 1);
  assert.equal(result.cleaned[0].freedBytes, 0);
});

// ---------------------------------------------------------------------------
// revealPath
// ---------------------------------------------------------------------------

test("revealPath returns first existing directory for a module", async (context) => {
  const root = await fixture(context);
  await mkdir(path.join(root, "cw"), { recursive: true });
  const ctx = buildCtx(root);

  const revealed = revealPath(ctx, "workspaces");
  assert.equal(revealed, path.join(root, "cw"));
});

test("revealPath returns null for a module with no existing directories", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);

  assert.equal(revealPath(ctx, "workspaces"), null);
});

test("revealPath returns null for unknown module ID", async (context) => {
  const root = await fixture(context);
  const ctx = buildCtx(root);

  assert.equal(revealPath(ctx, "does-not-exist"), null);
});
