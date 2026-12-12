import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  activeProductionDataRoots,
  resolveDevelopmentDataRoot,
} from "./development-data-root.mjs";

test("reuses a valid legacy default development root", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalyst-dev-root-legacy-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, "CatalystDevelopment");
  await mkdir(dataRoot);
  await writeFile(
    path.join(dataRoot, ".catalyst-data-root.json"),
    `${JSON.stringify({ schemaVersion: 1, app: "catalyst-workbench" })}\n`,
  );

  assert.equal(
    resolveDevelopmentDataRoot({
      defaultBase: dataRoot,
      worktreeRoot: root,
      productionRoots: [],
    }),
    dataRoot,
  );
});

test("treats CATALYST_DEV_DATA_ROOT as the final reusable root", async (context) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "catalyst-dev-root-explicit-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const configuredRoot = path.join(root, "configured");

  assert.equal(
    resolveDevelopmentDataRoot({
      configuredRoot,
      defaultBase: path.join(root, "default"),
      worktreeRoot: root,
      productionRoots: [],
    }),
    configuredRoot,
  );
});

test("keeps a fresh default root isolated by worktree", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalyst-dev-root-fresh-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const defaultBase = path.join(root, "default");
  const resolved = resolveDevelopmentDataRoot({
    defaultBase,
    worktreeRoot: root,
    productionRoots: [],
  });

  assert.match(
    path.relative(defaultBase, resolved),
    /^development[/\\][0-9a-f]{16}$/u,
  );
});

test("rejects development and production root overlap", async (context) => {
  const root = await mkdtemp(
    path.join(tmpdir(), "catalyst-dev-root-production-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const productionRoot = path.join(root, "production");

  assert.throws(
    () =>
      resolveDevelopmentDataRoot({
        configuredRoot: path.join(productionRoot, "development"),
        defaultBase: path.join(root, "default"),
        worktreeRoot: root,
        productionRoots: [productionRoot],
      }),
    /active production Catalyst data root/u,
  );
});

test("discovers the installed default root and its relocation pointer", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalyst-dev-root-pointer-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const appData = path.join(root, "app-data");
  const defaultProductionRoot = path.join(appData, "catalyst_agent");
  const relocatedRoot = path.join(root, "relocated-production");
  await mkdir(defaultProductionRoot, { recursive: true });
  await writeFile(
    path.join(defaultProductionRoot, "data-location.json"),
    `${JSON.stringify({ root: relocatedRoot })}\n`,
  );

  assert.deepEqual(
    activeProductionDataRoots({
      environment: { APPDATA: appData },
      home: root,
      platform: "win32",
    }),
    [defaultProductionRoot, relocatedRoot],
  );
});

test("Runtime generation roots isolate every store and satisfy the Electron worktree gate", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "catalyst-generation-root-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { resolveRuntimeGenerationDataRoot } = await import("./development-data-root.mjs");
  const { bindDevelopmentDataRoot } = await import("../../../apps/desktop/electron/e2e-data-root.mjs");
  const { resolveRunProfile } = await import("../../../apps/desktop/electron/run-profile.mjs");
  const worktree = path.join(root, "worktree"); const other = path.join(root, "other");
  await mkdir(worktree); await mkdir(other);
  const resolve = (id, worktreeRoot = worktree) => resolveRuntimeGenerationDataRoot({ dataRoot: path.join(root, "data"), worktreeRoot, runtimeContentId: id });
  const first = resolve("a".repeat(64));
  assert.notEqual(first, resolve("b".repeat(64)));
  assert.notEqual(first, resolve("a".repeat(64), other));
  assert.equal(first, resolve("a".repeat(64)));
  assert.throws(() => resolve("invalid"), /verified Runtime content ID/);
  const result = bindDevelopmentDataRoot({ runProfile: resolveRunProfile("development", { isPackaged: false }), environment: { CATALYST_DATA_ROOT: first }, repositoryRoot: worktree });
  assert.ok(result.root.endsWith(path.basename(first)));
});
