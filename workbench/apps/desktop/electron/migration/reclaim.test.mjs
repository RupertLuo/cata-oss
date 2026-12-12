import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { planMigration, runMigration } from "./index.mjs";
import { deleteLegacyRoot, describeDeletion } from "./reclaim.mjs";
import { captureMigrationSourceIdentity } from "./source-identity.mjs";

async function migrationFixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-migration-reclaim-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "[]\n");
  await runMigration(legacy, target, { mode: "relocation" });
  return { root, legacy, target };
}

test("quarantines only a source whose normalized path and full identity match the manifest", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);

  const outcome = await deleteLegacyRoot(path.join(root, "other", "..", "legacy"), {
    targetRoot: target,
  });

  assert.equal(outcome.deleted, false);
  assert.equal(outcome.pending, true);
  assert.equal(outcome.reason, "quarantined");
  assert.equal(outcome.freedBytes, 0);
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(outcome.quarantineRoot), true);
  assert.equal(existsSync(path.join(target, "transfer-station-v1", "queue.json")), true);
});

test("reports retired IB-Tools residue and carries it into recoverable whole-root quarantine", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-retired-reclaim-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "[]\n");
  await mkdir(path.join(legacy, "runtime", "catalyst-uploads"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "catalyst-uploads", "old.pdf"), "PDF\n");
  await writeFile(path.join(legacy, "runtime", "market-data.sqlite-journal"), "journal\n");
  await runMigration(legacy, target, { mode: "relocation" });

  const description = await describeDeletion(legacy);
  assert.deepEqual(description.retired, [
    "runtime/catalyst-uploads",
    "runtime/market-data.sqlite-journal",
  ]);

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: target });
  assert.equal(outcome.pending, true);
  assert.equal(
    await readFile(path.join(outcome.quarantineRoot, "runtime", "catalyst-uploads", "old.pdf"), "utf8"),
    "PDF\n",
  );
  assert.equal(
    await readFile(path.join(outcome.quarantineRoot, "runtime", "market-data.sqlite-journal"), "utf8"),
    "journal\n",
  );
});

test("refuses reclaim when migrated source content changed", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await writeFile(path.join(legacy, "transfer-station-v1", "new-item.json"), "{}\n");

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: target });

  assert.deepEqual(outcome, { deleted: false, reason: "not-verified", freedBytes: 0 });
  assert.equal(existsSync(legacy), true);
});

test("refuses reclaim when a migrated target entry was modified or removed", async (context) => {
  const modified = await migrationFixture(context);
  const modifiedTarget = path.join(
    modified.target,
    "transfer-station-v1",
    "queue.json",
  );
  await writeFile(modifiedTarget, "[1]\n");

  assert.equal((await planMigration(modified.legacy, modified.target)).alreadyMigrated, false);
  assert.deepEqual(
    await deleteLegacyRoot(modified.legacy, { targetRoot: modified.target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(existsSync(modified.legacy), true);

  const removed = await migrationFixture(context);
  await rm(path.join(removed.target, "transfer-station-v1"), {
    recursive: true,
    force: true,
  });

  assert.deepEqual(
    await deleteLegacyRoot(removed.legacy, { targetRoot: removed.target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(existsSync(removed.legacy), true);
});

test("refuses reclaim when manifest legacyRoot does not name the requested source", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const otherLegacy = path.join(root, "other-legacy");
  await mkdir(path.join(otherLegacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(otherLegacy, "transfer-station-v1", "queue.json"), "[]\n");
  const otherIdentity = await captureMigrationSourceIdentity(otherLegacy);
  const manifestPath = path.join(target, ".catalyst-migration.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.sourceFingerprint = otherIdentity.fingerprint;
  manifest.sourceIdentity = otherIdentity;
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  const outcome = await deleteLegacyRoot(otherLegacy, { targetRoot: target });

  assert.deepEqual(outcome, { deleted: false, reason: "not-verified", freedBytes: 0 });
  assert.equal(existsSync(otherLegacy), true);
  assert.equal(existsSync(legacy), true);
});

test("refuses reclaim authorized only by a legacy version 1 manifest", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const manifestPath = path.join(target, ".catalyst-migration.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = 1;
  delete manifest.sourceIdentity;
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: target });

  assert.deepEqual(outcome, { deleted: false, reason: "not-verified", freedBytes: 0 });
  assert.equal(existsSync(legacy), true);
});

test("refuses a legacy import manifest even when reclaimSafe is forged true", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const manifestPath = path.join(target, ".catalyst-migration.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = 3;
  manifest.mode = "legacy-import";
  manifest.completeForLegacyImport = true;
  manifest.reclaimSafe = true;
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  assert.deepEqual(
    await deleteLegacyRoot(legacy, { targetRoot: target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(existsSync(legacy), true);
});

test("refuses an old relocation v2 receipt without exact migration plan proof", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const manifestPath = path.join(target, ".catalyst-migration.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  delete manifest.migrationEntries;
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  assert.deepEqual(
    await deleteLegacyRoot(legacy, { targetRoot: target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(existsSync(legacy), true);
});

test("refuses a manifest copied from another target root", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const copiedTarget = path.join(root, "copied-target");
  await mkdir(copiedTarget, { recursive: true });
  await writeFile(
    path.join(copiedTarget, ".catalyst-migration.json"),
    await readFile(path.join(target, ".catalyst-migration.json")),
  );

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: copiedTarget });

  assert.deepEqual(outcome, { deleted: false, reason: "not-verified", freedBytes: 0 });
  assert.equal(existsSync(legacy), true);
});

test("resolves symlinked roots before checking that target is outside legacy", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-migration-symlink-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const nestedTarget = path.join(legacy, "nested-target");
  const targetAlias = path.join(root, "target-alias");
  await mkdir(nestedTarget, { recursive: true });
  await symlink(nestedTarget, targetAlias, "dir");

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: targetAlias, force: true });

  assert.deepEqual(outcome, {
    deleted: false,
    reason: "target-inside-legacy",
    freedBytes: 0,
  });
  assert.equal(existsSync(legacy), true);
});

test("persists a source change between atomic rename and quarantine identity capture", async (context) => {
  const { legacy, target } = await migrationFixture(context);

  const outcome = await deleteLegacyRoot(legacy, {
    targetRoot: target,
    async onAfterRename(quarantine) {
      await writeFile(path.join(quarantine, "transfer-station-v1", "late.json"), "{}\n");
    },
  });

  assert.equal(outcome.deleted, false);
  assert.equal(outcome.pending, true);
  assert.equal(outcome.reason, "quarantined-source-changed");
  assert.equal(existsSync(legacy), false);
  assert.equal(
    existsSync(path.join(outcome.quarantineRoot, "transfer-station-v1", "late.json")),
    true,
  );
  assert.equal(existsSync(path.join(target, ".catalyst-reclaim.json")), true);

  await rm(path.join(outcome.quarantineRoot, "transfer-station-v1", "late.json"));

  const retry = await deleteLegacyRoot(legacy, { targetRoot: target });
  assert.equal(retry.deleted, false);
  assert.equal(retry.pending, true);
  assert.equal(retry.reason, "quarantined-source-changed");
  assert.equal(existsSync(outcome.quarantineRoot), true);

  const journal = JSON.parse(await readFile(path.join(target, ".catalyst-reclaim.json"), "utf8"));
  assert.equal(journal.sourceChanged, true);
  assert.notEqual(journal.sourceFingerprint, journal.quarantinedFingerprint);
});

test("keeps an interrupted quarantine recoverable instead of hard-deleting it", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const interrupted = new Error("simulated process interruption");

  await assert.rejects(
    deleteLegacyRoot(legacy, {
      targetRoot: target,
      onQuarantined() {
        throw interrupted;
      },
    }),
    interrupted,
  );
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(path.join(target, ".catalyst-reclaim.json")), true);
  assert.ok((await readdir(root)).some((name) => name.startsWith(".legacy.reclaim-")));

  const retried = await deleteLegacyRoot(legacy, { targetRoot: target });

  assert.equal(retried.deleted, false);
  assert.equal(retried.pending, true);
  assert.equal(retried.reason, "quarantined");
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(path.join(target, ".catalyst-reclaim.json")), true);
  assert.equal((await readdir(root)).some((name) => name.startsWith(".legacy.reclaim-")), true);
});

test("never deletes bytes written through an open source file descriptor after quarantine", { skip: process.platform === "win32" }, async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceFile = path.join(legacy, "transfer-station-v1", "queue.json");
  const handle = await open(sourceFile, "a");
  try {
    const outcome = await deleteLegacyRoot(legacy, { targetRoot: target });
    assert.equal(outcome.reason, "quarantined");
    await handle.write("late-open-fd\n");
    await handle.sync();

    const retry = await deleteLegacyRoot(legacy, { targetRoot: target });
    assert.equal(retry.deleted, false);
    assert.equal(retry.pending, true);
    assert.equal(retry.reason, "quarantined-source-changed");
    assert.match(
      await readFile(path.join(outcome.quarantineRoot, "transfer-station-v1", "queue.json"), "utf8"),
      /late-open-fd/u,
    );
  } finally {
    await handle.close();
  }
});

test("fails closed when the reclaim journal is unreadable", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const journal = path.join(target, ".catalyst-reclaim.json");
  await writeFile(journal, "not-json\n");

  const outcome = await deleteLegacyRoot(legacy, { targetRoot: target });

  assert.deepEqual(outcome, {
    deleted: false,
    reason: "reclaim-recovery-required",
    freedBytes: 0,
  });
  assert.equal(existsSync(legacy), true);
  assert.equal(existsSync(journal), true);
});
