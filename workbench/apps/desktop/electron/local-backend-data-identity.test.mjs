import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  conversationWorkspaceRoot,
  isolatedCodexHome,
  pptProDataRoot,
  resolveDevelopmentDataIdentity,
} from "./local-backend-data-paths.mjs";

// Core persistence regressions use owned temporary roots. Run this exact file after data-path changes.
// Does not prove account authorization, database schema compatibility, or native instance locking.
import { sourceRuntimeHome } from "../../../scripts/development/launch/source-runtime-home.mjs";

const FIRST_RUNTIME = "a".repeat(64);
const NEXT_RUNTIME = "b".repeat(64);
const worktreeId = createHash("sha256")
  .update(await realpath(fileURLToPath(new URL("../../../", import.meta.url))))
  .digest("hex")
  .slice(0, 16);
const markerName = `.catalyst-development-data-${worktreeId}.json`;

async function fixture(context) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "catalyst-data-identity-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function roots(root, runtime, development = true) {
  return Promise.all([
    isolatedCodexHome(root, runtime, development),
    conversationWorkspaceRoot(root, runtime, development),
    pptProDataRoot(root, runtime, development),
  ]);
}

test("development data roots retain their first identity across Runtime rebuilds", async (context) => {
  const root = await fixture(context);
  const before = await roots(root, FIRST_RUNTIME);
  await writeFile(path.join(before[0], "synthetic-history.txt"), "existing history");
  const bindingPath = path.join(root, "codex-home", "development", worktreeId, "storage-v1.json");
  const marker = await readFile(bindingPath, "utf8");
  assert.deepEqual(await roots(root, NEXT_RUNTIME), before);
  assert.equal(await readFile(path.join(before[0], "synthetic-history.txt"), "utf8"), "existing history");
  assert.equal(await readFile(bindingPath, "utf8"), marker);
  assert.equal(path.basename(before[0]), "agent-home");
});

test("a different development root starts with its own identity", async (context) => {
  const parent = await fixture(context);
  const first = path.join(parent, "first");
  const fresh = path.join(parent, "fresh");
  await resolveDevelopmentDataIdentity(first, FIRST_RUNTIME);
  await mkdir(path.join(first, "codex-home", "development", worktreeId, FIRST_RUNTIME), { recursive: true });
  const freshRoots = await roots(fresh, NEXT_RUNTIME);
  assert.equal(path.basename(freshRoots[0]), "agent-home");
  assert.equal(await resolveDevelopmentDataIdentity(first, NEXT_RUNTIME), FIRST_RUNTIME);
  assert.notEqual((await roots(first, NEXT_RUNTIME))[1], freshRoots[1]);
});

test("unmarked existing history refuses a new Runtime identity until the existing home is explicitly selected", async (context) => {
  const root = await fixture(context);
  const oldHome = path.join(root, "codex-home", "development", worktreeId, FIRST_RUNTIME);
  await mkdir(oldHome, { recursive: true });
  await writeFile(path.join(oldHome, "synthetic-history.txt"), "preserved history");
  const runtimeExecutable = path.join(root, "synthetic-runtime");
  await writeFile(runtimeExecutable, "synthetic build B");
  const actualHash = createHash("sha256").update("synthetic build B").digest("hex");
  sourceRuntimeHome({ dataRoot: root, worktreeRoot: fileURLToPath(new URL("../../../", import.meta.url)), runtimeExecutable });
  await assert.rejects(resolveDevelopmentDataIdentity(root, actualHash), /explicitly selected existing Runtime identity/);
  assert.deepEqual(await readdir(path.dirname(oldHome)), [FIRST_RUNTIME]);
  assert.ok(!(await readdir(root)).includes(markerName));
  assert.equal(await resolveDevelopmentDataIdentity(root, FIRST_RUNTIME), FIRST_RUNTIME);
  assert.equal(await isolatedCodexHome(root, NEXT_RUNTIME, true), oldHome);
  assert.equal(await readFile(path.join(oldHome, "synthetic-history.txt"), "utf8"), "preserved history");
});

test("an unmarked non-directory history entry is never treated as a fresh root", async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root, "codex-home"), "unexpected file");
  await assert.rejects(resolveDevelopmentDataIdentity(root, FIRST_RUNTIME), /directory is unsafe/);
  assert.ok(!(await readdir(root)).includes(markerName));
});

test("an unmarked selected history symlink cannot establish the data identity", async (context) => {
  const root = await fixture(context);
  const directory = path.join(root, "codex-home", "development", worktreeId);
  const target = path.join(root, "unrelated-history");
  await mkdir(directory, { recursive: true });
  await mkdir(target);
  try {
    await symlink(target, path.join(directory, FIRST_RUNTIME), "dir");
  } catch (error) {
    if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
    context.skip("Windows symlink creation requires privileges on this runner.");
    return;
  }
  await assert.rejects(resolveDevelopmentDataIdentity(root, FIRST_RUNTIME), /identity is unsafe/);
  assert.ok(!(await readdir(root)).includes(markerName));
  assert.deepEqual(await readdir(target), []);
});

test("concurrent initializers publish one complete development identity without overwriting it", async (context) => {
  const root = await fixture(context);
  const identities = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    resolveDevelopmentDataIdentity(root, index % 2 === 0 ? FIRST_RUNTIME : NEXT_RUNTIME),
  ));
  assert.equal(new Set(identities).size, 1);
  assert.equal(JSON.parse(await readFile(path.join(root, markerName), "utf8")).runtimeContentId, identities[0]);
  assert.deepEqual(await readdir(root), [markerName]);
});

for (const [label, content] of [
  ["malformed JSON", "{"],
  ["future schema", JSON.stringify({ schemaVersion: 2, worktreeId, runtimeContentId: FIRST_RUNTIME })],
  ["foreign worktree", JSON.stringify({ schemaVersion: 1, worktreeId: "0".repeat(16), runtimeContentId: FIRST_RUNTIME })],
  ["invalid identity", JSON.stringify({ schemaVersion: 1, worktreeId, runtimeContentId: "../escape" })],
  ["unknown field", JSON.stringify({ schemaVersion: 1, worktreeId, runtimeContentId: FIRST_RUNTIME, extra: true })],
]) {
  test(`development data identity rejects ${label} without replacing its marker`, async (context) => {
    const root = await fixture(context);
    await writeFile(path.join(root, markerName), content);
    await assert.rejects(resolveDevelopmentDataIdentity(root, NEXT_RUNTIME), /marker is invalid/);
    assert.equal(await readFile(path.join(root, markerName), "utf8"), content);
    assert.deepEqual(await readdir(root), [markerName]);
  });
}

test("development data identity rejects a marker symlink without touching its target", async (context) => {
  const root = await fixture(context);
  const target = path.join(root, "unrelated.json");
  const content = JSON.stringify({ schemaVersion: 1, worktreeId, runtimeContentId: FIRST_RUNTIME });
  await writeFile(target, content);
  try {
    await symlink(target, path.join(root, markerName));
  } catch (error) {
    if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
    context.skip("Windows symlink creation requires privileges on this runner.");
    return;
  }
  await assert.rejects(resolveDevelopmentDataIdentity(root, NEXT_RUNTIME), /marker is unsafe/);
  assert.equal(await readFile(target, "utf8"), content);
});

test("development data identity rejects a directory in place of its marker", async (context) => {
  const root = await fixture(context);
  await mkdir(path.join(root, markerName));
  await assert.rejects(resolveDevelopmentDataIdentity(root, FIRST_RUNTIME), /marker is unsafe/);
});

test("production keeps its stable paths without creating a development identity marker", async (context) => {
  const root = await fixture(context);
  const expected = [
    path.join(root, "runtime", "agent-home"),
    path.join(root, "cw"),
    path.join(root, "ppt-pro-v1"),
  ];
  assert.deepEqual(await roots(root, FIRST_RUNTIME, false), expected);
  assert.deepEqual(await roots(root, NEXT_RUNTIME, false), expected);
  assert.ok(!(await readdir(root)).includes(markerName));
});
