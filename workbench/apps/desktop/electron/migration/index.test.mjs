import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { planMigration, runMigration } from "./index.mjs";
import { patchRolloutMeta } from "./chat-history.mjs";
import { deleteLegacyRoot } from "./reclaim.mjs";
import {
  captureMigrationSourceIdentity,
  captureMigrationTargetIdentity,
  migrationSourceIdentityMatches,
} from "./source-identity.mjs";

async function migrationFixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-migration-index-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "[]\n");
  return { root, legacy, target };
}

test("migrates transfer station data and records a normalized, complete source identity", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const nonNormalizedLegacy = path.join(root, "unused", "..", "legacy");

  const result = await runMigration(nonNormalizedLegacy, target);

  assert.equal(result.status, "completed");
  assert.deepEqual(result.result.relocated, ["transfer-station-v1"]);
  assert.equal(
    await readFile(path.join(target, "transfer-station-v1", "queue.json"), "utf8"),
    "[]\n",
  );
  assert.equal(result.manifest.version, 3);
  assert.equal(result.manifest.legacyRoot, await realpath(legacy));
  assert.equal(result.manifest.targetRoot, await realpath(target));
  assert.equal(result.manifest.sourceIdentity.root, await realpath(legacy));
  assert.equal(
    result.manifest.sourceFingerprint,
    result.manifest.sourceIdentity.fingerprint,
  );
  assert.equal(typeof result.manifest.sourceIdentity.entries["transfer-station-v1"], "string");
  assert.deepEqual(result.manifest.migrationEntries, [{
    sourceRel: "transfer-station-v1",
    targetRel: "transfer-station-v1",
  }]);

  assert.equal((await planMigration(legacy, target)).alreadyMigrated, true);
});

test("treats the data-root marker as internal relocation metadata", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await writeFile(path.join(legacy, ".catalyst-data-root.json"), "{}\n");
  await writeFile(path.join(legacy, ".catalyst-data-root-relocation-v1.json"), "control\n");
  await writeFile(
    path.join(
      legacy,
      ".catalyst-data-root-relocation-v1.json.00000000-0000-4000-8000-000000000000.failed.json",
    ),
    "history\n",
  );

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed");
  assert.equal(result.manifest.completeForRelocation, true);
  assert.deepEqual(result.result.unmigratedItems, []);
  assert.equal(existsSync(path.join(target, ".catalyst-data-root-relocation-v1.json")), false);
});

test("relocates customer state while ignoring stopped-writer locks and regenerable logs", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await mkdir(path.join(legacy, "meetings", "meeting-1"), { recursive: true });
  await writeFile(path.join(legacy, "meetings", "meeting-1", "recording.wav"), "audio\n");
  await writeFile(path.join(legacy, "settings-v1.json"), "{\"schemaVersion\":2}\n");
  await writeFile(path.join(legacy, "settings-v1.json.previous"), "{\"schemaVersion\":1}\n");
  await writeFile(path.join(legacy, "settings-v1.json.lock"), "");
  await mkdir(path.join(legacy, "logs"), { recursive: true });
  await writeFile(path.join(legacy, "logs", "catalyst-core.log"), "diagnostic\n");
  await writeFile(path.join(legacy, "desktop-update-device-id"), "device-fixture\n");

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed");
  assert.equal(result.manifest.completeForRelocation, true);
  assert.deepEqual(result.result.unmigratedItems, []);
  assert.equal(
    await readFile(path.join(target, "meetings", "meeting-1", "recording.wav"), "utf8"),
    "audio\n",
  );
  assert.equal(
    await readFile(path.join(target, "settings-v1.json.previous"), "utf8"),
    "{\"schemaVersion\":1}\n",
  );
  assert.equal(
    await readFile(path.join(target, "desktop-update-device-id"), "utf8"),
    "device-fixture\n",
  );
  assert.equal(existsSync(path.join(target, "settings-v1.json.lock")), false);
  assert.equal(existsSync(path.join(target, "logs")), false);
});

test("relocates Product Account authority generations and the owner registry as distinct domains", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const authority = "{\"schema\":1,\"epoch\":4,\"state\":\"active\",\"accountId\":\"fixture-account\"}\n";
  const previous = "{\"schema\":1,\"epoch\":3,\"state\":\"active\",\"accountId\":\"fixture-account\"}\n";
  await writeFile(path.join(legacy, "product-account-authority-v1.json"), authority);
  await writeFile(path.join(legacy, "product-account-authority-v1.json.previous"), previous);
  const registryPath = path.join(legacy, "account-owner-registry-v1.sqlite3");
  const registry = new DatabaseSync(registryPath);
  registry.exec(`
    CREATE TABLE owner_namespaces(account_id TEXT,owner_namespace_id TEXT,created_at INTEGER);
    CREATE TABLE resource_owners(
      resource_kind TEXT,resource_id TEXT,account_id TEXT,owner_namespace_id TEXT,
      project_id TEXT,ownership_version INTEGER,created_at INTEGER
    );
    CREATE TABLE legacy_claim_receipts(
      claim_key TEXT,account_id TEXT,owner_namespace_id TEXT,resource_count INTEGER,
      ownership_version INTEGER,created_at INTEGER
    );
    CREATE TABLE legacy_claim_policy(
      claim_key TEXT,empty_evidence_requires_explicit INTEGER,created_at INTEGER
    );
    PRAGMA user_version=2;
  `);
  registry.prepare("INSERT INTO owner_namespaces VALUES(?,?,?)")
    .run("fixture-account", "fixture-namespace", 1);
  registry.close();

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed", JSON.stringify(result.manifest));
  for (const relative of [
    "product-account-authority-v1.json",
    "product-account-authority-v1.json.previous",
    "account-owner-registry-v1.sqlite3",
  ]) {
    assert.ok(result.result.relocated.includes(relative));
    assert.equal(typeof result.manifest.sourceIdentity.entries[relative], "string");
  }
  assert.equal(await readFile(path.join(target, "product-account-authority-v1.json"), "utf8"), authority);
  assert.equal(
    await readFile(path.join(target, "product-account-authority-v1.json.previous"), "utf8"),
    previous,
  );
  const migratedRegistry = new DatabaseSync(
    path.join(target, "account-owner-registry-v1.sqlite3"),
    { readOnly: true },
  );
  assert.equal(migratedRegistry.prepare("PRAGMA quick_check").get().quick_check, "ok");
  assert.equal(migratedRegistry.prepare("SELECT COUNT(*) AS count FROM owner_namespaces").get().count, 1);
  migratedRegistry.close();
});

test("copies a live WAL database as one verified relocation snapshot", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceDatabase = path.join(legacy, "automations-v1.sqlite3");
  const writer = new DatabaseSync(sourceDatabase);
  writer.exec("PRAGMA journal_mode=WAL");
  writer.exec("PRAGMA wal_autocheckpoint=0");
  writer.exec("CREATE TABLE automations (id TEXT PRIMARY KEY, title TEXT NOT NULL)");
  writer.exec("INSERT INTO automations VALUES ('automation-1', 'Customer automation')");
  assert.equal(existsSync(`${sourceDatabase}-wal`), true);

  const result = await runMigration(legacy, target, { mode: "relocation" });
  writer.close();

  assert.equal(result.status, "completed");
  assert.ok(result.result.relocated.includes("automations-v1.sqlite3"));
  assert.ok(result.result.relocated.includes("automations-v1.sqlite3-wal"));
  const migrated = new DatabaseSync(path.join(target, "automations-v1.sqlite3"), { readOnly: true });
  try {
    const row = migrated.prepare("SELECT id, title FROM automations").get();
    assert.equal(row.id, "automation-1");
    assert.equal(row.title, "Customer automation");
    assert.equal(migrated.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    migrated.close();
  }
});

test("keeps the Product Account session bytes inside the relocated Agent Runtime home", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const session = path.join(legacy, "runtime", "agent-home", "product-session.json");
  await mkdir(path.dirname(session), { recursive: true });
  await writeFile(session, "{\"fixture\":\"redacted-session-shape\"}\n");

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed");
  assert.equal(
    await readFile(path.join(target, "runtime", "agent-home", "product-session.json"), "utf8"),
    "{\"fixture\":\"redacted-session-shape\"}\n",
  );
});

test("live import preserves active Chromium stores while migrating and receipting safe domains", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const chromiumEntries = [
    "Local Storage",
    "Service Worker",
    "IndexedDB",
    "Network",
    "Partitions",
  ];
  for (const relative of chromiumEntries) {
    await mkdir(path.join(legacy, relative), { recursive: true });
    await writeFile(path.join(legacy, relative, "active.dat"), `${relative}\n`);
  }

  const result = await runMigration(legacy, target, {
    mode: "legacy-import",
    onProgress(step) {
      if (step === "relocate") {
        writeFileSync(path.join(legacy, "Local Storage", "active.dat"), "changed-live\n");
      }
    },
  });

  assert.equal(result.status, "incomplete-import");
  assert.deepEqual(result.result.relocated, ["transfer-station-v1"]);
  assert.deepEqual(result.manifest.preservedSourceEntries, chromiumEntries);
  assert.equal(result.manifest.completeForLegacyImport, false);
  assert.equal(result.manifest.completeForRelocation, false);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.ok(result.manifest.deferredCompatibility.includes("live-chromium-profile-preserved"));
  assert.deepEqual(result.manifest.targetEntries, ["transfer-station-v1"]);
  assert.equal(typeof result.manifest.targetFingerprint, "string");
  assert.equal(result.manifest.inventoryEntries.includes("Local Storage"), false);
  for (const relative of chromiumEntries) {
    assert.equal(existsSync(path.join(target, relative)), false, relative);
    assert.equal(existsSync(path.join(legacy, relative, "active.dat")), true, relative);
  }
  assert.equal(
    await readFile(path.join(target, "transfer-station-v1", "queue.json"), "utf8"),
    "[]\n",
  );
});

test("next-start relocation still includes the complete Chromium inventory", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await mkdir(path.join(legacy, "Local Storage"), { recursive: true });
  await mkdir(path.join(legacy, "Partitions", "account"), { recursive: true });
  await writeFile(path.join(legacy, "Local Storage", "state"), "renderer\n");
  await writeFile(path.join(legacy, "Partitions", "account", "session"), "browser\n");

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed");
  assert.equal(result.manifest.version, 2);
  assert.equal(result.manifest.completeForRelocation, true);
  assert.deepEqual(result.manifest.preservedSourceEntries, []);
  assert.ok(result.result.relocated.includes("Local Storage"));
  assert.ok(result.result.relocated.includes("Partitions"));
  assert.equal(await readFile(path.join(target, "Local Storage", "state"), "utf8"), "renderer\n");
  assert.equal(
    await readFile(path.join(target, "Partitions", "account", "session"), "utf8"),
    "browser\n",
  );
  assert.equal(existsSync(path.join(legacy, "Local Storage", "state")), true);
});

test("live import reports a Chromium-only source as incomplete without copying or reclaiming it", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await rm(path.join(legacy, "transfer-station-v1"), { recursive: true, force: true });
  await mkdir(path.join(legacy, "Local Storage"), { recursive: true });
  await writeFile(path.join(legacy, "Local Storage", "state"), "renderer\n");

  const result = await runMigration(legacy, target, { mode: "legacy-import" });

  assert.equal(result.status, "incomplete-import");
  assert.equal(result.report.hasNewFormat, true);
  assert.deepEqual(result.manifest.preservedSourceEntries, ["Local Storage"]);
  assert.deepEqual(result.manifest.targetEntries, []);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.equal(existsSync(path.join(target, "Local Storage")), false);
  assert.equal(await readFile(path.join(legacy, "Local Storage", "state"), "utf8"), "renderer\n");
});

test("does not accept a legacy v2 completion receipt for live import", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const result = await runMigration(legacy, target);
  await writeFile(path.join(target, ".catalyst-migration.json"), `${JSON.stringify({
    ...result.manifest,
    version: 2,
    inventoryEntries: undefined,
    preservedSourceEntries: undefined,
  })}\n`);

  assert.equal((await planMigration(legacy, target)).alreadyMigrated, false);
});

test("fails closed on a forged partial relocation v2 manifest", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const result = await runMigration(legacy, target, { mode: "relocation" });
  const manifestPath = path.join(target, ".catalyst-migration.json");
  await writeFile(manifestPath, `${JSON.stringify({
    ...result.manifest,
    migrationEntries: [],
  })}\n`);

  assert.equal((await planMigration(legacy, target, { mode: "relocation" })).alreadyMigrated, false);
});

test("an unreadable legacy session is never certified as a completed import", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await mkdir(path.join(legacy, "runtime"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "agent-session.json"), "not-json\n");

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "incomplete-import");
  assert.equal(result.manifest.completeForLegacyImport, false);
  assert.equal(result.result.chat.reason, "agent-session-unreadable");
  assert.equal((await planMigration(legacy, target)).alreadyMigrated, false);
  assert.equal(existsSync(legacy), true);
});

test("patches a rollout without touching a fixed staging sibling or its symlink target", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-rollout-staging-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const rollout = path.join(root, "thread.jsonl");
  const victim = path.join(root, "victim.txt");
  const fixedStaging = `${rollout}.migrating`;
  await writeFile(rollout, `${JSON.stringify({
    type: "session_meta",
    payload: { id: "thread-1", model_provider: "moonbridge" },
  })}\n{\"type\":\"message\"}\n`);
  await writeFile(victim, "keep\n");
  await symlink(victim, fixedStaging);

  assert.equal(patchRolloutMeta(rollout), true);

  assert.equal(await readFile(victim, "utf8"), "keep\n");
  assert.equal((await lstat(fixedStaging)).isSymbolicLink(), true);
  assert.equal((await lstat(rollout)).isFile(), true);
  assert.equal((await lstat(rollout)).isSymbolicLink(), false);
});

test("does not reuse a completed manifest for another source root without agent-session data", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const otherLegacy = path.join(root, "other-legacy");
  await mkdir(path.join(otherLegacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(otherLegacy, "transfer-station-v1", "queue.json"), "[]\n");
  await runMigration(legacy, target);

  const plan = await planMigration(otherLegacy, target);

  assert.equal(plan.alreadyMigrated, false);
  assert.equal(plan.manifest.legacyRoot, await realpath(legacy));
});

test("does not reuse relocation completion after a target entry changes", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const targetFile = path.join(target, "transfer-station-v1", "queue.json");
  const first = await runMigration(legacy, target, { mode: "relocation" });
  assert.equal(first.manifest.completeForRelocation, true);
  await writeFile(targetFile, "changed-target\n");

  const retry = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(retry.status, "incomplete-relocation");
  assert.equal(retry.manifest.completeForRelocation, false);
  assert.ok(retry.result.targetConflicts.includes("transfer-station-v1"));
  assert.equal(await readFile(targetFile, "utf8"), "changed-target\n");
});

test("does not treat a version 1 session-only manifest as deletion-grade completion", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const result = await runMigration(legacy, target);
  const oldManifest = {
    ...result.manifest,
    version: 1,
    sourceIdentity: undefined,
  };
  await writeFile(
    path.join(target, ".catalyst-migration.json"),
    `${JSON.stringify(oldManifest)}\n`,
  );

  assert.equal((await planMigration(legacy, target)).alreadyMigrated, false);
});

test("ignores regenerable Agent Runtime log DB changes in source identity", async (context) => {
  const { legacy } = await migrationFixture(context);
  await mkdir(path.join(legacy, "runtime", "agent-home"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "agent-home", "state.json"), "{}\n");
  await writeFile(path.join(legacy, "runtime", "agent-home", "logs_2.sqlite"), "first\n");
  const before = await captureMigrationSourceIdentity(legacy);

  await writeFile(path.join(legacy, "runtime", "agent-home", "logs_2.sqlite"), "second\n");
  const after = await captureMigrationSourceIdentity(legacy);

  assert.equal(migrationSourceIdentityMatches(before, after), true);
});

test("removes only this run's copies when the source changes, then retries with current bytes", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceFile = path.join(legacy, "transfer-station-v1", "queue.json");
  const targetFile = path.join(target, "transfer-station-v1", "queue.json");

  await assert.rejects(
    runMigration(legacy, target, {
      onProgress(step) {
        if (step === "verify-source") writeFileSync(sourceFile, "[1]\n");
      },
    }),
    (error) => error?.code === "MIGRATION_SOURCE_CHANGED",
  );
  assert.equal(existsSync(targetFile), false);

  const retry = await runMigration(legacy, target);

  assert.equal(retry.status, "completed");
  assert.equal(await readFile(targetFile, "utf8"), "[1]\n");
  assert.equal((await planMigration(legacy, target)).alreadyMigrated, true);
});

test("does not delete a created target that another writer changed before rollback", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceFile = path.join(legacy, "transfer-station-v1", "queue.json");
  const targetDir = path.join(target, "transfer-station-v1");

  await assert.rejects(
    runMigration(legacy, target, {
      onProgress(step) {
        if (step !== "verify-source") return;
        writeFileSync(sourceFile, "[1]\n");
        writeFileSync(path.join(targetDir, "target-writer.json"), "{}\n");
      },
    }),
    (error) => error?.code === "MIGRATION_SOURCE_CHANGED",
  );

  assert.equal(existsSync(path.join(targetDir, "target-writer.json")), true);
  const manifest = JSON.parse(
    await readFile(path.join(target, ".catalyst-migration.json"), "utf8"),
  );
  assert.equal(manifest.status, "blocked");
  assert.equal(manifest.reason, "source-changed-and-rollback-failed");
});

test("preserves an unknown fixed .migrating sibling", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const unknownStaging = path.join(target, "transfer-station-v1.migrating");
  await mkdir(unknownStaging, { recursive: true });
  await writeFile(path.join(unknownStaging, "user-data.txt"), "keep\n");

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "completed");
  assert.equal(await readFile(path.join(unknownStaging, "user-data.txt"), "utf8"), "keep\n");
});

test("treats a target created after preflight as a conflict and never reclaims the source", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceFile = path.join(legacy, "transfer-station-v1", "queue.json");
  const targetFile = path.join(target, "transfer-station-v1", "queue.json");
  await writeFile(sourceFile, "[\"new-source\"]\n");

  const result = await runMigration(legacy, target, {
    mode: "relocation",
    onProgress(step) {
      if (step !== "relocate") return;
      mkdirSync(path.dirname(targetFile), { recursive: true });
      writeFileSync(targetFile, "[\"concurrent-target\"]\n");
    },
  });

  assert.equal(result.status, "incomplete-relocation");
  assert.ok(result.result.targetConflicts.includes("transfer-station-v1"));
  assert.equal(result.manifest.completeForRelocation, false);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.equal(await readFile(targetFile, "utf8"), "[\"concurrent-target\"]\n");
  assert.deepEqual(
    await deleteLegacyRoot(legacy, { targetRoot: target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(await readFile(sourceFile, "utf8"), "[\"new-source\"]\n");
});

test("preserves a published target for manual review after interruption", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const interrupted = new Error("simulated migration interruption");
  await assert.rejects(
    runMigration(legacy, target, {
      onTargetPublished() {
        throw interrupted;
      },
    }),
    interrupted,
  );
  assert.equal(existsSync(path.join(target, "transfer-station-v1")), true);
  assert.equal(existsSync(path.join(target, ".catalyst-migration-journal.json")), true);

  await assert.rejects(
    runMigration(legacy, target),
    (error) => error?.code === "MIGRATION_REQUIRES_REVIEW",
  );
  assert.equal(existsSync(path.join(target, ".catalyst-migration-journal.json")), true);
  assert.equal(
    await readFile(path.join(target, "transfer-station-v1", "queue.json"), "utf8"),
    "[]\n",
  );
});

test("never removes an allowlisted final target recovered from a forged journal", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-migration-settings-journal-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "settings-v1.json"), "SOURCE\n");
  await assert.rejects(
    runMigration(legacy, target, {
      onTargetPublished() {
        throw new Error("interrupt after publish");
      },
    }),
  );
  await writeFile(path.join(target, "settings-v1.json"), "PREEXISTING\n");

  await assert.rejects(
    runMigration(legacy, target),
    (error) => error?.code === "MIGRATION_REQUIRES_REVIEW",
  );
  assert.equal(await readFile(path.join(target, "settings-v1.json"), "utf8"), "PREEXISTING\n");
});

test("stages a large directory before rejecting a target symlink swap without outside writes", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const sourceDir = path.join(legacy, "transfer-station-v1");
  const dest = path.join(target, "transfer-station-v1");
  const outside = path.join(root, "outside");
  await mkdir(outside, { recursive: true });
  await Promise.all(Array.from({ length: 500 }, (_, index) => (
    writeFile(path.join(sourceDir, `item-${index}.json`), `${index}\n`)
  )));

  await assert.rejects(
    runMigration(legacy, target, {
      async onBeforeTargetPublish(candidate) {
        if (path.basename(candidate) === path.basename(dest)) {
          await symlink(outside, candidate, "dir");
        }
      },
    }),
    (error) => error?.code === "MIGRATION_TARGET_SYMLINK",
  );
  assert.deepEqual(await readdir(outside), []);
});

test("never removes a target path forged into an interrupted migration journal", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const interrupted = new Error("simulated migration interruption");
  await assert.rejects(
    runMigration(legacy, target, {
      onTargetRecorded() {
        throw interrupted;
      },
    }),
    interrupted,
  );
  const victimRel = "victim";
  const victimFile = path.join(target, victimRel, "user-data.txt");
  await mkdir(path.dirname(victimFile), { recursive: true });
  await writeFile(victimFile, "keep\n");
  const victimIdentity = await captureMigrationTargetIdentity(target, [victimRel]);
  const journalPath = path.join(target, ".catalyst-migration-journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  journal.entries[0].targetRel = victimRel;
  journal.entries[0].fingerprint = victimIdentity.fingerprint;
  await writeFile(journalPath, `${JSON.stringify(journal)}\n`);

  await assert.rejects(
    runMigration(legacy, target),
    (error) => error?.code === "MIGRATION_REQUIRES_REVIEW",
  );
  assert.equal(await readFile(victimFile, "utf8"), "keep\n");
});

test("treats retired IB-Tools-only residue as outside the legacy import boundary", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-evidence-only-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  await mkdir(path.join(legacy, "runtime", "evidencefs"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "evidencefs", "atom.json"), "{}\n");

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "nothing-to-migrate");
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(path.join(legacy, "runtime", "evidencefs", "atom.json")), true);
});

test("retired IB-Tools residue neither copies nor blocks a current-domain relocation", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  await mkdir(path.join(legacy, "runtime", "feeds"), { recursive: true });
  await mkdir(path.join(legacy, "runtime", "catalyst-uploads"), { recursive: true });
  await mkdir(path.join(legacy, "runtime", "catalyst-workspaces"), { recursive: true });
  await mkdir(path.join(legacy, "runtime", "agent-workspace"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "feeds", "retired.json"), "{}\n");
  await writeFile(path.join(legacy, "runtime", "catalyst-uploads", "old.pdf"), "PDF\n");
  await writeFile(path.join(legacy, "settings.json"), "{}\n");

  const result = await runMigration(legacy, target, { mode: "relocation" });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.result.unmigratedItems, []);
  assert.deepEqual(result.manifest.deferredCompatibility, []);
  assert.equal(result.manifest.reclaimSafe, true);
  assert.equal(existsSync(path.join(target, "runtime", "feeds")), false);
  assert.equal(existsSync(path.join(target, "runtime", "catalyst-uploads")), false);
  assert.equal(existsSync(path.join(target, "runtime", "catalyst-workspaces")), false);
  assert.equal(existsSync(path.join(target, "runtime", "agent-workspace")), false);
  assert.equal(existsSync(path.join(target, "settings.json")), false);
  assert.equal(existsSync(path.join(legacy, "runtime", "feeds", "retired.json")), true);
  assert.equal(existsSync(path.join(legacy, "runtime", "catalyst-uploads", "old.pdf")), true);
});

test("rejects an item created after the unmigrated topology scan", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const lateItem = path.join(legacy, "unknown-after-scan.bin");

  await assert.rejects(
    runMigration(legacy, target, {
      mode: "relocation",
      onProgress(step) {
        if (step === "relocate") writeFileSync(lateItem, "late\n");
      },
    }),
    (error) => error?.code === "MIGRATION_SOURCE_CHANGED",
  );
  assert.equal(existsSync(lateItem), true);
  assert.equal(existsSync(path.join(target, "transfer-station-v1")), false);
});

test("rejects nested source symlinks before relocation writes a target", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const outside = path.join(root, "outside.json");
  const linked = path.join(legacy, "transfer-station-v1", "linked.json");
  await writeFile(outside, "outside\n");
  await symlink(outside, linked);

  await assert.rejects(
    runMigration(legacy, target, { mode: "relocation" }),
    (error) => error?.code === "MIGRATION_SOURCE_SYMLINK",
  );
  assert.equal(existsSync(target), false);
  assert.equal(await readFile(outside, "utf8"), "outside\n");
});

test("rejects nested source symlinks during live legacy import", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const outside = path.join(root, "outside.json");
  await writeFile(outside, "outside\n");
  await symlink(outside, path.join(legacy, "transfer-station-v1", "linked.json"));

  await assert.rejects(
    runMigration(legacy, target, { mode: "legacy-import" }),
    (error) => error?.code === "MIGRATION_SOURCE_SYMLINK",
  );
  assert.equal(existsSync(target), false);
  assert.equal(await readFile(outside, "utf8"), "outside\n");
});

test("blocks automatic retry when a late source change follows a pre-existing DB mutation", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceSession = path.join(legacy, "runtime", "agent-session.json");
  const targetAgentHome = path.join(target, "runtime", "agent-home");
  await mkdir(path.dirname(sourceSession), { recursive: true });
  await writeFile(sourceSession, JSON.stringify({
    schema_version: 3,
    sessions: [{ thread_id: "thread-1", name: "Legacy thread" }],
  }));
  await mkdir(targetAgentHome, { recursive: true });
  const db = new DatabaseSync(path.join(targetAgentHome, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      thread_source TEXT,
      model_provider TEXT,
      model TEXT,
      title TEXT,
      rollout_path TEXT
    );
    INSERT INTO threads VALUES (
      'thread-1', NULL, 'moonbridge', 'deepseek-v4-pro', 'Old title', NULL
    );
  `);
  db.close();

  await assert.rejects(
    runMigration(legacy, target, {
      onProgress(step) {
        if (step === "chat") writeFileSync(sourceSession, JSON.stringify({ sessions: [] }));
      },
    }),
    (error) => error?.code === "MIGRATION_SOURCE_CHANGED",
  );
  const blocked = JSON.parse(
    await readFile(path.join(target, ".catalyst-migration.json"), "utf8"),
  );
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.reason, "source-changed-after-target-mutation");
  await assert.rejects(
    runMigration(legacy, target),
    (error) => error?.code === "MIGRATION_REQUIRES_REVIEW",
  );
});

test("does not certify an unrelated target write during expected chat translation", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-chat-target-writer-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  const legacy = path.join(root, "legacy");
  const target = path.join(root, "target");
  const sourceHome = path.join(legacy, "runtime", "agent-home");
  const sourceRollout = path.join(sourceHome, "sessions", "thread-1.jsonl");
  const sourceSession = path.join(legacy, "runtime", "agent-session.json");
  const targetQueue = path.join(target, "transfer-station-v1", "queue.json");
  await mkdir(path.dirname(sourceRollout), { recursive: true });
  await mkdir(path.join(legacy, "transfer-station-v1"), { recursive: true });
  await writeFile(path.join(legacy, "transfer-station-v1", "queue.json"), "source\n");
  await writeFile(sourceRollout, `${JSON.stringify({
    type: "session_meta",
    payload: { id: "thread-1", model_provider: "moonbridge" },
  })}\n`);
  await writeFile(sourceSession, JSON.stringify({
    schema_version: 3,
    sessions: [{ thread_id: "thread-1", name: "Legacy thread" }],
  }));
  const db = new DatabaseSync(path.join(sourceHome, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      thread_source TEXT,
      model_provider TEXT,
      model TEXT,
      title TEXT,
      rollout_path TEXT
    );
  `);
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(
    "thread-1",
    null,
    "moonbridge",
    "deepseek-v4-pro",
    "Old title",
    sourceRollout,
  );
  db.close();

  const result = await runMigration(legacy, target, {
    mode: "relocation",
    onProgress(step) {
      if (step === "chat") writeFileSync(targetQueue, "target-writer\n");
    },
  });

  assert.equal(result.status, "incomplete-relocation");
  assert.equal(result.manifest.completeForRelocation, false);
  assert.ok(result.result.targetConflicts.includes("transfer-station-v1"));
  assert.equal(await readFile(targetQueue, "utf8"), "target-writer\n");
});

test("reports an incomplete import when upgrading a version 1 migration with target conflicts", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const targetFile = path.join(target, "transfer-station-v1", "queue.json");
  const manifestPath = path.join(target, ".catalyst-migration.json");
  await mkdir(path.dirname(targetFile), { recursive: true });
  await writeFile(targetFile, "[\"old-target\"]\n");
  await writeFile(manifestPath, `${JSON.stringify({
    version: 1,
    status: "completed",
    legacyRoot: legacy,
    targetRoot: target,
    sourceFingerprint: null,
  })}\n`);

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "incomplete-import");
  assert.equal(result.manifest.completeForLegacyImport, false);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.deepEqual(result.result.targetConflicts, ["transfer-station-v1"]);
  assert.equal(await readFile(targetFile, "utf8"), "[\"old-target\"]\n");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.version, 3);
  assert.equal(manifest.status, "incomplete");
  assert.equal(manifest.reclaimSafe, false);
  assert.deepEqual(
    await deleteLegacyRoot(legacy, { targetRoot: target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
  assert.equal(existsSync(legacy), true);
});

test("rejects a symlink in a target parent before any migration entry is written", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const outside = path.join(root, "outside");
  await mkdir(path.join(legacy, "runtime"), { recursive: true });
  await writeFile(path.join(legacy, "runtime", "agent-session.json"), "{\"sessions\":[]}");
  await mkdir(target, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, path.join(target, "runtime"), "dir");

  await assert.rejects(
    runMigration(legacy, target),
    (error) => error?.code === "MIGRATION_TARGET_SYMLINK",
  );

  assert.equal(existsSync(path.join(outside, "agent-session.json")), false);
  assert.equal(existsSync(path.join(target, "transfer-station-v1")), false);
  assert.equal(existsSync(path.join(target, ".catalyst-migration.json")), false);
});

test("does not certify a nested target symlink added after an entry receipt", async (context) => {
  const { root, legacy, target } = await migrationFixture(context);
  const outside = path.join(root, "outside.json");
  await writeFile(outside, "outside\n");

  const result = await runMigration(legacy, target, {
    async onTargetRecorded(relative) {
      await symlink(outside, path.join(target, relative, "late-link.json"));
    },
  });

  assert.equal(result.status, "incomplete-import");
  assert.equal(result.manifest.completeForLegacyImport, false);
  assert.equal(result.manifest.targetIdentity, null);
  assert.equal((await planMigration(legacy, target)).alreadyMigrated, false);
  assert.equal(await readFile(outside, "utf8"), "outside\n");
});

test("merges chat into an initialized target but reports its agent-home conflict as incomplete", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceAgentHome = path.join(legacy, "runtime", "agent-home");
  const sourceSession = path.join(legacy, "runtime", "agent-session.json");
  const targetAgentHome = path.join(target, "runtime", "agent-home");
  await mkdir(sourceAgentHome, { recursive: true });
  await writeFile(path.join(sourceAgentHome, "source-only.txt"), "legacy\n");
  await writeFile(sourceSession, JSON.stringify({
    sessions: [{ thread_id: "thread-1", name: "Merged thread" }],
  }));
  await mkdir(targetAgentHome, { recursive: true });
  const targetDb = new DatabaseSync(path.join(targetAgentHome, "state_5.sqlite"));
  targetDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      thread_source TEXT,
      model_provider TEXT,
      model TEXT,
      title TEXT,
      rollout_path TEXT
    );
    INSERT INTO threads VALUES (
      'thread-1', NULL, 'moonbridge', 'deepseek-v4-pro', 'Old title', NULL
    );
  `);
  targetDb.close();

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "incomplete-import");
  assert.equal(result.manifest.completeForLegacyImport, false);
  assert.ok(result.result.targetConflicts.includes("runtime/agent-home"));
  assert.equal(result.result.chat.updated, 1);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.equal(existsSync(path.join(targetAgentHome, "source-only.txt")), false);
  const updatedDb = new DatabaseSync(path.join(targetAgentHome, "state_5.sqlite"));
  const row = updatedDb.prepare(
    "SELECT thread_source, model_provider, title FROM threads WHERE id = ?",
  ).get("thread-1");
  updatedDb.close();
  assert.equal(row.thread_source, "catalyst:standard");
  assert.equal(row.model_provider, "catalyst");
  assert.equal(row.title, "Merged thread");
  assert.deepEqual(
    await deleteLegacyRoot(legacy, { targetRoot: target }),
    { deleted: false, reason: "not-verified", freedBytes: 0 },
  );
});

test("rebases copied DB rollout paths and patches only the target rollout", async (context) => {
  const { legacy, target } = await migrationFixture(context);
  const sourceAgentHome = path.join(legacy, "runtime", "agent-home");
  const sourceRollout = path.join(sourceAgentHome, "sessions", "thread-1.jsonl");
  const visibleSourceRollout = path.join(sourceAgentHome, "sessions", "thread-2.jsonl");
  const sourceSession = path.join(legacy, "runtime", "agent-session.json");
  await mkdir(path.dirname(sourceRollout), { recursive: true });
  const originalRollout = `${JSON.stringify({
    type: "session_meta",
    payload: { id: "thread-1", model_provider: "moonbridge" },
  })}\n{\"type\":\"message\"}\n`;
  await writeFile(sourceRollout, originalRollout);
  const visibleOriginalRollout = `${JSON.stringify({
    type: "session_meta",
    payload: {
      id: "thread-2",
      model_provider: "catalyst",
      thread_source: "catalyst:standard",
    },
  })}\n`;
  await writeFile(visibleSourceRollout, visibleOriginalRollout);
  await writeFile(sourceSession, JSON.stringify({
    schema_version: 3,
    sessions: [
      { thread_id: "thread-1", name: "Legacy thread" },
      { thread_id: "thread-2", name: "Visible thread" },
    ],
  }));
  const sourceDb = new DatabaseSync(path.join(sourceAgentHome, "state_5.sqlite"));
  sourceDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      thread_source TEXT,
      model_provider TEXT,
      model TEXT,
      title TEXT,
      rollout_path TEXT
    );
  `);
  sourceDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(
    "thread-1",
    null,
    "moonbridge",
    "deepseek-v4-pro",
    "Old title",
    sourceRollout,
  );
  sourceDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(
    "thread-2",
    "catalyst:standard",
    "catalyst",
    "deepseek/deepseek-v4-pro",
    "Visible thread",
    visibleSourceRollout,
  );
  sourceDb.close();

  const result = await runMigration(legacy, target);

  assert.equal(result.status, "incomplete-import");
  assert.deepEqual(result.manifest.deferredCompatibility, [
    "009-runtime-artifact-path-compatibility",
  ]);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.deepEqual(result.result.chat, {
    supported: true,
    updated: 1,
    inserted: 0,
    alreadyVisible: 1,
    missing: 0,
    rolloutsCopied: 0,
    rolloutPathsRebased: 1,
  });
  assert.equal(await readFile(sourceRollout, "utf8"), originalRollout);
  assert.equal(await readFile(visibleSourceRollout, "utf8"), visibleOriginalRollout);
  const canonicalTarget = await realpath(target);
  const targetRollout = path.join(
    canonicalTarget,
    "runtime",
    "agent-home",
    "sessions",
    "thread-1.jsonl",
  );
  const targetHeader = JSON.parse((await readFile(targetRollout, "utf8")).split("\n")[0]);
  assert.equal(targetHeader.payload.thread_source, "catalyst:standard");
  assert.equal(targetHeader.payload.model_provider, "catalyst");
  const visibleTargetRollout = path.join(
    canonicalTarget,
    "runtime",
    "agent-home",
    "sessions",
    "thread-2.jsonl",
  );
  const targetDb = new DatabaseSync(path.join(canonicalTarget, "runtime", "agent-home", "state_5.sqlite"));
  const migrated = targetDb.prepare(
    "SELECT rollout_path, thread_source, model_provider FROM threads WHERE id = ?",
  ).get("thread-1");
  assert.equal(migrated.rollout_path, targetRollout);
  assert.equal(migrated.thread_source, "catalyst:standard");
  assert.equal(migrated.model_provider, "catalyst");
  const visibleMigrated = targetDb.prepare(
    "SELECT rollout_path FROM threads WHERE id = ?",
  ).get("thread-2");
  targetDb.close();
  assert.equal(visibleMigrated.rollout_path, visibleTargetRollout);
  assert.equal(result.manifest.reclaimSafe, false);
});
