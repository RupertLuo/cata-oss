import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activateElectronVendor } from "./electron-vendor-activation.mjs";

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-vendor-activation-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const incoming = path.join(root, "incoming");
  const destination = path.join(root, "vendor", "active");
  await mkdir(incoming, { recursive: true });
  await writeFile(path.join(incoming, "identity"), "new");
  return { root, incoming, destination };
}

test("vendor activation installs a new tree and removes the previous tree", async (context) => {
  const { incoming, destination } = await fixture(context);
  await mkdir(destination, { recursive: true });
  await writeFile(path.join(destination, "identity"), "old");

  await activateElectronVendor(incoming, destination, { processId: 42 });

  assert.equal(await readFile(path.join(destination, "identity"), "utf8"), "new");
  await assert.rejects(
    readFile(`${destination}.previous-42`, "utf8"),
    { code: "ENOENT" },
  );
});

test("vendor activation restores the previous tree after activation failure", async (context) => {
  const { incoming, destination } = await fixture(context);
  await mkdir(destination, { recursive: true });
  await writeFile(path.join(destination, "identity"), "old");
  let calls = 0;
  const failure = new Error("activation failed");

  await assert.rejects(activateElectronVendor(incoming, destination, {
    processId: 43,
    move: async (...args) => {
      calls += 1;
      if (calls === 2) throw failure;
      return rename(...args);
    },
  }), (error) => error === failure);

  assert.equal(await readFile(path.join(destination, "identity"), "utf8"), "old");
  assert.equal(await readFile(path.join(incoming, "identity"), "utf8"), "new");
});

test("rollback failure is recorded without replacing the activation error", async (context) => {
  const { incoming, destination } = await fixture(context);
  await mkdir(destination, { recursive: true });
  await writeFile(path.join(destination, "identity"), "old");
  const failure = new Error("activation failed");
  let calls = 0;

  await assert.rejects(activateElectronVendor(incoming, destination, {
    processId: 44,
    move: async (...args) => {
      calls += 1;
      if (calls === 2) throw failure;
      if (calls === 3) throw new Error("rollback failed");
      return rename(...args);
    },
  }), (error) => error === failure);
});
