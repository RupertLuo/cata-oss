import assert from "node:assert/strict";
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { afterEach, beforeEach } from "node:test";

import { configureElectronDiagnosticWriter } from "./best-effort-diagnostics.mjs";

import {
  DEFAULT_UPDATE_PREFERENCES,
  FUTURE_SCHEMA_UPDATE_PREFERENCES,
  openUpdatePreferencesStore,
  UPDATE_PREFERENCES_FILE,
  UPDATE_PREFERENCES_MAX_BYTES,
} from "./update-preferences.mjs";

const FIRST = Object.freeze({ automaticChecks: false, backgroundDownloads: true });
const SECOND = Object.freeze({ automaticChecks: true, backgroundDownloads: false });
const REAL_FILE_SYSTEM = { lstat, open, realpath, rename, unlink };
let diagnosticRecords = [];

beforeEach(() => {
  diagnosticRecords = [];
  configureElectronDiagnosticWriter((record) => diagnosticRecords.push(record));
});

afterEach(() => configureElectronDiagnosticWriter(null));

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-update-preferences-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

function preferenceFile(root) {
  return path.join(root, UPDATE_PREFERENCES_FILE);
}

test("defaults without creating storage and persists the exact private schema", async (context) => {
  const root = await fixture(context);
  const store = await openUpdatePreferencesStore(root);

  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  assert.deepEqual(diagnosticRecords, []);
  await assert.rejects(readFile(preferenceFile(root)), { code: "ENOENT" });
  assert.deepEqual(await store.write(FIRST), FIRST);
  assert.deepEqual(store.read(), FIRST);

  const document = JSON.parse(await readFile(preferenceFile(root), "utf8"));
  assert.deepEqual(document, {
    schemaVersion: 1,
    automaticChecks: false,
    backgroundDownloads: true,
  });
  assert.ok((await lstat(preferenceFile(root))).size <= UPDATE_PREFERENCES_MAX_BYTES);
  if (process.platform !== "win32") {
    assert.equal((await lstat(preferenceFile(root))).mode & 0o777, 0o600);
  }
});

test("uses defaults for corrupt strict-schema documents and repairs only on explicit write", async (context) => {
  for (const [name, document] of [
    ["invalid-json", "not-json\n"],
    ["unknown-field", '{"schemaVersion":1,"automaticChecks":false,"backgroundDownloads":false,"extra":true}\n'],
    ["wrong-type", '{"schemaVersion":1,"automaticChecks":"false","backgroundDownloads":false}\n'],
  ]) {
    const root = await fixture(context);
    const file = preferenceFile(root);
    await writeFile(file, document, { mode: 0o600 });
    const store = await openUpdatePreferencesStore(root);

    assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES, name);
    assert.equal(diagnosticRecords.at(-1)?.operation, "desktop-update.preferences.load-corrupt");
    assert.equal(JSON.stringify(diagnosticRecords.at(-1)).includes(root), false);
    assert.equal(JSON.stringify(diagnosticRecords.at(-1)).includes(document), false);
    assert.equal(await readFile(file, "utf8"), document, `${name} must not be rewritten on read`);
    await store.write(FIRST);
    assert.deepEqual(store.read(), FIRST);
  }
});

test("treats a future schema as read-only and never replaces its bytes", async (context) => {
  const root = await fixture(context);
  const file = preferenceFile(root);
  const future = '{"schemaVersion":2,"automaticChecks":false,"backgroundDownloads":false,"future":true}\n';
  await writeFile(file, future, { mode: 0o600 });
  const store = await openUpdatePreferencesStore(root);

  assert.deepEqual(store.read(), FUTURE_SCHEMA_UPDATE_PREFERENCES);
  await assert.rejects(store.write(FIRST), { code: "UPDATE_PREFERENCES_FUTURE_SCHEMA" });
  assert.equal(await readFile(file, "utf8"), future);
  await rm(file);
  await assert.rejects(store.write(FIRST), { code: "UPDATE_PREFERENCES_FUTURE_SCHEMA" });
  assert.equal(await readFile(file, "utf8").catch(() => null), null);
});

test("refuses symlinks, hard links, and oversized files without touching their bytes", async (context) => {
  const root = await fixture(context);
  const outside = path.join(root, "outside.json");
  const file = preferenceFile(root);
  const victim = '{"private":"keep"}\n';
  await writeFile(outside, victim, { mode: 0o600 });
  await symlink(outside, file);

  let store = await openUpdatePreferencesStore(root);
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  await assert.rejects(store.write(FIRST));
  assert.equal(await readFile(outside, "utf8"), victim);

  await rm(file);
  await link(outside, file);
  store = await openUpdatePreferencesStore(root);
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  await assert.rejects(store.write(FIRST));
  assert.equal(await readFile(outside, "utf8"), victim);

  await rm(file);
  const oversized = Buffer.alloc(UPDATE_PREFERENCES_MAX_BYTES + 1, "x");
  await writeFile(file, oversized, { mode: 0o600 });
  store = await openUpdatePreferencesStore(root);
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  await assert.rejects(store.write(FIRST));
  assert.deepEqual(await readFile(file), oversized);
});

test("permission failures fall back for startup and reject mutation without changing memory", async (context) => {
  const root = await fixture(context);
  const file = preferenceFile(root);
  await writeFile(file, '{"schemaVersion":1,"automaticChecks":false,"backgroundDownloads":false}\n', {
    mode: 0o600,
  });
  const deniedFileSystem = {
    ...REAL_FILE_SYSTEM,
    async lstat(candidate, ...args) {
      if (path.basename(candidate) === UPDATE_PREFERENCES_FILE) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return lstat(candidate, ...args);
    },
  };
  const store = await openUpdatePreferencesStore(root, { fileSystem: deniedFileSystem });

  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  assert.equal(diagnosticRecords.at(-1)?.operation, "desktop-update.preferences.load-unavailable");
  assert.equal(JSON.stringify(diagnosticRecords.at(-1)).includes(root), false);
  await assert.rejects(store.write(FIRST), { code: "EACCES" });
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
});

test("ENOSPC before publication preserves the previous bytes and in-memory value", async (context) => {
  const root = await fixture(context);
  const initial = await openUpdatePreferencesStore(root);
  await initial.write(FIRST);
  const before = await readFile(preferenceFile(root));
  const store = await openUpdatePreferencesStore(root, {
    syncFile: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });

  await assert.rejects(store.write(SECOND), { code: "ENOSPC" });
  assert.deepEqual(await readFile(preferenceFile(root)), before);
  assert.deepEqual(store.read(), FIRST);
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith(".catalyst-update-preferences-")),
    [],
  );
});

test("reports an uncertain commit after parent sync failure and an identical retry converges", async (context) => {
  const root = await fixture(context);
  let syncAttempts = 0;
  const store = await openUpdatePreferencesStore(root, {
    async syncParent() {
      syncAttempts += 1;
      if (syncAttempts === 1) throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    },
  });

  await assert.rejects(store.write(FIRST), {
    code: "UPDATE_PREFERENCES_COMMIT_OUTCOME_UNCERTAIN",
    message: "Desktop update preferences may be visible but were not proven durable.",
  });
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  assert.deepEqual(JSON.parse(await readFile(preferenceFile(root), "utf8")), {
    schemaVersion: 1,
    ...FIRST,
  });
  assert.deepEqual(diagnosticRecords, []);

  assert.deepEqual(await store.write(FIRST), FIRST);
  assert.deepEqual(store.read(), FIRST);
  assert.equal(syncAttempts, 2);
});

test("records secondary staging cleanup failures without replacing the primary write failure", async (context) => {
  const root = await fixture(context);
  const fileSystem = {
    ...REAL_FILE_SYSTEM,
    async open(candidate, ...args) {
      const handle = await open(candidate, ...args);
      if (!path.basename(candidate).startsWith(".catalyst-update-preferences-")) return handle;
      return {
        close: async () => {
          await handle.close();
          throw Object.assign(new Error(`close failed: ${candidate}`), { code: "EIO" });
        },
        stat: (...parameters) => handle.stat(...parameters),
        writeFile: (...parameters) => handle.writeFile(...parameters),
      };
    },
    async unlink(candidate) {
      throw Object.assign(new Error(`unlink failed: ${candidate}`), { code: "EIO" });
    },
  };
  const store = await openUpdatePreferencesStore(root, {
    fileSystem,
    syncFile: async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    },
  });

  await assert.rejects(store.write(FIRST), { code: "ENOSPC" });
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
  assert.deepEqual(diagnosticRecords.map(({ operation }) => operation), [
    "desktop-update.preferences.staging-close",
    "desktop-update.preferences.temp-cleanup",
  ]);
  assert.equal(JSON.stringify(diagnosticRecords).includes(root), false);
});

test("records fixed evidence when startup handle cleanup fails", async (context) => {
  const root = await fixture(context);
  await writeFile(preferenceFile(root), `${JSON.stringify({ schemaVersion: 1, ...FIRST })}\n`, {
    mode: 0o600,
  });
  const fileSystem = {
    ...REAL_FILE_SYSTEM,
    async open(candidate, ...args) {
      const handle = await open(candidate, ...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "close") {
            return async () => {
              await target.close();
              throw Object.assign(new Error(`close failed: ${candidate}`), { code: "EIO" });
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };

  const store = await openUpdatePreferencesStore(root, { fileSystem });

  assert.deepEqual(store.read(), FIRST);
  assert.deepEqual(diagnosticRecords.map(({ operation }) => operation), [
    "desktop-update.preferences.root-close",
    "desktop-update.preferences.file-close",
  ]);
  assert.equal(JSON.stringify(diagnosticRecords).includes(root), false);
});

test("rejects a staged file that gains another hard link before publication", async (context) => {
  const root = await fixture(context);
  const evidence = path.join(root, "linked-staging.json");
  const store = await openUpdatePreferencesStore(root, {
    async syncFile(handle) {
      await handle.sync();
      const staging = (await readdir(root)).find((name) => (
        name.startsWith(".catalyst-update-preferences-") && name.endsWith(".tmp")
      ));
      assert.ok(staging);
      await link(path.join(root, staging), evidence);
    },
  });

  await assert.rejects(store.write(FIRST), { code: "UPDATE_PREFERENCES_STORAGE_CHANGED" });
  await assert.rejects(readFile(preferenceFile(root)), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(evidence, "utf8")).schemaVersion, 1);
  assert.deepEqual(store.read(), DEFAULT_UPDATE_PREFERENCES);
});

test("rename failure preserves the previous bytes and later writes still run", async (context) => {
  const root = await fixture(context);
  const initial = await openUpdatePreferencesStore(root);
  await initial.write(FIRST);
  const before = await readFile(preferenceFile(root));
  let renames = 0;
  const fileSystem = {
    ...REAL_FILE_SYSTEM,
    async rename(...args) {
      renames += 1;
      if (renames === 1) throw Object.assign(new Error("rename failed"), { code: "EIO" });
      return rename(...args);
    },
  };
  const store = await openUpdatePreferencesStore(root, { fileSystem });

  await assert.rejects(store.write(SECOND), { code: "EIO" });
  assert.deepEqual(await readFile(preferenceFile(root)), before);
  const second = store.write({ automaticChecks: false, backgroundDownloads: false });
  assert.deepEqual(await second, { automaticChecks: false, backgroundDownloads: false });
  assert.deepEqual(store.read(), { automaticChecks: false, backgroundDownloads: false });
  assert.equal(renames, 2);
});

test("serializes concurrent writes in invocation order", async (context) => {
  const root = await fixture(context);
  let releaseFirst;
  const firstBarrier = new Promise((resolve) => { releaseFirst = resolve; });
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  let syncCalls = 0;
  const store = await openUpdatePreferencesStore(root, {
    async syncFile(handle) {
      syncCalls += 1;
      if (syncCalls === 1) {
        markFirstStarted();
        await firstBarrier;
      }
      await handle.sync();
    },
  });

  const first = store.write(FIRST);
  const second = store.write(SECOND);
  await firstStarted;
  assert.equal(syncCalls, 1);
  releaseFirst();

  assert.deepEqual(await first, FIRST);
  assert.deepEqual(await second, SECOND);
  assert.deepEqual(store.read(), SECOND);
  assert.deepEqual(JSON.parse(await readFile(preferenceFile(root), "utf8")), {
    schemaVersion: 1,
    ...SECOND,
  });
});

test("rejects invalid public input before filesystem mutation", async (context) => {
  const root = await fixture(context);
  const store = await openUpdatePreferencesStore(root);

  await assert.rejects(store.write({ automaticChecks: true }));
  await assert.rejects(store.write({
    automaticChecks: true,
    backgroundDownloads: true,
    schemaVersion: 1,
  }));
  await assert.rejects(readFile(preferenceFile(root)), { code: "ENOENT" });
});

test("hardens an existing valid preferences file to owner-only permissions", {
  skip: process.platform === "win32",
}, async (context) => {
  const root = await fixture(context);
  const file = preferenceFile(root);
  await writeFile(file, '{"schemaVersion":1,"automaticChecks":false,"backgroundDownloads":true}\n');
  await chmod(file, 0o644);

  const store = await openUpdatePreferencesStore(root);

  assert.deepEqual(store.read(), FIRST);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
});
