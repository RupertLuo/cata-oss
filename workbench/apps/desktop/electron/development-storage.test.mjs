import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveDevelopmentStorage } from "./development-storage.mjs";
import { sourceRuntimeHome } from "../../../scripts/development/launch/source-runtime-home.mjs";
import {
  isolatedCodexHome,
  conversationWorkspaceRoot,
  pptProDataRoot,
} from "./local-backend-process.mjs";

function fixture(t) {
  const temp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "development-storage-")),
  );
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const worktreeRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const worktreeId = createHash("sha256")
    .update(realpathSync(worktreeRoot))
    .digest("hex")
    .slice(0, 16);
  const dataRoot = path.join(temp, "data");
  const root = path.join(dataRoot, "codex-home", "development", worktreeId);
  mkdirSync(root, { recursive: true });
  const bindingPath = path.join(root, "storage-v1.json");
  const runtimeExecutable = path.join(temp, "runtime");
  writeFileSync(runtimeExecutable, "runtime-one");
  return {
    temp,
    dataRoot,
    worktreeRoot,
    worktreeId,
    root,
    bindingPath,
    runtimeExecutable,
  };
}

test("Electron retains storage while prewarm stays isolated across rebuilds", async (t) => {
  const f = fixture(t);
  const first = resolveDevelopmentStorage(f);
  writeFileSync(path.join(first.home, "history-fixture"), "history");
  assert.notEqual(sourceRuntimeHome(f), first.home);
  writeFileSync(f.runtimeExecutable, "runtime-two");
  assert.notEqual(sourceRuntimeHome(f), first.home);
  for (const id of ["a".repeat(64), "b".repeat(64)]) {
    assert.equal(await isolatedCodexHome(f.dataRoot, id, true), first.home);
    assert.equal(
      await conversationWorkspaceRoot(f.dataRoot, id, true),
      first.workspaceRoot,
    );
    assert.equal(await pptProDataRoot(f.dataRoot, id, true), first.pptProRoot);
  }
  assert.equal(
    readFileSync(path.join(first.home, "history-fixture"), "utf8"),
    "history",
  );
  const other = path.join(f.temp, "another-worktree");
  mkdirSync(other);
  assert.notEqual(
    resolveDevelopmentStorage({ ...f, worktreeRoot: other }).home,
    first.home,
  );
});

test("legacy generations require an explicit binding and are retained in place", async (t) => {
  const f = fixture(t);
  const selected = "a".repeat(64),
    unselected = "b".repeat(64);
  for (const id of [selected, unselected]) {
    mkdirSync(path.join(f.root, id));
    writeFileSync(path.join(f.root, id, "history-fixture"), id);
  }
  assert.throws(() => resolveDevelopmentStorage(f), /explicit binding/);
  writeFileSync(
    f.bindingPath,
    JSON.stringify({
      schemaVersion: 1,
      worktreeId: f.worktreeId,
      legacyRuntimeContentId: selected,
    }),
  );
  const storage = resolveDevelopmentStorage(f);
  assert.equal(storage.home, path.join(f.root, selected));
  assert.equal(
    await isolatedCodexHome(f.dataRoot, unselected, true),
    storage.home,
  );
  assert.notEqual(sourceRuntimeHome(f), storage.home);
  assert.equal(
    readFileSync(path.join(f.root, unselected, "history-fixture"), "utf8"),
    unselected,
  );
  assert.match(storage.workspaceRoot, /cw-d[/\\][0-9a-z]{16}$/);
  assert.equal(
    path.basename(storage.workspaceRoot),
    path.basename(storage.pptProRoot),
  );
});

test("missing bound home never falls back to an empty database", (t) => {
  const f = fixture(t);
  const storage = resolveDevelopmentStorage(f);
  rmSync(storage.home, { recursive: true });
  assert.throws(() => resolveDevelopmentStorage(f), /unavailable/);
});

test("an existing fixed marker preserves history and rejects conflicting bindings", async (t) => {
  const f = fixture(t);
  const selected = "a".repeat(64);
  const home = path.join(f.root, selected);
  mkdirSync(home);
  writeFileSync(path.join(home, "history-fixture"), "old history");
  const markerPath = path.join(f.dataRoot, `.catalyst-development-data-${f.worktreeId}.json`);
  const marker = JSON.stringify({ schemaVersion: 1, worktreeId: f.worktreeId, runtimeContentId: selected });
  writeFileSync(markerPath, marker);
  const storage = resolveDevelopmentStorage(f);
  assert.equal(storage.home, home);
  assert.equal(await isolatedCodexHome(f.dataRoot, "b".repeat(64), true), home);
  // Independent legacy layout fixture: do not derive the expected value with the resolver.
  const repo = Buffer.from(realpathSync(f.worktreeRoot));
  const id = Buffer.from(selected);
  const size = (value) => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
  const digest = createHash("sha256").update(size(repo.length)).update(repo).update(size(id.length)).update(id).digest();
  const bits = [...digest.subarray(0, 10)].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  const environmentId = bits.match(/.{5}/gu).map((part) => "0123456789abcdefghjkmnpqrstvwxyz"[parseInt(part, 2)]).join("");
  assert.equal(storage.workspaceRoot, path.join(f.dataRoot, "cw-d", environmentId));
  assert.equal(storage.pptProRoot, path.join(f.dataRoot, "ppt-pro-d", environmentId));
  writeFileSync(f.bindingPath, JSON.stringify({ schemaVersion: 1, worktreeId: f.worktreeId, legacyRuntimeContentId: null }));
  assert.throws(() => resolveDevelopmentStorage(f), /Conflicting/);
  rmSync(f.bindingPath);
  rmSync(home, { recursive: true });
  assert.throws(() => resolveDevelopmentStorage(f), /unavailable/);
  assert.equal(readFileSync(markerPath, "utf8"), marker);
});

test("Electron storage consumers reject a symlink data root", async (t) => {
  const f = fixture(t);
  const link = path.join(f.temp, "linked-data");
  symlinkSync(f.dataRoot, link, "dir");
  for (const resolve of [isolatedCodexHome, conversationWorkspaceRoot, pptProDataRoot]) {
    await assert.rejects(resolve(link, "a".repeat(64), true), /symlink/);
  }
});

test("corrupt, future, foreign-worktree and escaping bindings fail closed", (t) => {
  const f = fixture(t);
  for (const value of [
    "{broken",
    JSON.stringify({
      schemaVersion: 2,
      worktreeId: f.worktreeId,
      legacyRuntimeContentId: null,
    }),
    JSON.stringify({
      schemaVersion: 1,
      worktreeId: "f".repeat(16),
      legacyRuntimeContentId: null,
    }),
    JSON.stringify({
      schemaVersion: 1,
      worktreeId: f.worktreeId,
      legacyRuntimeContentId: "../../outside",
    }),
  ]) {
    writeFileSync(f.bindingPath, value);
    assert.throws(() => resolveDevelopmentStorage(f));
  }
});

test("symlink bindings and homes cannot redirect development writes", (t) => {
  const f = fixture(t);
  const storage = resolveDevelopmentStorage(f);
  const outside = path.join(f.temp, "outside");
  mkdirSync(outside);
  rmSync(storage.home, { recursive: true });
  symlinkSync(outside, storage.home, "dir");
  assert.throws(() => resolveDevelopmentStorage(f), /symlink/);
  rmSync(f.bindingPath);
  const otherBinding = path.join(f.temp, "other.json");
  writeFileSync(otherBinding, "{}");
  symlinkSync(otherBinding, f.bindingPath);
  assert.throws(() => resolveDevelopmentStorage(f), /binding/);
});


test("explicit Runtime isolation retains only the matching worktree and Runtime generation", async (t) => {
  const f = fixture(t);
  const resolve = (runtimeContentId, worktreeRoot = f.worktreeRoot) => resolveDevelopmentStorage({ ...f, worktreeRoot, runtimeContentId, isolateRuntime: true });
  const first = resolve("a".repeat(64));
  writeFileSync(path.join(first.home, "marker"), "original");
  const second = resolve("b".repeat(64));
  assert.equal(first.home, path.join(f.root, "a".repeat(64)));
  assert.notEqual(first.home, second.home);
  assert.notEqual(first.workspaceRoot, second.workspaceRoot);
  assert.equal(resolve("a".repeat(64)).home, first.home);
  assert.equal(readFileSync(path.join(first.home, "marker"), "utf8"), "original");
  const other = path.join(f.temp, "other"); mkdirSync(other);
  assert.notEqual(resolve("a".repeat(64), other).home, first.home);
  assert.throws(() => resolve(undefined), /verified Runtime content ID/);
  assert.throws(() => resolve(".."), /verified Runtime content ID/);
  assert.throws(() => resolveDevelopmentStorage(f), /explicit binding/);
});
