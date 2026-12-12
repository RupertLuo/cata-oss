import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { executeNextStartDataRootRelocation } from "./data-root-relocation-executor.mjs";
import {
  captureMigrationContentIdentity,
  captureMigrationTargetIdentity,
} from "./migration/source-identity.mjs";

const EXECUTOR_JOURNAL_FILE = ".catalyst-data-root-relocation-publish-v1.json";
const MANIFEST_FILE = ".catalyst-migration.json";
const STAGING_OWNER_FILE =
  ".catalyst-data-root-relocation-staging-owner-v1.json";

async function fixture(context) {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "catalyst-relocation-executor-"),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  await mkdir(source);
  await mkdir(target);
  return { source: await realpath(source), target: await realpath(target) };
}

test("publishes a fully reconciled settings-only root and leaves the source untouched", async (context) => {
  const { source, target } = await fixture(context);
  const settings = `${JSON.stringify({
    schemaVersion: 2,
    settings: { revision: 7, appearance: {}, privacy: {}, permissions: {} },
  })}\n`;
  await writeFile(path.join(source, "settings-v1.json"), settings);
  await mkdir(path.join(source, "Local Storage"));
  await writeFile(
    path.join(source, "Local Storage", "preferences.leveldb"),
    "owned-preferences\n",
  );

  const result = await executeNextStartDataRootRelocation(source, target);

  assert.equal(result.status, "completed", JSON.stringify(result.manifest));
  assert.equal(result.manifest.completeForRelocation, true);
  assert.deepEqual(result.manifest.migrationEntries, [
    { sourceRel: "Local Storage", targetRel: "Local Storage" },
    { sourceRel: "settings-v1.json", targetRel: "settings-v1.json" },
  ]);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.equal(result.manifest.reconciliation.comparison.compatible, true);
  assert.equal(
    await readFile(path.join(target, "settings-v1.json"), "utf8"),
    settings,
  );
  assert.equal(
    await readFile(
      path.join(target, "Local Storage", "preferences.leveldb"),
      "utf8",
    ),
    "owned-preferences\n",
  );
  assert.equal(
    await readFile(path.join(source, "settings-v1.json"), "utf8"),
    settings,
  );
});

test("backs up and rebases managed thread paths while preserving the old root", async (context) => {
  const { source, target } = await fixture(context);
  const sourceWorkspace = path.join(source, "cw", "task-000001", "w");
  const sourceRollout = path.join(
    source,
    "runtime",
    "agent-home",
    "sessions",
    "2026",
    "thread-1.jsonl",
  );
  await mkdir(sourceWorkspace, { recursive: true });
  await writeFile(
    path.join(sourceWorkspace, "artifact.pdf"),
    "customer-artifact\n",
  );
  await mkdir(path.dirname(sourceRollout), { recursive: true });
  await writeFile(
    path.join(source, "runtime", "agent-home", "product-session.json"),
    '{"fixture":"redacted-session-shape"}\n',
  );
  await writeFile(
    sourceRollout,
    `${JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-1", thread_source: "catalyst:standard" },
    })}\n${JSON.stringify({ type: "message", payload: { type: "user_message" } })}\n`,
  );
  const sourceDatabase = path.join(
    source,
    "runtime",
    "agent-home",
    "state_5.sqlite",
  );
  const database = new DatabaseSync(sourceDatabase);
  database.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      cwd TEXT NOT NULL,
      rollout_path TEXT NOT NULL
    );
  `);
  database
    .prepare("INSERT INTO threads VALUES (?, ?, ?)")
    .run("thread-1", sourceWorkspace, sourceRollout);
  database.close();

  const result = await executeNextStartDataRootRelocation(source, target);

  assert.equal(result.status, "completed", JSON.stringify(result.manifest));
  assert.deepEqual(result.manifest.deferredCompatibility, [
    "009-runtime-artifact-path-compatibility",
  ]);
  assert.equal(result.manifest.businessCompatibilityComplete, false);
  assert.equal(result.manifest.reconciliation.comparison.compatible, true);
  const targetDatabase = new DatabaseSync(
    path.join(target, "runtime", "agent-home", "state_5.sqlite"),
    { readOnly: true },
  );
  const row = targetDatabase
    .prepare("SELECT cwd,rollout_path FROM threads")
    .get();
  targetDatabase.close();
  assert.equal(row.cwd, path.join(target, "cw", "task-000001", "w"));
  assert.equal(
    row.rollout_path,
    path.join(
      target,
      "runtime",
      "agent-home",
      "sessions",
      "2026",
      "thread-1.jsonl",
    ),
  );
  assert.equal(
    await readFile(
      path.join(target, "runtime", "agent-home", "product-session.json"),
      "utf8",
    ),
    '{"fixture":"redacted-session-shape"}\n',
  );
  assert.equal(existsSync(sourceWorkspace), true);
  assert.equal(existsSync(sourceRollout), true);
});

test("relocates Product Account authority and owner registry without exposing owner identity", async (context) => {
  const { source, target } = await fixture(context);
  const currentAuthority = JSON.stringify({
    schema: 1,
    epoch: 9,
    state: "active",
    accountId: "SECRET_ACCOUNT",
  });
  const previousAuthority = JSON.stringify({
    schema: 1,
    epoch: 8,
    state: "active",
    accountId: "SECRET_PREVIOUS_ACCOUNT",
  });
  await writeFile(
    path.join(source, "product-account-authority-v1.json"),
    currentAuthority,
  );
  await writeFile(
    path.join(source, "product-account-authority-v1.json.previous"),
    previousAuthority,
  );

  const registryFile = path.join(source, "account-owner-registry-v1.sqlite3");
  const writer = new DatabaseSync(registryFile);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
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
  writer
    .prepare("INSERT INTO owner_namespaces VALUES(?,?,?)")
    .run("SECRET_ACCOUNT", "SECRET_NAMESPACE", 1);
  writer
    .prepare("INSERT INTO resource_owners VALUES(?,?,?,?,?,?,?)")
    .run(
      "thread",
      "SECRET_RESOURCE",
      "SECRET_ACCOUNT",
      "SECRET_NAMESPACE",
      null,
      1,
      1,
    );
  writer
    .prepare("INSERT INTO legacy_claim_receipts VALUES(?,?,?,?,?,?)")
    .run("unowned-legacy-v1", "SECRET_ACCOUNT", "SECRET_NAMESPACE", 1, 1, 1);
  // Next-start relocation runs before the Local Backend writer starts. The dedicated snapshot
  // test above covers a live WAL; this direct executor fixture models its real stopped-writer phase.
  writer.close();

  const result = await executeNextStartDataRootRelocation(source, target);

  assert.equal(result.status, "completed", JSON.stringify(result.manifest));
  assert.equal(
    typeof result.manifest.sourceIdentity.entries[
      "account-owner-registry-v1.sqlite3"
    ],
    "string",
  );
  assert.equal(
    await readFile(
      path.join(target, "product-account-authority-v1.json"),
      "utf8",
    ),
    currentAuthority,
  );
  assert.equal(
    await readFile(
      path.join(target, "product-account-authority-v1.json.previous"),
      "utf8",
    ),
    previousAuthority,
  );
  assert.equal(
    result.manifest.reconciliation.before.domains.account.authorityFiles.current
      .sha256,
    createHash("sha256").update(currentAuthority).digest("hex"),
  );
  assert.deepEqual(
    result.manifest.reconciliation.before.domains.account.ownerRegistry.counts,
    {
      owner_namespaces: 1,
      resource_owners: 1,
      legacy_claim_receipts: 1,
      legacy_claim_policy: 0,
      workspace_mutation_receipts: 0,
    },
  );
  const registrySnapshot = result.manifest.sqliteSnapshots.find(
    ({ relativePath }) => relativePath === "account-owner-registry-v1.sqlite3",
  );
  assert.deepEqual(registrySnapshot.counts, {
    owner_namespaces: 1,
    resource_owners: 1,
    legacy_claim_receipts: 1,
    legacy_claim_policy: 0,
    workspace_mutation_receipts: 0,
  });
  const migrated = new DatabaseSync(
    path.join(target, "account-owner-registry-v1.sqlite3"),
    { readOnly: true },
  );
  assert.equal(migrated.prepare("PRAGMA quick_check").get().quick_check, "ok");
  assert.equal(
    migrated.prepare("SELECT COUNT(*) AS count FROM resource_owners").get()
      .count,
    1,
  );
  migrated.close();
  const serializedEvidence = JSON.stringify({
    sqliteSnapshots: result.manifest.sqliteSnapshots,
    reconciliation: result.manifest.reconciliation,
  });
  for (const secret of [
    "SECRET_ACCOUNT",
    "SECRET_PREVIOUS_ACCOUNT",
    "SECRET_NAMESPACE",
    "SECRET_RESOURCE",
  ]) {
    assert.equal(serializedEvidence.includes(secret), false);
  }
});

test("detects owner registry WAL content changes after staging despite coordination metadata churn", async (context) => {
  const { source, target } = await fixture(context);
  const registryFile = path.join(source, "account-owner-registry-v1.sqlite3");
  const writer = new DatabaseSync(registryFile);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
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
    INSERT INTO owner_namespaces VALUES('fixture-account','fixture-namespace',1);
    PRAGMA user_version=2;
  `);

  const result = await executeNextStartDataRootRelocation(source, target, {
    onStagingReady() {
      writer
        .prepare("INSERT INTO resource_owners VALUES(?,?,?,?,?,?,?)")
        .run(
          "thread",
          "late-resource",
          "fixture-account",
          "fixture-namespace",
          null,
          1,
          1,
        );
    },
  });
  writer.close();

  assert.equal(result.status, "incomplete-relocation");
  assert.equal(result.manifest.reason, "source-changed");
  assert.equal(
    existsSync(path.join(target, "account-owner-registry-v1.sqlite3")),
    false,
  );
});

test("unknown source or target content fails closed without publishing a mixed root", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(path.join(source, "settings-v1.json"), "{}\n");
  await writeFile(path.join(source, "unknown-customer-domain.bin"), "keep\n");

  const unknownSource = await executeNextStartDataRootRelocation(
    source,
    target,
  );
  assert.equal(unknownSource.status, "incomplete-relocation");
  assert.equal(unknownSource.manifest.reason, "source-inventory-unknown");
  assert.equal(existsSync(path.join(target, "settings-v1.json")), false);

  await rm(path.join(source, "unknown-customer-domain.bin"));
  await writeFile(
    path.join(target, "unrelated-target.txt"),
    "do-not-overwrite\n",
  );
  const targetConflict = await executeNextStartDataRootRelocation(
    source,
    target,
  );
  assert.equal(targetConflict.status, "incomplete-relocation");
  assert.equal(targetConflict.manifest.reason, "target-not-empty");
  assert.equal(
    await readFile(path.join(target, "unrelated-target.txt"), "utf8"),
    "do-not-overwrite\n",
  );
});

test("recovers only its own published entries after an interrupted publish", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(
    path.join(source, "settings-v1.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
  await mkdir(path.join(source, "cw", "task-000001", "w"), { recursive: true });
  await writeFile(
    path.join(source, "cw", "task-000001", "w", "keep.txt"),
    "keep\n",
  );

  const interrupted = await executeNextStartDataRootRelocation(source, target, {
    onEntryPublished(_relative, count) {
      if (count === 1) throw new Error("simulated-publish-interruption");
    },
  });

  assert.equal(interrupted.status, "incomplete-relocation");
  assert.equal(existsSync(path.join(source, "settings-v1.json")), true);
  const recovered = await executeNextStartDataRootRelocation(source, target);
  assert.equal(
    recovered.status,
    "completed",
    JSON.stringify(recovered.manifest),
  );
  assert.equal(
    await readFile(path.join(target, "settings-v1.json"), "utf8"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
});

test("recovers an owned staging copy left by a timed-out worker before publish", async (context) => {
  const { source, target } = await fixture(context);
  const settings = `${JSON.stringify({
    schemaVersion: 2,
    settings: { revision: 1 },
  })}\n`;
  await writeFile(path.join(source, "settings-v1.json"), settings);
  const stagingName =
    ".catalyst-data-root-relocation-staging-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const staging = path.join(target, stagingName);
  await mkdir(staging);
  await writeFile(
    path.join(staging, STAGING_OWNER_FILE),
    `${JSON.stringify({
      schemaVersion: 1,
      kind: "catalyst-data-root-relocation-staging",
      sourceRoot: source,
      targetRoot: target,
      stagingName,
    })}\n`,
  );
  await writeFile(path.join(staging, "settings-v1.json"), "partial-copy");

  const retry = await executeNextStartDataRootRelocation(source, target);

  assert.equal(retry.status, "completed", JSON.stringify(retry.manifest));
  assert.equal(existsSync(staging), false);
  assert.equal(
    await readFile(path.join(target, "settings-v1.json"), "utf8"),
    settings,
  );
});

test("does not delete an unowned staging-shaped directory", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(path.join(source, "settings-v1.json"), "{}\n");
  const staging = path.join(
    target,
    ".catalyst-data-root-relocation-staging-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  );
  await mkdir(staging);
  await writeFile(path.join(staging, "customer.txt"), "keep\n");

  const retry = await executeNextStartDataRootRelocation(source, target);

  assert.equal(retry.status, "incomplete-relocation");
  assert.equal(retry.manifest.reason, "orphan-staging-unsafe");
  assert.equal(
    await readFile(path.join(staging, "customer.txt"), "utf8"),
    "keep\n",
  );
});

test("a forged journal cannot remove an arbitrary matching target path", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(
    path.join(source, "settings-v1.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
  await executeNextStartDataRootRelocation(source, target, {
    onEntryPublished() {
      throw new Error("simulated-publish-interruption");
    },
  });
  const journalFile = path.join(target, EXECUTOR_JOURNAL_FILE);
  const journal = JSON.parse(await readFile(journalFile, "utf8"));
  await writeFile(path.join(target, "arbitrary.txt"), "same-content\n");
  const arbitraryIdentity = await captureMigrationContentIdentity(target, [
    "arbitrary.txt",
  ]);
  journal.targetEntries.push("arbitrary.txt");
  journal.entries.push({
    relative: "arbitrary.txt",
    content: arbitraryIdentity.entries["arbitrary.txt"],
    state: "published",
  });
  await writeFile(journalFile, `${JSON.stringify(journal, null, 2)}\n`);

  const retry = await executeNextStartDataRootRelocation(source, target);

  assert.equal(retry.status, "incomplete-relocation");
  assert.equal(retry.manifest.reason, "executor-journal-invalid");
  assert.equal(
    await readFile(path.join(target, "arbitrary.txt"), "utf8"),
    "same-content\n",
  );
  assert.equal(existsSync(path.join(target, "settings-v1.json")), true);
  assert.equal(existsSync(journalFile), true);
  assert.equal(existsSync(path.join(source, "settings-v1.json")), true);
});

test("a forged partial completion receipt cannot hide planned source or target entries", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(
    path.join(source, "settings-v1.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
  await mkdir(path.join(source, "Local Storage"));
  await writeFile(
    path.join(source, "Local Storage", "customer.leveldb"),
    "customer\n",
  );
  const completed = await executeNextStartDataRootRelocation(source, target);
  assert.equal(completed.status, "completed");
  const manifest = completed.manifest;
  manifest.inventoryEntries = ["settings-v1.json"];
  manifest.migrationEntries = [
    {
      sourceRel: "settings-v1.json",
      targetRel: "settings-v1.json",
    },
  ];
  manifest.targetEntries = ["settings-v1.json"];
  manifest.sourceContentFingerprint = (
    await captureMigrationContentIdentity(source, manifest.inventoryEntries)
  ).fingerprint;
  manifest.targetIdentity = await captureMigrationTargetIdentity(
    target,
    manifest.targetEntries,
  );
  manifest.targetFingerprint = manifest.targetIdentity.fingerprint;
  await writeFile(
    path.join(target, MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  const retry = await executeNextStartDataRootRelocation(source, target);

  assert.equal(retry.status, "incomplete-relocation");
  assert.equal(retry.manifest.reason, "target-not-empty");
  assert.equal(
    await readFile(
      path.join(source, "Local Storage", "customer.leveldb"),
      "utf8",
    ),
    "customer\n",
  );
  assert.equal(
    await readFile(
      path.join(target, "Local Storage", "customer.leveldb"),
      "utf8",
    ),
    "customer\n",
  );
  assert.equal(existsSync(path.join(target, MANIFEST_FILE)), true);
});

test("never rolls back an interrupted target entry changed by another writer", async (context) => {
  const { source, target } = await fixture(context);
  await mkdir(path.join(source, "cw", "task-000001", "w"), { recursive: true });
  await writeFile(
    path.join(source, "cw", "task-000001", "w", "customer.txt"),
    "source\n",
  );
  await writeFile(
    path.join(source, "settings-v1.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
  let published = null;
  await executeNextStartDataRootRelocation(source, target, {
    onEntryPublished(relative) {
      published = relative;
      throw new Error("simulated-publish-interruption");
    },
  });
  assert.equal(published, "cw");
  const concurrent = path.join(target, "cw", "target-writer.txt");
  await writeFile(concurrent, "target\n");

  const retry = await executeNextStartDataRootRelocation(source, target);

  assert.equal(retry.status, "incomplete-relocation");
  assert.equal(retry.manifest.reason, "published-target-changed");
  assert.equal(await readFile(concurrent, "utf8"), "target\n");
  assert.equal(
    await readFile(
      path.join(source, "cw", "task-000001", "w", "customer.txt"),
      "utf8",
    ),
    "source\n",
  );
});

test("leaves retired IB-Tools residue behind without blocking current data relocation", async (context) => {
  const { source, target } = await fixture(context);
  await writeFile(
    path.join(source, "settings-v1.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      settings: { revision: 1 },
    })}\n`,
  );
  await mkdir(path.join(source, "runtime", "evidencefs"), { recursive: true });
  await mkdir(path.join(source, "runtime", "catalyst-uploads"), {
    recursive: true,
  });
  await mkdir(path.join(source, "runtime", "catalyst-workspaces"), {
    recursive: true,
  });
  await mkdir(path.join(source, "runtime", "agent-workspace"), {
    recursive: true,
  });
  await writeFile(
    path.join(source, "runtime", "evidencefs", "atom.json"),
    '{"legacy":true}\n',
  );
  await writeFile(
    path.join(source, "runtime", "catalyst-uploads", "old.pdf"),
    "PDF\n",
  );
  for (const name of [
    "market-data.sqlite",
    "market-data.sqlite-wal",
    "market-data.sqlite-shm",
  ]) {
    await writeFile(path.join(source, "runtime", name), `${name}-fixture\n`);
  }

  const result = await executeNextStartDataRootRelocation(source, target);

  assert.equal(result.status, "completed", JSON.stringify(result.manifest));
  assert.deepEqual(result.manifest.deferredCompatibility, []);
  assert.equal(result.manifest.reclaimSafe, false);
  assert.equal(existsSync(path.join(target, "runtime", "evidencefs")), false);
  assert.equal(
    existsSync(path.join(target, "runtime", "catalyst-uploads")),
    false,
  );
  assert.equal(
    existsSync(path.join(target, "runtime", "catalyst-workspaces")),
    false,
  );
  assert.equal(
    existsSync(path.join(target, "runtime", "agent-workspace")),
    false,
  );
  assert.equal(
    existsSync(path.join(target, "runtime", "market-data.sqlite-wal")),
    false,
  );
  assert.equal(
    existsSync(path.join(source, "runtime", "evidencefs", "atom.json")),
    true,
  );
  assert.equal(
    existsSync(path.join(source, "runtime", "market-data.sqlite-wal")),
    true,
  );
  assert.equal(
    existsSync(path.join(source, "runtime", "catalyst-uploads", "old.pdf")),
    true,
  );
});

test("does not activate an empty target for a retired-only IB-Tools root", async (context) => {
  const { source, target } = await fixture(context);
  await mkdir(path.join(source, "runtime", "agent-workspace"), {
    recursive: true,
  });
  await writeFile(
    path.join(source, "runtime", "agent-workspace", "retired.txt"),
    "retired\n",
  );

  const result = await executeNextStartDataRootRelocation(source, target);

  assert.equal(result.status, "incomplete-relocation");
  assert.equal(result.manifest.reason, "source-empty");
  assert.equal(existsSync(path.join(target, "runtime")), false);
  assert.equal(
    await readFile(
      path.join(source, "runtime", "agent-workspace", "retired.txt"),
      "utf8",
    ),
    "retired\n",
  );
});

test("a source change after staging prevents every target publication", async (context) => {
  const { source, target } = await fixture(context);
  const settings = path.join(source, "settings-v1.json");
  await writeFile(
    settings,
    `${JSON.stringify({ schemaVersion: 2, settings: { revision: 1 } })}\n`,
  );

  const result = await executeNextStartDataRootRelocation(source, target, {
    async onStagingReady() {
      await writeFile(
        settings,
        `${JSON.stringify({ schemaVersion: 2, settings: { revision: 2 } })}\n`,
      );
    },
  });

  assert.equal(result.status, "incomplete-relocation");
  assert.equal(result.manifest.reason, "source-changed");
  assert.equal(existsSync(path.join(target, "settings-v1.json")), false);
  assert.equal(
    JSON.parse(await readFile(settings, "utf8")).settings.revision,
    2,
  );
});
