import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DATA_ROOT_RELOCATION_CONTROL_FILE,
  archiveTerminalDataRootRelocation,
  createPendingDataRootRelocation,
  markDataRootRelocationFailed,
  markDataRootRelocationSucceeded,
  readDataRootRelocation,
  retryDataRootRelocation,
  isDataRootRelocationControlFileName,
  validateDataRootRelocationEndpoints,
} from "./data-root-relocation.mjs";

const TRANSACTION_ID = "11111111-1111-4111-8111-111111111111";
const CREATED_AT = new Date("2026-08-18T00:00:00.000Z");
const FAILED_AT = new Date("2026-08-18T00:01:00.000Z");
const RETRIED_AT = new Date("2026-08-18T00:02:00.000Z");
const COMPLETED_AT = new Date("2026-08-18T00:03:00.000Z");
const TARGET_FINGERPRINT = "a".repeat(64);

test("recognizes only bounded active and terminal control filenames", () => {
  assert.equal(isDataRootRelocationControlFileName(DATA_ROOT_RELOCATION_CONTROL_FILE), true);
  assert.equal(isDataRootRelocationControlFileName(
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.failed.json`,
  ), true);
  assert.equal(isDataRootRelocationControlFileName(
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.succeeded.json`,
  ), true);
  assert.equal(isDataRootRelocationControlFileName(
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.../../outside.failed.json`,
  ), false);
  assert.equal(isDataRootRelocationControlFileName(
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.pending.json`,
  ), false);
});

async function fixture(context) {
  const temporaryParent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temporaryParent, "catalyst-relocation-control-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const controlRoot = path.join(root, "control");
  const sourceRoot = path.join(root, "source");
  const targetRoot = path.join(root, "target");
  await Promise.all([
    mkdir(controlRoot),
    mkdir(sourceRoot),
    mkdir(targetRoot),
  ]);
  return { controlRoot, root, sourceRoot, targetRoot };
}

const createOptions = {
  generateTransactionId: () => TRANSACTION_ID,
  now: () => CREATED_AT,
};

test("persists one canonical pending relocation intent in the stable control root", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);

  const created = await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  const loaded = await readDataRootRelocation(controlRoot);

  assert.deepEqual(loaded, created);
  assert.equal(loaded.status, "pending");
  assert.equal(loaded.transactionId, TRANSACTION_ID);
  assert.equal(loaded.sourceRoot, await realpath(sourceRoot));
  assert.equal(loaded.targetRoot, await realpath(targetRoot));
  assert.equal(loaded.createdAt, CREATED_AT.toISOString());
  assert.deepEqual(loaded.failures, []);
  assert.equal(loaded.success, null);
  if (process.platform !== "win32") {
    const metadata = await lstat(path.join(controlRoot, DATA_ROOT_RELOCATION_CONTROL_FILE));
    assert.equal(metadata.mode & 0o777, 0o600);
  }
});

test("refuses relative, same, and nested relocation paths", async (context) => {
  const { controlRoot, root, sourceRoot, targetRoot } = await fixture(context);
  await assert.rejects(
    createPendingDataRootRelocation(
      controlRoot,
      { sourceRoot: "relative", targetRoot },
      createOptions,
    ),
    { code: "DATA_ROOT_RELOCATION_INVALID_PATH" },
  );
  await assert.rejects(
    createPendingDataRootRelocation(
      controlRoot,
      { sourceRoot, targetRoot: sourceRoot },
      createOptions,
    ),
    { code: "DATA_ROOT_RELOCATION_SAME_PATH" },
  );
  const nested = path.join(sourceRoot, "nested");
  await mkdir(nested);
  await assert.rejects(
    createPendingDataRootRelocation(
      controlRoot,
      { sourceRoot, targetRoot: nested },
      createOptions,
    ),
    { code: "DATA_ROOT_RELOCATION_NESTED_PATH" },
  );
  assert.equal(
    await readDataRootRelocation(controlRoot),
    null,
    `invalid requests must not create control state under ${root}`,
  );
});

test("rejects symbolic-link control roots and relocation endpoints", async (context) => {
  const { controlRoot, root, sourceRoot, targetRoot } = await fixture(context);
  const controlAlias = path.join(root, "control-alias");
  const sourceAlias = path.join(root, "source-alias");
  await symlink(controlRoot, controlAlias, "dir");
  await symlink(sourceRoot, sourceAlias, "dir");

  await assert.rejects(
    createPendingDataRootRelocation(
      controlAlias,
      { sourceRoot, targetRoot },
      createOptions,
    ),
    { code: "DATA_ROOT_RELOCATION_SYMLINK" },
  );
  await assert.rejects(
    createPendingDataRootRelocation(
      controlRoot,
      { sourceRoot: sourceAlias, targetRoot },
      createOptions,
    ),
    { code: "DATA_ROOT_RELOCATION_SYMLINK" },
  );
});

test("publishes a relocation intent once without overwriting an existing transaction", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  const first = await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );

  await assert.rejects(
    createPendingDataRootRelocation(
      controlRoot,
      { sourceRoot, targetRoot },
      { ...createOptions, generateTransactionId: () => "22222222-2222-4222-8222-222222222222" },
    ),
    { code: "DATA_ROOT_RELOCATION_CONTROL_EXISTS" },
  );
  assert.deepEqual(await readDataRootRelocation(controlRoot), first);
});

test("rejects a modified control payload and a symbolic-link control file", async (context) => {
  const { controlRoot, root, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  const file = path.join(controlRoot, DATA_ROOT_RELOCATION_CONTROL_FILE);
  const envelope = JSON.parse(await readFile(file, "utf8"));
  envelope.payload.status = "succeeded";
  await writeFile(file, `${JSON.stringify(envelope)}\n`);

  await assert.rejects(
    readDataRootRelocation(controlRoot),
    { code: "DATA_ROOT_RELOCATION_CONTROL_TAMPERED" },
  );

  await rm(file);
  const victim = path.join(root, "victim.json");
  await writeFile(victim, "{}\n");
  await symlink(victim, file);
  await assert.rejects(
    readDataRootRelocation(controlRoot),
    { code: "DATA_ROOT_RELOCATION_CONTROL_TAMPERED" },
  );
});

test("marks failure without changing the data-location pointer and preserves evidence for retry", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  const pointer = path.join(controlRoot, "data-location.json");
  const pointerBytes = '{"root":"keep-existing-pointer"}\n';
  await writeFile(pointer, pointerBytes);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );

  const failed = await markDataRootRelocationFailed(
    controlRoot,
    TRANSACTION_ID,
    { code: "data_root_snapshot_failed" },
    { now: () => FAILED_AT },
  );

  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.failures, [{
    code: "data_root_snapshot_failed",
    occurredAt: FAILED_AT.toISOString(),
  }]);
  assert.equal(await readFile(pointer, "utf8"), pointerBytes);

  const retried = await retryDataRootRelocation(
    controlRoot,
    TRANSACTION_ID,
    { now: () => RETRIED_AT },
  );
  assert.equal(retried.status, "pending");
  assert.deepEqual(retried.failures, failed.failures);
  assert.equal(await readFile(pointer, "utf8"), pointerBytes);
});

test("records a successful target proof without exposing arbitrary result data", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );

  const succeeded = await markDataRootRelocationSucceeded(
    controlRoot,
    TRANSACTION_ID,
    { targetFingerprint: TARGET_FINGERPRINT },
    { now: () => COMPLETED_AT },
  );

  assert.equal(succeeded.status, "succeeded");
  assert.deepEqual(succeeded.success, {
    completedAt: COMPLETED_AT.toISOString(),
    targetFingerprint: TARGET_FINGERPRINT,
  });
  await assert.rejects(
    retryDataRootRelocation(controlRoot, TRANSACTION_ID),
    { code: "DATA_ROOT_RELOCATION_INVALID_STATE" },
  );
});

test("revalidates recorded endpoints immediately before a pending relocation executes", async (context) => {
  const { controlRoot, root, sourceRoot, targetRoot } = await fixture(context);
  const record = await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  assert.deepEqual(await validateDataRootRelocationEndpoints(record), record);

  await rm(targetRoot, { recursive: true });
  const replacement = path.join(root, "replacement");
  await mkdir(replacement);
  await symlink(replacement, targetRoot, "dir");
  await assert.rejects(
    validateDataRootRelocationEndpoints(record),
    { code: "DATA_ROOT_RELOCATION_SYMLINK" },
  );
});

test("rejects a regular endpoint replaced at the same path before execution", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  const record = await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );

  await rm(targetRoot, { recursive: true });
  await mkdir(targetRoot);

  await assert.rejects(
    validateDataRootRelocationEndpoints(record),
    { code: "DATA_ROOT_RELOCATION_ENDPOINT_CHANGED" },
  );
});

test("failure settlement rejects raw messages and a foreign transaction", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );

  await assert.rejects(
    markDataRootRelocationFailed(
      controlRoot,
      TRANSACTION_ID,
      { code: "data_root_snapshot_failed", message: "must not be persisted" },
    ),
    { code: "DATA_ROOT_RELOCATION_INVALID_FAILURE" },
  );
  await assert.rejects(
    markDataRootRelocationFailed(
      controlRoot,
      "22222222-2222-4222-8222-222222222222",
      { code: "data_root_snapshot_failed" },
    ),
    { code: "DATA_ROOT_RELOCATION_TRANSACTION_MISMATCH" },
  );
  assert.equal((await readDataRootRelocation(controlRoot)).status, "pending");
});

test("strictly rejects unknown fields even when an envelope digest is recomputed", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  const file = path.join(controlRoot, DATA_ROOT_RELOCATION_CONTROL_FILE);
  const envelope = JSON.parse(await readFile(file, "utf8"));
  envelope.payload.secret = "must-not-be-accepted";
  envelope.sha256 = createHash("sha256")
    .update(JSON.stringify(envelope.payload))
    .digest("hex");
  await writeFile(file, `${JSON.stringify(envelope)}\n`);

  await assert.rejects(
    readDataRootRelocation(controlRoot),
    { code: "DATA_ROOT_RELOCATION_CONTROL_TAMPERED" },
  );
});

test("archives only terminal evidence and allows a later relocation transaction", async (context) => {
  const { controlRoot, root, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  await assert.rejects(
    archiveTerminalDataRootRelocation(controlRoot, TRANSACTION_ID),
    { code: "DATA_ROOT_RELOCATION_INVALID_STATE" },
  );

  await markDataRootRelocationSucceeded(
    controlRoot,
    TRANSACTION_ID,
    { targetFingerprint: TARGET_FINGERPRINT },
    { now: () => COMPLETED_AT },
  );
  const archived = await archiveTerminalDataRootRelocation(controlRoot, TRANSACTION_ID);
  assert.equal(
    archived.archiveFile,
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.succeeded.json`,
  );
  assert.equal(await readDataRootRelocation(controlRoot), null);
  assert.equal(
    JSON.parse(await readFile(path.join(controlRoot, archived.archiveFile), "utf8"))
      .payload.transactionId,
    TRANSACTION_ID,
  );

  const secondTarget = path.join(root, "second-target");
  await mkdir(secondTarget);
  const second = await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot: targetRoot, targetRoot: secondTarget },
    {
      generateTransactionId: () => "22222222-2222-4222-8222-222222222222",
      now: () => new Date("2026-08-18T00:04:00.000Z"),
    },
  );
  assert.equal(second.status, "pending");
  assert.equal(second.sourceRoot, targetRoot);
});

test("terminal archiving requires the owning transaction and never overwrites history", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  await markDataRootRelocationFailed(
    controlRoot,
    TRANSACTION_ID,
    { code: "data_root_snapshot_failed" },
    { now: () => FAILED_AT },
  );
  await assert.rejects(
    archiveTerminalDataRootRelocation(
      controlRoot,
      "22222222-2222-4222-8222-222222222222",
    ),
    { code: "DATA_ROOT_RELOCATION_TRANSACTION_MISMATCH" },
  );

  const archive = path.join(
    controlRoot,
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.failed.json`,
  );
  await writeFile(archive, "unrelated evidence\n");
  await assert.rejects(
    archiveTerminalDataRootRelocation(controlRoot, TRANSACTION_ID),
    { code: "DATA_ROOT_RELOCATION_HISTORY_CONFLICT" },
  );
  assert.equal((await readDataRootRelocation(controlRoot)).status, "failed");
  assert.equal(await readFile(archive, "utf8"), "unrelated evidence\n");
});

test("finishes an interrupted terminal archive when both names still own the same inode", async (context) => {
  const { controlRoot, sourceRoot, targetRoot } = await fixture(context);
  await createPendingDataRootRelocation(
    controlRoot,
    { sourceRoot, targetRoot },
    createOptions,
  );
  await markDataRootRelocationFailed(
    controlRoot,
    TRANSACTION_ID,
    { code: "data_root_snapshot_failed" },
    { now: () => FAILED_AT },
  );
  const active = path.join(controlRoot, DATA_ROOT_RELOCATION_CONTROL_FILE);
  const archive = path.join(
    controlRoot,
    `${DATA_ROOT_RELOCATION_CONTROL_FILE}.${TRANSACTION_ID}.failed.json`,
  );
  await link(active, archive);

  const outcome = await archiveTerminalDataRootRelocation(controlRoot, TRANSACTION_ID);

  assert.equal(outcome.archiveFile, path.basename(archive));
  assert.equal(await readDataRootRelocation(controlRoot), null);
  assert.equal(JSON.parse(await readFile(archive, "utf8")).payload.status, "failed");
});

test("supports the stable default control root as either relocation source or target", async (context) => {
  const temporaryParent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temporaryParent, "catalyst-relocation-roundtrip-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const defaultRoot = path.join(root, "default");
  const customRoot = path.join(root, "custom");
  await Promise.all([mkdir(defaultRoot), mkdir(customRoot)]);

  await createPendingDataRootRelocation(
    defaultRoot,
    { sourceRoot: defaultRoot, targetRoot: customRoot },
    createOptions,
  );
  await markDataRootRelocationSucceeded(
    defaultRoot,
    TRANSACTION_ID,
    { targetFingerprint: TARGET_FINGERPRINT },
    { now: () => COMPLETED_AT },
  );
  await archiveTerminalDataRootRelocation(defaultRoot, TRANSACTION_ID);

  const returning = await createPendingDataRootRelocation(
    defaultRoot,
    { sourceRoot: customRoot, targetRoot: defaultRoot },
    {
      generateTransactionId: () => "22222222-2222-4222-8222-222222222222",
      now: () => new Date("2026-08-18T00:04:00.000Z"),
    },
  );
  assert.equal(returning.sourceRoot, customRoot);
  assert.equal(returning.targetRoot, defaultRoot);
});
