import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertRunProfileDataRoot,
  bindDevelopmentDataRoot,
  E2E_ROOT_PROOF_FILE,
  preflightRunProfileDataRoot,
} from "./e2e-data-root.mjs";
import { resolveRunProfile } from "./run-profile.mjs";

const nonce = "12345678-1234-4123-8123-123456789abc";

test("ordinary development binds an isolated root for the current worktree", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "catalyst-dev-root-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const repositoryRoot = path.join(directory, "worktree");
  const appDataPath = path.join(directory, "app-data");
  await mkdir(repositoryRoot);
  await mkdir(appDataPath);
  const worktreeId = createHash("sha256")
    .update(await realpath(repositoryRoot))
    .digest("hex")
    .slice(0, 16);
  const environment = {
    CATALYST_DATA_ROOT: path.join(
      appDataPath,
      "CatalystDevelopment",
      "development",
      worktreeId,
    ),
  };

  const resolution = bindDevelopmentDataRoot({
    runProfile: resolveRunProfile("development", { isPackaged: false }),
    environment,
    repositoryRoot,
  });

  assert.equal(environment.CATALYST_DATA_ROOT, resolution.root);
  assert.match(
    resolution.root,
    /CatalystDevelopment[/\\]development[/\\][a-f0-9]{16}$/u,
  );
  assert.equal((await readdir(resolution.root)).length, 0);
});

test("ordinary development rejects an explicit shared or production-style root", async (context) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-dev-root-reject-"),
  );
  context.after(() => rm(directory, { recursive: true, force: true }));
  const repositoryRoot = path.join(directory, "worktree");
  const appDataPath = path.join(directory, "app-data");
  const customerRoot = path.join(directory, "catalyst_agent");
  await mkdir(repositoryRoot);
  await mkdir(appDataPath);
  await mkdir(customerRoot);

  assert.throws(
    () =>
      bindDevelopmentDataRoot({
        runProfile: resolveRunProfile("development", { isPackaged: false }),
        environment: { CATALYST_DATA_ROOT: customerRoot },
        repositoryRoot,
        appDataPath,
      }),
    /current worktree/u,
  );
  assert.deepEqual(await readdir(customerRoot), []);
});

test("ordinary development rejects a symlinked custom base before creating data", async (context) => {
  if (process.platform === "win32")
    return context.skip("symlink contract is covered on Unix");
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-dev-base-link-"),
  );
  context.after(() => rm(directory, { recursive: true, force: true }));
  const repositoryRoot = path.join(directory, "worktree");
  const targetBase = path.join(directory, "target-base");
  const linkedBase = path.join(directory, "linked-base");
  await mkdir(repositoryRoot);
  await mkdir(targetBase);
  await symlink(targetBase, linkedBase, "dir");
  const worktreeId = createHash("sha256")
    .update(await realpath(repositoryRoot))
    .digest("hex")
    .slice(0, 16);

  assert.throws(
    () =>
      bindDevelopmentDataRoot({
        runProfile: resolveRunProfile("development", { isPackaged: false }),
        environment: {
          CATALYST_DATA_ROOT: path.join(linkedBase, "development", worktreeId),
        },
        repositoryRoot,
      }),
    /symbolic link/u,
  );
  assert.deepEqual(await readdir(targetBase), []);
});

test("E2E requires an exact launcher-created temporary root proof", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "catalyst-e2e-root-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "data");
  await mkdir(root);
  const profile = resolveRunProfile("e2e", { isPackaged: false });
  const resolution = { root, source: "env", warning: null };
  assert.throws(
    () =>
      assertRunProfileDataRoot({
        runProfile: profile,
        resolution,
        environment: { CATALYST_E2E_DATA_ROOT_NONCE: nonce },
        repositoryRoot: directory,
      }),
    /proof/u,
  );
  await writeFile(
    path.join(root, E2E_ROOT_PROOF_FILE),
    `${JSON.stringify({
      schemaVersion: 1,
      purpose: "catalyst-e2e-temporary-data-root",
      nonce,
    })}\n`,
    { mode: 0o600 },
  );
  assert.equal(
    assertRunProfileDataRoot({
      runProfile: profile,
      resolution,
      environment: { CATALYST_E2E_DATA_ROOT_NONCE: nonce },
      repositoryRoot: directory,
    }),
    resolution,
  );
  assert.equal(
    preflightRunProfileDataRoot({
      runProfile: profile,
      environment: {
        CATALYST_DATA_ROOT: root,
        CATALYST_E2E_DATA_ROOT_NONCE: nonce,
      },
      repositoryRoot: directory,
    })?.root,
    root,
  );
  assert.throws(
    () =>
      assertRunProfileDataRoot({
        runProfile: profile,
        resolution,
        environment: {
          CATALYST_E2E_DATA_ROOT_NONCE: "00000000-0000-4000-8000-000000000000",
        },
        repositoryRoot: directory,
      }),
    /invalid/u,
  );
});

test("E2E rejects a symlinked temporary-root proof", async (context) => {
  if (process.platform === "win32")
    return context.skip("symlink contract is covered on Unix");
  const directory = await mkdtemp(path.join(os.tmpdir(), "catalyst-e2e-root-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "data");
  await mkdir(root);
  const target = path.join(directory, "proof.json");
  await writeFile(
    target,
    JSON.stringify({
      schemaVersion: 1,
      purpose: "catalyst-e2e-temporary-data-root",
      nonce,
    }),
  );
  await symlink(target, path.join(root, E2E_ROOT_PROOF_FILE));
  assert.throws(
    () =>
      assertRunProfileDataRoot({
        runProfile: resolveRunProfile("e2e", { isPackaged: false }),
        resolution: { root, source: "env", warning: null },
        environment: { CATALYST_E2E_DATA_ROOT_NONCE: nonce },
        repositoryRoot: directory,
      }),
    /invalid/u,
  );
});

test("E2E rejects a symlinked data root", async (context) => {
  if (process.platform === "win32")
    return context.skip("symlink contract is covered on Unix");
  const directory = await mkdtemp(path.join(os.tmpdir(), "catalyst-e2e-root-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const realRoot = path.join(directory, "real-data");
  const linkedRoot = path.join(directory, "linked-data");
  await mkdir(realRoot);
  await writeFile(
    path.join(realRoot, E2E_ROOT_PROOF_FILE),
    `${JSON.stringify({
      schemaVersion: 1,
      purpose: "catalyst-e2e-temporary-data-root",
      nonce,
    })}\n`,
  );
  await symlink(realRoot, linkedRoot);
  assert.throws(
    () =>
      assertRunProfileDataRoot({
        runProfile: resolveRunProfile("e2e", { isPackaged: false }),
        resolution: { root: linkedRoot, source: "env", warning: null },
        environment: { CATALYST_E2E_DATA_ROOT_NONCE: nonce },
        repositoryRoot: directory,
      }),
    /temporary/u,
  );
});

test("mock development only accepts the standard isolated launcher tree", async (context) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-mock-dev-root-"),
  );
  context.after(() => rm(directory, { recursive: true, force: true }));
  const worktreeId = createHash("sha256")
    .update(await realpath(directory))
    .digest("hex")
    .slice(0, 16);
  const isolated = path.join(
    directory,
    "target",
    "dev-user-data",
    "development",
    worktreeId,
    "mock-product-account",
  );
  const outside = path.join(directory, "customer-data");
  await mkdir(isolated, { recursive: true });
  await mkdir(outside);
  const profile = resolveRunProfile("development", {
    isPackaged: false,
    productAccountAuthority: "mock",
  });
  assert.doesNotThrow(() =>
    assertRunProfileDataRoot({
      runProfile: profile,
      resolution: { root: isolated, source: "env", warning: null },
      repositoryRoot: directory,
    }),
  );
  assert.throws(
    () =>
      assertRunProfileDataRoot({
        runProfile: profile,
        resolution: { root: outside, source: "env", warning: null },
        repositoryRoot: directory,
      }),
    /isolated/u,
  );
});

test("preflight rejects a production-like root before creating any marker or directory", async (context) => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-mock-preflight-"),
  );
  context.after(() => rm(directory, { recursive: true, force: true }));
  const productRoot = path.join(directory, "catalyst_agent");
  await mkdir(productRoot);
  const profile = resolveRunProfile("development", {
    isPackaged: false,
    productAccountAuthority: "mock",
  });

  assert.deepEqual(await readdir(productRoot), []);
  assert.throws(
    () =>
      preflightRunProfileDataRoot({
        runProfile: profile,
        environment: { CATALYST_DATA_ROOT: productRoot },
        repositoryRoot: directory,
      }),
    /isolated/u,
  );
  assert.deepEqual(await readdir(productRoot), []);
});

test("mock development rejects a symlink root before writing through it", async (context) => {
  if (process.platform === "win32")
    return context.skip("symlink contract is covered on Unix");
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-mock-preflight-"),
  );
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = path.join(
    directory,
    "target",
    "dev-user-data",
    "branch",
    "mock-product-account",
  );
  const linkedParent = path.join(
    directory,
    "target",
    "dev-user-data",
    "linked-branch",
  );
  const linkedRoot = path.join(linkedParent, "mock-product-account");
  await mkdir(target, { recursive: true });
  await mkdir(linkedParent, { recursive: true });
  await symlink(target, linkedRoot);
  const profile = resolveRunProfile("development", {
    isPackaged: false,
    productAccountAuthority: "mock",
  });

  assert.throws(
    () =>
      preflightRunProfileDataRoot({
        runProfile: profile,
        environment: { CATALYST_DATA_ROOT: linkedRoot },
        repositoryRoot: directory,
      }),
    /isolated/u,
  );
  assert.deepEqual(await readdir(target), []);
});
