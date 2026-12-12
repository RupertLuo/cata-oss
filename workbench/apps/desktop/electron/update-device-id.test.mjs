import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadOrCreateUpdateDeviceId } from "./update-device-id.mjs";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

async function root() {
  return mkdtemp(path.join(os.tmpdir(), "catalyst-update-device-"));
}

test("creates and reuses one canonical anonymous update device id", async () => {
  const userDataRoot = await root();
  let generated = 0;
  const generateId = () => {
    generated += 1;
    return FIRST;
  };

  assert.equal(await loadOrCreateUpdateDeviceId(userDataRoot, { generateId }), FIRST);
  assert.equal(await loadOrCreateUpdateDeviceId(userDataRoot, { generateId }), FIRST);
  assert.equal(generated, 1);
  assert.equal(
    await readFile(path.join(userDataRoot, "desktop-update-device-id"), "utf8"),
    `${FIRST}\n`,
  );
});

test("replaces a malformed stored id atomically", async () => {
  const userDataRoot = await root();
  const file = path.join(userDataRoot, "desktop-update-device-id");
  await writeFile(file, "account@example.test\n", "utf8");

  assert.equal(
    await loadOrCreateUpdateDeviceId(userDataRoot, { generateId: () => SECOND }),
    SECOND,
  );
  assert.equal(await readFile(file, "utf8"), `${SECOND}\n`);
});

test("serializes concurrent creation for the same user data root", async () => {
  const userDataRoot = await root();
  let generated = 0;
  const generateId = () => {
    generated += 1;
    return generated === 1 ? FIRST : SECOND;
  };

  const values = await Promise.all([
    loadOrCreateUpdateDeviceId(userDataRoot, { generateId }),
    loadOrCreateUpdateDeviceId(userDataRoot, { generateId }),
  ]);

  assert.deepEqual(values, [FIRST, FIRST]);
  assert.equal(generated, 1);
});

test("requires an absolute user data root", async () => {
  await assert.rejects(
    loadOrCreateUpdateDeviceId("relative-user-data", { generateId: () => FIRST }),
    /absolute/u,
  );
});

test("uses a mode-restricted file on POSIX", { skip: process.platform === "win32" }, async () => {
  const userDataRoot = await root();
  await loadOrCreateUpdateDeviceId(userDataRoot, { generateId: () => FIRST });
  const metadata = await stat(path.join(userDataRoot, "desktop-update-device-id"));
  assert.equal(metadata.mode & 0o777, 0o600);
});
