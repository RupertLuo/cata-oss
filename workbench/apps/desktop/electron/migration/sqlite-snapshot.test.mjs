import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { snapshotKnownSqliteDatabases } from "./sqlite-snapshot.mjs";

async function fixture(context) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "catalyst-sqlite-snapshot-"));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const source = path.join(parent, "source");
  const staging = path.join(parent, "staging");
  await Promise.all([mkdir(source), mkdir(staging)]);
  const sourceRoot = await realpath(source);
  const stagingRoot = await realpath(staging);
  return { source: sourceRoot, staging: stagingRoot, sourceRoot, stagingRoot };
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Recovery drill: production logical snapshot plus real SQLite reopen in isolated roots.
// This proves recoverable database bytes, not Runtime history/resume or a full-root restore.
test("a verified history snapshot reopens after source corruption without rewriting the evidence", async (context) => {
  const root = await fixture(context);
  const relative = path.join("runtime", "agent-home", "state_5.sqlite");
  const sourceFile = path.join(root.source, relative);
  await mkdir(path.dirname(sourceFile), { recursive: true });
  const database = new DatabaseSync(sourceFile);
  try {
    database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, preview TEXT)");
    database.prepare("INSERT INTO threads VALUES (?, ?)").run("synthetic-thread", "synthetic history");
  } finally {
    database.close();
  }

  const snapshot = await snapshotKnownSqliteDatabases(root);
  assert.equal(snapshot.status, "ok");
  assert.equal(snapshot.snapshots[0].counts.threads, 1);
  const backupFile = path.join(root.staging, relative);
  const backupDigest = digest(await readFile(backupFile));

  // Deliberately corrupt only the synthetic source after its writer is closed.
  const damaged = Buffer.from("deliberately corrupted synthetic SQLite header");
  await writeFile(sourceFile, damaged);
  const rejectedStaging = path.join(path.dirname(root.source), "rejected-staging");
  await mkdir(rejectedStaging);
  const rejected = await snapshotKnownSqliteDatabases({
    sourceRoot: root.source, stagingRoot: rejectedStaging,
  });
  assert.equal(rejected.status, "blocked");
  assert.deepEqual(await readFile(sourceFile), damaged);
  assert.equal(digest(await readFile(backupFile)), backupDigest);

  const restoredFile = path.join(path.dirname(root.source), "restored", relative);
  await mkdir(path.dirname(restoredFile), { recursive: true });
  await copyFile(backupFile, restoredFile);
  const restored = new DatabaseSync(restoredFile, { readOnly: true });
  try {
    assert.equal(restored.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const row = restored.prepare("SELECT id, preview FROM threads").get();
    assert.equal(row.id, "synthetic-thread");
    assert.equal(row.preview, "synthetic history");
  } finally {
    restored.close();
  }
  assert.deepEqual(await readFile(sourceFile), damaged);
  assert.equal(digest(await readFile(backupFile)), backupDigest);
});

test("backs up committed WAL rows without modifying source database bytes", async (context) => {
  const root = await fixture(context);
  const sourceFile = path.join(root.source, "automations-v1.sqlite3");
  const writer = new DatabaseSync(sourceFile);
  writer.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE automation_definitions(id TEXT PRIMARY KEY,draft_json TEXT);
    CREATE TABLE automation_runs(id TEXT PRIMARY KEY,execution_draft_json TEXT);
    CREATE TABLE automation_mutation_receipts(
      request_id_hash BLOB,intent_fingerprint_hash BLOB,owner_scope_hash BLOB,state TEXT,
      UNIQUE(owner_scope_hash,request_id_hash)
    );
    CREATE TABLE automation_mutation_deliveries(
      recovery_id TEXT PRIMARY KEY,owner_scope_hash BLOB,request_id_hash BLOB,
      automation_id TEXT,operation TEXT,created_at_ms INTEGER,acknowledged_at_ms INTEGER,
      FOREIGN KEY(owner_scope_hash,request_id_hash)
        REFERENCES automation_mutation_receipts(owner_scope_hash,request_id_hash)
    );
    INSERT INTO automation_definitions VALUES('a','{}');
    INSERT INTO automation_runs VALUES('r','{}');
    PRAGMA user_version=8;
  `);
  writer.prepare("INSERT INTO automation_mutation_receipts VALUES(?,?,?,?)").run(
    Buffer.from("SECRET-AUTOMATION-REQUEST-HASH"),
    Buffer.from("SECRET-AUTOMATION-INTENT-HASH"),
    Buffer.from("SECRET-AUTOMATION-OWNER-SCOPE"),
    "committed",
  );
  const insertDelivery = writer.prepare(
    "INSERT INTO automation_mutation_deliveries VALUES(?,?,?,?,?,?,?)",
  );
  insertDelivery.run(
    "SECRET-PENDING-RECOVERY-ID",
    Buffer.from("SECRET-AUTOMATION-OWNER-SCOPE"),
    Buffer.from("SECRET-AUTOMATION-REQUEST-HASH"),
    "a",
    "create",
    1,
    null,
  );
  insertDelivery.run(
    "SECRET-ACKED-RECOVERY-ID",
    Buffer.from("SECRET-AUTOMATION-OWNER-SCOPE"),
    Buffer.from("SECRET-AUTOMATION-REQUEST-HASH"),
    "a",
    "create",
    1,
    2,
  );
  const beforeMain = digest(await readFile(sourceFile));
  const beforeWal = digest(await readFile(`${sourceFile}-wal`));

  const result = await snapshotKnownSqliteDatabases(root);
  assert.equal(result.status, "ok");
  assert.equal(result.snapshots.length, 1);
  assert.deepEqual(result.snapshots[0].counts, {
    automation_definitions: 1,
    automation_runs: 1,
    automation_mutation_receipts: 1,
    automation_mutation_deliveries: 2,
  });
  for (const secret of [
    "SECRET-AUTOMATION-REQUEST-HASH",
    "SECRET-AUTOMATION-INTENT-HASH",
    "SECRET-AUTOMATION-OWNER-SCOPE",
    "SECRET-PENDING-RECOVERY-ID",
    "SECRET-ACKED-RECOVERY-ID",
  ]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
  assert.equal(digest(await readFile(sourceFile)), beforeMain);
  assert.equal(digest(await readFile(`${sourceFile}-wal`)), beforeWal);
  const copied = new DatabaseSync(path.join(root.staging, "automations-v1.sqlite3"), { readOnly: true });
  assert.equal(copied.prepare("SELECT COUNT(*) AS count FROM automation_definitions").get().count, 1);
  assert.equal(
    copied.prepare("SELECT COUNT(*) AS count FROM automation_mutation_receipts").get().count,
    1,
  );
  assert.equal(
    copied.prepare("SELECT COUNT(*) AS count FROM automation_mutation_deliveries").get().count,
    2,
  );
  copied.close();
  writer.close();
});

test("requires each automation recovery table from its schema version", async (context) => {
  const root = await fixture(context);
  for (const fixtureCase of ["v6", "v7-missing", "v7", "v8-missing"]) {
    const source = path.join(root.source, fixtureCase);
    const staging = path.join(root.staging, fixtureCase);
    await Promise.all([mkdir(source), mkdir(staging)]);
    const writer = new DatabaseSync(path.join(source, "automations-v1.sqlite3"));
    writer.exec(`
      CREATE TABLE automation_definitions(id TEXT);
      CREATE TABLE automation_runs(id TEXT);
      ${fixtureCase === "v7" || fixtureCase === "v8-missing"
    ? "CREATE TABLE automation_mutation_receipts(owner_scope_hash BLOB);"
    : ""}
      PRAGMA user_version=${fixtureCase === "v6" ? 6 : fixtureCase.startsWith("v7") ? 7 : 8};
    `);
    if (fixtureCase === "v7") {
      writer.exec("INSERT INTO automation_mutation_receipts VALUES(X'01');");
    }
    writer.close();

    const result = await snapshotKnownSqliteDatabases({ sourceRoot: source, stagingRoot: staging });
    if (fixtureCase === "v6" || fixtureCase === "v7") {
      assert.equal(result.status, "ok");
      assert.deepEqual(result.snapshots[0].counts, {
        automation_definitions: 0,
        automation_runs: 0,
        automation_mutation_receipts: fixtureCase === "v7" ? 1 : 0,
        automation_mutation_deliveries: fixtureCase === "v7" ? 1 : 0,
      });
    } else {
      assert.equal(result.status, "blocked");
      assert.equal(result.block.reason, "sqlite-schema-unsupported");
    }
  }
});

test("snapshots the owner registry using only aggregate redacted evidence", async (context) => {
  const root = await fixture(context);
  const sourceFile = path.join(root.source, "account-owner-registry-v1.sqlite3");
  const writer = new DatabaseSync(sourceFile);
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
    CREATE TABLE workspace_mutation_receipts(
      request_id_hash BLOB,operation TEXT,resource_kind TEXT,resource_id TEXT,
      intent_fingerprint_hash BLOB,owner_scope_key BLOB,origin_epoch INTEGER,
      state TEXT,prepared_at INTEGER,committed_at INTEGER
    );
    PRAGMA user_version=4;
  `);
  writer.prepare("INSERT INTO owner_namespaces VALUES(?,?,?)")
    .run("SECRET-ACCOUNT", "SECRET-NAMESPACE", 1);
  writer.prepare("INSERT INTO resource_owners VALUES(?,?,?,?,?,?,?)")
    .run("thread", "SECRET-RESOURCE", "SECRET-ACCOUNT", "SECRET-NAMESPACE", null, 1, 1);
  writer.prepare("INSERT INTO legacy_claim_receipts VALUES(?,?,?,?,?,?)")
    .run("unowned-legacy-v1", "SECRET-ACCOUNT", "SECRET-NAMESPACE", 1, 1, 1);
  writer.prepare("INSERT INTO workspace_mutation_receipts VALUES(?,?,?,?,?,?,?,?,?,?)").run(
    Buffer.from("SECRET-REQUEST-HASH"),
    "project.open",
    "runtime_project",
    "SECRET-RECEIPT-RESOURCE",
    Buffer.from("SECRET-INTENT-HASH"),
    Buffer.from("SECRET-OWNER-SCOPE"),
    7,
    "committed",
    1,
    2,
  );

  const result = await snapshotKnownSqliteDatabases(root);
  writer.close();

  assert.equal(result.status, "ok");
  const snapshot = result.snapshots.find(({ relativePath }) => (
    relativePath === "account-owner-registry-v1.sqlite3"
  ));
  assert.deepEqual(snapshot.counts, {
    owner_namespaces: 1,
    resource_owners: 1,
    legacy_claim_receipts: 1,
    legacy_claim_policy: 0,
    workspace_mutation_receipts: 1,
  });
  assert.equal(snapshot.quickCheck, "ok");
  assert.equal(snapshot.schemaVersion, 4);
  for (const secret of [
    "SECRET-ACCOUNT", "SECRET-NAMESPACE", "SECRET-RESOURCE",
    "SECRET-RECEIPT-RESOURCE", "SECRET-REQUEST-HASH", "SECRET-INTENT-HASH",
    "SECRET-OWNER-SCOPE",
  ]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test("keeps v2 and v3 owner registries snapshot-compatible", async (context) => {
  const root = await fixture(context);
  for (const version of [2, 3]) {
    const source = path.join(root.source, `v${version}`);
    const staging = path.join(root.staging, `v${version}`);
    await Promise.all([mkdir(source), mkdir(staging)]);
    const writer = new DatabaseSync(path.join(source, "account-owner-registry-v1.sqlite3"));
    writer.exec(`
      CREATE TABLE owner_namespaces(account_id TEXT);
      CREATE TABLE resource_owners(resource_id TEXT);
      CREATE TABLE legacy_claim_receipts(claim_key TEXT);
      CREATE TABLE legacy_claim_policy(claim_key TEXT);
      PRAGMA user_version=${version};
    `);
    writer.close();

    const result = await snapshotKnownSqliteDatabases({ sourceRoot: source, stagingRoot: staging });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.snapshots[0].counts, {
      owner_namespaces: 0,
      resource_owners: 0,
      legacy_claim_receipts: 0,
      legacy_claim_policy: 0,
      workspace_mutation_receipts: 0,
    });
  }
});

test("rejects unknown SQLite databases and sidecars", async (context) => {
  const root = await fixture(context);
  await writeFile(path.join(root.source, "unknown.sqlite3"), "unknown");
  const unknown = await snapshotKnownSqliteDatabases(root);
  assert.equal(unknown.status, "blocked");
  assert.equal(unknown.block.reason, "sqlite-database-unknown");

  await rm(path.join(root.source, "unknown.sqlite3"));
  const file = path.join(root.source, "automations-v1.sqlite3");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE automation_definitions(id); CREATE TABLE automation_runs(id)");
  db.close();
  await writeFile(`${file}-journal`, "unresolved");
  const sidecar = await snapshotKnownSqliteDatabases(root);
  assert.equal(sidecar.status, "blocked");
  assert.equal(sidecar.block.reason, "sqlite-sidecar-unknown");
});

test("rejects a symlink anywhere in a scanned SQLite scope", async (context) => {
  const root = await fixture(context);
  const outside = path.join(path.dirname(root.source), "outside.sqlite3");
  await writeFile(outside, "outside");
  await mkdir(path.join(root.source, "meetings"));
  await symlink(outside, path.join(root.source, "meetings", "meeting-v1.sqlite3"));
  const result = await snapshotKnownSqliteDatabases(root);
  assert.equal(result.status, "blocked");
  assert.equal(result.block.reason, "source-symlink");
});

test("snapshots the legacy WeChat store and permits only a sidecar-free superseded generation", async (context) => {
  const root = await fixture(context);
  await mkdir(path.join(root.source, "selected-channel", "wechat"), { recursive: true });
  const legacy = path.join(root.source, "selected-channel", "selected-channel-v1.sqlite3");
  const database = new DatabaseSync(legacy);
  database.exec(`
    CREATE TABLE wechat_categories(id TEXT);
    CREATE TABLE wechat_accounts(id TEXT);
    CREATE TABLE wechat_articles(id TEXT);
    INSERT INTO wechat_articles VALUES('article');
  `);
  database.close();
  const superseded = path.join(
    root.source,
    "selected-channel",
    "wechat",
    "wechat-v1.superseded.sqlite3",
  );
  await writeFile(superseded, "frozen-generation");

  const result = await snapshotKnownSqliteDatabases(root);
  assert.equal(result.status, "ok");
  const snapshot = result.snapshots.find((entry) => (
    entry.relativePath === "selected-channel/selected-channel-v1.sqlite3"
  ));
  assert.equal(snapshot.counts.wechat_articles, 1);
  assert.equal(
    await readFile(path.join(root.staging, "selected-channel", "selected-channel-v1.sqlite3"))
      .then((bytes) => bytes.length > 0),
    true,
  );

  await writeFile(`${superseded}-wal`, "unexpected-sidecar");
  const secondStaging = path.join(path.dirname(root.staging), "second-staging");
  await mkdir(secondStaging);
  const blocked = await snapshotKnownSqliteDatabases({
    sourceRoot: root.source,
    stagingRoot: await realpath(secondStaging),
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.block.reason, "sqlite-sidecar-unknown");
});
