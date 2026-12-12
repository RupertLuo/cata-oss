import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createPendingDataRootRelocation,
  readDataRootRelocation,
} from "./data-root-relocation.mjs";
import { processNextStartDataRootRelocation } from "./data-root-relocation-startup.mjs";

const TRANSACTION_ID = "11111111-1111-4111-8111-111111111111";
const TARGET_FINGERPRINT = "a".repeat(64);

async function fixture(context) {
  const parent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "catalyst-relocation-startup-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const defaultRoot = path.join(root, "default");
  const customRoot = path.join(root, "custom");
  await Promise.all([mkdir(defaultRoot), mkdir(customRoot)]);
  const record = await createPendingDataRootRelocation(defaultRoot, {
    sourceRoot: defaultRoot,
    targetRoot: customRoot,
  }, {
    generateTransactionId: () => TRANSACTION_ID,
    now: () => new Date("2026-08-18T00:00:00.000Z"),
  });
  return { controlRoot: defaultRoot, customRoot, defaultRoot, record };
}

function completedResult() {
  return {
    status: "completed",
    manifest: {
      completeForRelocation: true,
      targetFingerprint: TARGET_FINGERPRINT,
    },
  };
}

test("executes a pending relocation only while the recorded source is active", async (context) => {
  const { controlRoot, customRoot, defaultRoot } = await fixture(context);
  const calls = [];

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async (source, target) => {
      calls.push({ source, target });
      return completedResult();
    },
  });

  assert.equal(outcome.status, "activate");
  assert.deepEqual(calls, [{ source: defaultRoot, target: customRoot }]);
  assert.equal((await readDataRootRelocation(controlRoot)).status, "succeeded");
});

test("keeps the source active and records incomplete execution as a recoverable failure", async (context) => {
  const { controlRoot, defaultRoot } = await fixture(context);

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => ({
      status: "incomplete-relocation",
      manifest: { completeForRelocation: false },
    }),
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "data_root_relocation_incomplete");
  const record = await readDataRootRelocation(controlRoot);
  assert.equal(record.status, "failed");
  assert.equal(record.failures.at(-1).code, "data_root_relocation_incomplete");
});

test("does not automatically retry a failed relocation", async (context) => {
  const { controlRoot, defaultRoot } = await fixture(context);
  await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => ({ status: "incomplete-relocation" }),
  });
  let calls = 0;

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => { calls += 1; },
  });

  assert.equal(outcome.status, "failed");
  assert.equal(calls, 0);
});

test("archives succeeded evidence only after the pointer resolves to the target", async (context) => {
  const { controlRoot, customRoot, defaultRoot } = await fixture(context);
  await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => completedResult(),
  });
  let calls = 0;

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: customRoot,
    controlRoot,
    executeRelocation: async () => { calls += 1; },
  });

  assert.equal(outcome.status, "confirmed");
  assert.equal(calls, 0);
  assert.equal(await readDataRootRelocation(controlRoot), null);
});

test("a succeeded copy requests activation again when the old pointer is still active", async (context) => {
  const { controlRoot, defaultRoot } = await fixture(context);
  await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => completedResult(),
  });

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => assert.fail("must not recopy a succeeded relocation"),
  });

  assert.equal(outcome.status, "activate");
});

test("an unexpected active root fails closed without executing the migration", async (context) => {
  const { controlRoot, record } = await fixture(context);
  let calls = 0;

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: path.dirname(record.sourceRoot),
    controlRoot,
    executeRelocation: async () => { calls += 1; },
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "data_root_relocation_source_mismatch");
  assert.equal(calls, 0);
});

test("revalidates the target directory identity after copy and before pointer activation", async (context) => {
  const { controlRoot, customRoot, defaultRoot } = await fixture(context);

  const outcome = await processNextStartDataRootRelocation({
    activeRoot: defaultRoot,
    controlRoot,
    executeRelocation: async () => {
      await rm(customRoot, { recursive: true, force: true });
      await mkdir(customRoot);
      return completedResult();
    },
  });

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.code, "data_root_relocation_endpoint_changed");
  assert.equal((await readDataRootRelocation(controlRoot)).status, "failed");
});
