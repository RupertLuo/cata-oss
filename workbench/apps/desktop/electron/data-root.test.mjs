import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertDataRootReadyForBusiness,
  activateRelocatedDataRoot,
  defaultDataRoot,
  preflightResolvedDataRoot,
  resolveDataRoot,
  setCustomDataRoot,
} from "./data-root.mjs";

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-data-root-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  return {
    app: {
      getPath: (name) => {
        assert.equal(name, "appData");
        return root;
      },
    },
    root,
  };
}

test("an unavailable custom root never becomes a business-ready empty default root", async (context) => {
  const { app, root } = await fixture(context);
  const custom = path.join(root, "external", "customer-data");
  await mkdir(custom, { recursive: true });
  await writeFile(path.join(custom, "settings-v1.json"), "{}\n");
  setCustomDataRoot(app, custom);
  await rm(path.join(root, "external"), { force: true, recursive: true });

  const resolution = resolveDataRoot(app);

  assert.equal(resolution.root, defaultDataRoot(app));
  assert.equal(resolution.source, "default-fallback");
  assert.deepEqual(resolution.warning, {
    kind: "pointer-unresolved",
    target: custom,
  });
  assert.throws(
    () => assertDataRootReadyForBusiness(resolution),
    (error) => error?.code === "data_root_recovery_required",
  );
});

test("activates a verified custom target and removes its pointer only after returning to default", async (context) => {
  const { app, root } = await fixture(context);
  const custom = path.join(root, "custom");
  await mkdir(custom);
  await writeFile(path.join(custom, "settings-v1.json"), "{}\n");

  activateRelocatedDataRoot(app, custom);
  const pointer = path.join(defaultDataRoot(app), "data-location.json");
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).root, custom);

  activateRelocatedDataRoot(app, defaultDataRoot(app));
  await assert.rejects(readFile(pointer), { code: "ENOENT" });
});

test("does not clear the old pointer when default-target validation fails", async (context) => {
  const { app, root } = await fixture(context);
  const custom = path.join(root, "custom");
  await mkdir(custom);
  await writeFile(path.join(custom, "settings-v1.json"), "{}\n");
  activateRelocatedDataRoot(app, custom);
  const pointer = path.join(defaultDataRoot(app), "data-location.json");
  await writeFile(
    path.join(defaultDataRoot(app), ".catalyst-data-root.json"),
    "invalid\n",
  );

  assert.throws(
    () => activateRelocatedDataRoot(app, defaultDataRoot(app)),
    /default data root is no longer valid/u,
  );
  assert.equal(JSON.parse(await readFile(pointer, "utf8")).root, custom);
});

test("an unreadable pointer fails closed instead of being treated as no prior customer root", async (context) => {
  const { app } = await fixture(context);
  await mkdir(defaultDataRoot(app), { recursive: true });
  await writeFile(
    path.join(defaultDataRoot(app), "data-location.json"),
    "not-json\n",
  );

  const resolution = resolveDataRoot(app);

  assert.equal(resolution.source, "default-fallback");
  assert.deepEqual(resolution.warning, { kind: "pointer-unreadable" });
  assert.throws(
    () => assertDataRootReadyForBusiness(resolution),
    (error) => error?.code === "data_root_recovery_required",
  );
});

test("pointer and default-root symlinks require recovery instead of being followed", async (context) => {
  const { app, root } = await fixture(context);
  const externalPointer = path.join(root, "external-pointer.json");
  await mkdir(defaultDataRoot(app), { recursive: true });
  await writeFile(
    externalPointer,
    `${JSON.stringify({ root: path.join(root, "customer") })}\n`,
  );
  await symlink(
    externalPointer,
    path.join(defaultDataRoot(app), "data-location.json"),
  );

  assert.deepEqual(resolveDataRoot(app).warning, {
    kind: "pointer-unreadable",
  });

  await rm(defaultDataRoot(app), { recursive: true, force: true });
  const outside = path.join(root, "outside-default");
  await mkdir(outside);
  await symlink(outside, defaultDataRoot(app));
  const resolution = resolveDataRoot(app);
  assert.equal(resolution.source, "default-fallback");
  assert.deepEqual(resolution.warning, { kind: "default-root-unavailable" });
  assert.throws(
    () => assertDataRootReadyForBusiness(resolution),
    (error) => error?.code === "data_root_recovery_required",
  );
});

test("environment data roots reject ambiguous or unsafe filesystem targets", async (context) => {
  const { app, root } = await fixture(context);
  const previous = process.env.CATALYST_DATA_ROOT;
  context.after(() => {
    if (previous === undefined) delete process.env.CATALYST_DATA_ROOT;
    else process.env.CATALYST_DATA_ROOT = previous;
  });

  process.env.CATALYST_DATA_ROOT = "relative-data-root";
  assert.throws(
    () => resolveDataRoot(app),
    /environment data root is unavailable/u,
  );

  const file = path.join(root, "not-a-directory");
  await writeFile(file, "customer\n");
  process.env.CATALYST_DATA_ROOT = file;
  assert.throws(
    () => resolveDataRoot(app),
    /environment data root is unavailable/u,
  );
  assert.equal(await readFile(file, "utf8"), "customer\n");

  const outside = path.join(root, "outside");
  const linked = path.join(root, "linked-root");
  await mkdir(outside);
  await symlink(outside, linked);
  process.env.CATALYST_DATA_ROOT = linked;
  assert.throws(
    () => resolveDataRoot(app),
    /environment data root is unavailable/u,
  );
  await assert.rejects(
    readFile(path.join(outside, ".catalyst-data-root.json")),
    { code: "ENOENT" },
  );

  const linkedParent = path.join(root, "linked-parent");
  await symlink(outside, linkedParent);
  await mkdir(path.join(outside, "customer"));
  await writeFile(
    path.join(outside, "customer", ".catalyst-data-root.json"),
    `${JSON.stringify({ schemaVersion: 1, app: "catalyst-workbench" })}\n`,
  );
  process.env.CATALYST_DATA_ROOT = path.join(linkedParent, "customer");
  assert.throws(
    () => resolveDataRoot(app),
    /environment data root is unavailable/u,
  );
  assert.equal(
    JSON.parse(
      await readFile(
        path.join(outside, "customer", ".catalyst-data-root.json"),
        "utf8",
      ),
    ).app,
    "catalyst-workbench",
  );
});

test("selected data root proves SQLite-shaped durable writes before startup", async (context) => {
  const { root } = await fixture(context);
  const selected = path.join(root, "customer");
  const result = preflightResolvedDataRoot(
    { root: selected, source: "env", warning: null },
    {
      randomId: () => "01234567-89ab-4def-8123-456789abcdef",
      readFreeBytes: () => 700n * 1024n * 1024n,
    },
  );
  assert.deepEqual(result, { diskSpace: "healthy" });
  const { readdir } = await import("node:fs/promises");
  assert.deepEqual(await readdir(selected), []);
});

test("selected data root reports blocking and warning WorkBuddy disk thresholds", async (context) => {
  const { root } = await fixture(context);
  const selected = path.join(root, "customer");
  const resolution = { root: selected, source: "env", warning: null };
  assert.throws(
    () =>
      preflightResolvedDataRoot(resolution, {
        readFreeBytes: () => 100n * 1024n * 1024n - 1n,
      }),
    (error) => error?.supportCode === "CAT-DISK-SPACE-LOW",
  );
  assert.deepEqual(
    preflightResolvedDataRoot(resolution, {
      readFreeBytes: () => 100n * 1024n * 1024n,
    }),
    { diskSpace: "warning" },
  );
  assert.deepEqual(
    preflightResolvedDataRoot(resolution, {
      readFreeBytes: () => 500n * 1024n * 1024n,
    }),
    { diskSpace: "healthy" },
  );
});
