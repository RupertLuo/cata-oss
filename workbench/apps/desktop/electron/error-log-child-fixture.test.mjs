// Specialized regression: an assertion failure still reaps a child before deleting its root.
// Trigger: error-log child/controller or Node test cleanup changes; known fixture leak.
// Fixture owner: this test owns an isolated nested Node test, child and temporary roots.
// Minimum entry: node --test apps/desktop/electron/error-log-child-fixture.test.mjs
// Does not prove production log rotation or arbitrary platform process-tree termination.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("failed log assertions reap the child before removing its temporary root", async (context) => {
  const probeRoot = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-log-cleanup-regression-"),
  );
  const stateFile = path.join(probeRoot, "state.json");
  let childReaped = false;
  context.after(async () => {
    // Keep this regression itself isolated even if the helper regresses.
    const state = await readFile(stateFile, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (state) {
      try {
        if (!childReaped) process.kill(state.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await rm(state.root, { recursive: true, force: true });
    }
    await rm(probeRoot, { recursive: true, force: true });
  });
  const script = path.join(probeRoot, "failure.test.mjs");
  const helperUrl = new URL(
    "./fixtures/error-log-child-controller.mjs",
    import.meta.url,
  ).href;
  await writeFile(
    script,
    `
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startLogChild } from ${JSON.stringify(helperUrl)};
test("intentional assertion failure", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-log-cleanup-child-"));
  const child = startLogChild(context, ["stale-lock", root]);
  context.after(async () => {
    await writeFile(${JSON.stringify(stateFile)}, JSON.stringify({
      root, pid: child.child.pid,
      reapedBeforeRootRemoval: child.child.exitCode !== null || child.child.signalCode !== null,
    }));
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(${JSON.stringify(stateFile)}, JSON.stringify({ root, pid: child.child.pid }));
  assert.deepEqual(await child.firstMessage, { status: "lock-acquired" });
  assert.fail("EXPECTED_FIXTURE_ASSERTION_FAILURE");
});
`,
  );
  // Start an independent runner; inherited Node test context skips nested discovery.
  const childEnvironment = { ...process.env };
  delete childEnvironment.NODE_TEST_CONTEXT;
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      ["--test", "--test-reporter=tap", script],
      {
        timeout: 12_000,
        env: childEnvironment,
      },
    ),
    (error) => {
      assert.equal(error.code, 1, error.stdout || error.message);
      assert.match(error.stdout, /EXPECTED_FIXTURE_ASSERTION_FAILURE/u);
      assert.match(error.stdout, /# tests 1\r?\n/u);
      assert.match(error.stdout, /# fail 1\r?\n/u);
      return true;
    },
  );
  const { root, pid, reapedBeforeRootRemoval } = JSON.parse(
    await readFile(stateFile, "utf8"),
  );
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  childReaped = true;
  assert.equal(reapedBeforeRootRemoval, true);
  await assert.rejects(access(root), { code: "ENOENT" });
});
