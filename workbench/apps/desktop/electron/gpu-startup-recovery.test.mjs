import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  applyGpuStartupFallback,
  GPU_RECOVERY_TTL_MS,
  isGpuProcessCrash,
  recordGpuCrash,
} from "./gpu-startup-recovery.mjs";

async function temporaryRoot(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-gpu-recovery-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("records a GPU crash and disables acceleration on the next launch", async (context) => {
  const root = await temporaryRoot(context);
  assert.equal(recordGpuCrash({ userDataPath: root, now: () => 10_000 }), true);
  let disabled = 0;
  assert.equal(
    applyGpuStartupFallback({
      app: {
        disableHardwareAcceleration() {
          disabled += 1;
        },
      },
      userDataPath: root,
      now: () => 11_000,
    }),
    true,
  );
  assert.equal(disabled, 1);
  assert.equal(
    applyGpuStartupFallback({
      app: {
        disableHardwareAcceleration() {
          disabled += 1;
        },
      },
      userDataPath: root,
      now: () => 12_000,
    }),
    false,
  );
  assert.equal(disabled, 1);
});

test("ignores a crash marker after twenty-four hours", async (context) => {
  const root = await temporaryRoot(context);
  recordGpuCrash({ userDataPath: root, now: () => 10_000 });
  let disabled = 0;
  assert.equal(
    applyGpuStartupFallback({
      app: {
        disableHardwareAcceleration() {
          disabled += 1;
        },
      },
      userDataPath: root,
      now: () => 10_001 + GPU_RECOVERY_TTL_MS,
    }),
    false,
  );
  assert.equal(disabled, 0);
});

test("recognizes only actionable GPU process losses", () => {
  assert.equal(isGpuProcessCrash({ type: "GPU", reason: "crashed" }), true);
  assert.equal(isGpuProcessCrash({ type: "GPU", reason: "clean-exit" }), false);
  assert.equal(
    isGpuProcessCrash({ type: "Utility", reason: "crashed" }),
    false,
  );
});

test("refuses a symlinked marker", async (context) => {
  const root = await temporaryRoot(context);
  const outside = path.join(root, "outside.json");
  await writeFile(
    outside,
    JSON.stringify({ schemaVersion: 1, crashedAt: 10_000 }),
  );
  const controls = path.join(root, "startup-control", "gpu-recovery-v1");
  recordGpuCrash({ userDataPath: root, now: () => 1 });
  const [marker] = await readdir(controls);
  await rm(path.join(controls, marker));
  await symlink(outside, path.join(controls, marker));
  assert.equal(
    applyGpuStartupFallback({
      app: {
        disableHardwareAcceleration() {
          assert.fail("must not disable");
        },
      },
      userDataPath: root,
      now: () => 11_000,
    }),
    false,
  );
});
