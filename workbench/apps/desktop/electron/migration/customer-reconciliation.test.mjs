import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  buildCustomerReconciliationReport,
  compareCustomerReconciliationReports,
} from "./customer-reconciliation.mjs";

async function customerFixture(context, name) {
  const parent = await mkdtemp(path.join(os.tmpdir(), `catalyst-customer-${name}-`));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const root = await realpath(parent);
  const workspace = path.join(root, "cw", "task-000001", "w");
  const rollout = path.join(root, "runtime", "agent-home", "sessions", "thread.jsonl");
  const artifact = path.join(workspace, "report.pdf");
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(path.dirname(rollout), { recursive: true }),
  ]);
  await writeFile(rollout, [
    JSON.stringify({ type: "session_meta", payload: { id: "fixture-thread" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: "SECRET PROMPT" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: "SECRET ANSWER" } }),
    "",
  ].join("\n"));
  await writeFile(artifact, "%PDF-fixture");
  await writeFile(path.join(root, "runtime", "agent-home", "product-session.json"), "SECRET_SESSION");
  await writeFile(
    path.join(root, "product-account-authority-v1.json"),
    JSON.stringify({ schema: 1, epoch: 7, state: "active", accountId: "SECRET_ACCOUNT" }),
  );
  await writeFile(
    path.join(root, "product-account-authority-v1.json.previous"),
    JSON.stringify({ schema: 1, epoch: 6, state: "active", accountId: "SECRET_PREVIOUS_ACCOUNT" }),
  );

  let ownerRegistry = new DatabaseSync(path.join(root, "account-owner-registry-v1.sqlite3"));
  ownerRegistry.exec(`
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
  ownerRegistry.prepare("INSERT INTO owner_namespaces VALUES(?,?,?)")
    .run("SECRET_ACCOUNT", "SECRET_NAMESPACE", 1);
  ownerRegistry.prepare("INSERT INTO resource_owners VALUES(?,?,?,?,?,?,?)")
    .run("thread", "SECRET_RESOURCE", "SECRET_ACCOUNT", "SECRET_NAMESPACE", null, 1, 1);
  ownerRegistry.prepare("INSERT INTO legacy_claim_receipts VALUES(?,?,?,?,?,?)")
    .run("unowned-legacy-v1", "SECRET_ACCOUNT", "SECRET_NAMESPACE", 1, 1, 1);
  ownerRegistry.prepare("INSERT INTO workspace_mutation_receipts VALUES(?,?,?,?,?,?,?,?,?,?)").run(
    Buffer.from("SECRET_RECEIPT_REQUEST_HASH"),
    "project.open",
    "runtime_project",
    "SECRET_RECEIPT_RESOURCE",
    Buffer.from("SECRET_RECEIPT_INTENT_HASH"),
    Buffer.from("SECRET_RECEIPT_OWNER_SCOPE"),
    7,
    "committed",
    1,
    2,
  );
  ownerRegistry.close();

  let db = new DatabaseSync(path.join(root, "runtime", "agent-home", "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("fixture-thread", workspace, rollout);
  db.close();

  await mkdir(path.join(root, "meetings"));
  db = new DatabaseSync(path.join(root, "meetings", "meeting-v1.sqlite3"));
  db.exec(`
    CREATE TABLE meetings(meeting_id TEXT,workspace_path TEXT);
    CREATE TABLE live_sessions(state TEXT);
    CREATE TABLE segments(segment_id TEXT);
    CREATE TABLE sources(id TEXT,relative_path TEXT);
    CREATE TABLE jobs(state TEXT,completed_at_ms INTEGER);
    CREATE TABLE job_turns(job_id TEXT,turn_id TEXT);
    CREATE TABLE transcripts(id TEXT,markdown_relative_path TEXT,json_relative_path TEXT);
    CREATE TABLE minute_versions(id TEXT,relative_path TEXT);
    INSERT INTO meetings VALUES('meeting', '${workspace.replaceAll("'", "''")}');
    INSERT INTO live_sessions VALUES('interrupted');
    INSERT INTO jobs VALUES('interrupted',NULL);
  `);
  db.close();

  db = new DatabaseSync(path.join(root, "automations-v1.sqlite3"));
  db.exec(`
    CREATE TABLE automation_definitions(id TEXT,draft_json TEXT);
    CREATE TABLE automation_runs(id TEXT,execution_draft_json TEXT,completed_at_ms INTEGER);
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
    PRAGMA user_version=8;
  `);
  db.prepare("INSERT INTO automation_definitions VALUES(?,?)")
    .run("automation", JSON.stringify({ workspace, prompt: "SECRET AUTOMATION" }));
  db.prepare("INSERT INTO automation_runs VALUES(?,?,NULL)")
    .run("run", JSON.stringify({ workspace, prompt: "SECRET AUTOMATION" }));
  db.prepare("INSERT INTO automation_mutation_receipts VALUES(?,?,?,?)").run(
    Buffer.from("SECRET_AUTOMATION_RECEIPT_REQUEST_HASH"),
    Buffer.from("SECRET_AUTOMATION_RECEIPT_INTENT_HASH"),
    Buffer.from("SECRET_AUTOMATION_RECEIPT_OWNER_SCOPE"),
    "committed",
  );
  const insertDelivery = db.prepare(
    "INSERT INTO automation_mutation_deliveries VALUES(?,?,?,?,?,?,?)",
  );
  insertDelivery.run(
    "SECRET_AUTOMATION_PENDING_RECOVERY_ID",
    Buffer.from("SECRET_AUTOMATION_RECEIPT_OWNER_SCOPE"),
    Buffer.from("SECRET_AUTOMATION_RECEIPT_REQUEST_HASH"),
    "automation",
    "create",
    1,
    null,
  );
  insertDelivery.run(
    "SECRET_AUTOMATION_ACKED_RECOVERY_ID",
    Buffer.from("SECRET_AUTOMATION_RECEIPT_OWNER_SCOPE"),
    Buffer.from("SECRET_AUTOMATION_RECEIPT_REQUEST_HASH"),
    "automation",
    "create",
    1,
    2,
  );
  db.close();

  await writeFile(path.join(root, "settings-v1.json"), JSON.stringify({
    schemaVersion: 2,
    settings: { revision: 7, appearance: {}, privacy: {}, permissions: {} },
  }));

  const wechat = path.join(root, "selected-channel", "wechat");
  await mkdir(wechat, { recursive: true });
  db = new DatabaseSync(path.join(wechat, "wechat-v1.sqlite3"));
  db.exec(`
    CREATE TABLE wechat_categories(id TEXT);
    CREATE TABLE wechat_accounts(id TEXT);
    CREATE TABLE wechat_articles(id TEXT);
    INSERT INTO wechat_articles VALUES('article');
  `);
  db.close();

  const templates = path.join(root, "ppt-pro-v1", "templates");
  await mkdir(path.join(templates, "sources"), { recursive: true });
  await writeFile(path.join(templates, "index.json"), JSON.stringify({
    templates: [{ id: "template-fixture" }],
  }));
  await writeFile(path.join(templates, "sources", "template-fixture.pptx"), "PPTX-fixture");

  return { root, artifact };
}

test("emits a content-free customer reconciliation report and compares equivalent roots", async (context) => {
  const beforeFixture = await customerFixture(context, "before");
  const afterFixture = await customerFixture(context, "after");
  const before = buildCustomerReconciliationReport({
    root: beforeFixture.root,
    accountState: "active",
    criticalFiles: [{ label: "primary-artifact", path: beforeFixture.artifact }],
  });
  const after = buildCustomerReconciliationReport({
    root: afterFixture.root,
    accountState: "degraded",
    criticalFiles: [{ label: "primary-artifact", path: afterFixture.artifact }],
  });
  assert.equal(before.status, "ok");
  assert.equal(before.domains.threads.counts.threads, 1);
  assert.equal(before.domains.threads.messages, 2);
  assert.equal(before.domains.threads.resumePrerequisitesOpenable, 1);
  assert.equal(before.domains.meetings.interruptedOrActiveLiveRecords, 1);
  assert.equal(before.domains.automations.unfinishedRuns, 1);
  assert.deepEqual(before.domains.automations.counts, {
    automation_definitions: 1,
    automation_runs: 1,
    automation_mutation_receipts: 1,
    automation_mutation_deliveries: 2,
  });
  assert.equal(before.domains.selectedChannel.wechat.counts.wechat_articles, 1);
  assert.equal(before.domains.pptPro.templates, 1);
  assert.equal(before.domains.account.sessionFile, "present");
  assert.deepEqual(before.domains.account.ownerRegistry.counts, {
    owner_namespaces: 1,
    resource_owners: 1,
    legacy_claim_receipts: 1,
    legacy_claim_policy: 0,
    workspace_mutation_receipts: 1,
  });
  assert.equal(before.domains.account.authorityFiles.current.present, true);
  assert.equal(typeof before.domains.account.authorityFiles.current.sha256, "string");
  assert.equal(compareCustomerReconciliationReports(before, after).compatible, true);

  const serialized = JSON.stringify(before);
  for (const secret of [
    "SECRET PROMPT", "SECRET ANSWER", "SECRET_SESSION", "SECRET AUTOMATION",
    "SECRET_ACCOUNT", "SECRET_PREVIOUS_ACCOUNT", "SECRET_NAMESPACE", "SECRET_RESOURCE",
    "SECRET_RECEIPT_REQUEST_HASH", "SECRET_RECEIPT_RESOURCE",
    "SECRET_RECEIPT_INTENT_HASH", "SECRET_RECEIPT_OWNER_SCOPE",
    "SECRET_AUTOMATION_RECEIPT_REQUEST_HASH", "SECRET_AUTOMATION_RECEIPT_INTENT_HASH",
    "SECRET_AUTOMATION_RECEIPT_OWNER_SCOPE",
    "SECRET_AUTOMATION_PENDING_RECOVERY_ID", "SECRET_AUTOMATION_ACKED_RECOVERY_ID",
  ]) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal(serialized.includes(beforeFixture.root), false);
});

test("treats v6 and an empty v7 automation receipt table as equivalent", async (context) => {
  const beforeFixture = await customerFixture(context, "automation-v6");
  const afterFixture = await customerFixture(context, "automation-v7-empty");
  const beforeDatabase = new DatabaseSync(path.join(beforeFixture.root, "automations-v1.sqlite3"));
  beforeDatabase.exec(`
    DROP TABLE automation_mutation_deliveries;
    DROP TABLE automation_mutation_receipts;
    PRAGMA user_version=6;
  `);
  beforeDatabase.close();
  const afterDatabase = new DatabaseSync(path.join(afterFixture.root, "automations-v1.sqlite3"));
  afterDatabase.exec(`
    DROP TABLE automation_mutation_deliveries;
    DELETE FROM automation_mutation_receipts;
    PRAGMA user_version=7;
  `);
  afterDatabase.close();

  const before = buildCustomerReconciliationReport({ root: beforeFixture.root });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root });
  assert.equal(before.status, "ok");
  assert.equal(after.status, "ok");
  assert.equal(before.domains.automations.schemaVersion, 6);
  assert.equal(after.domains.automations.schemaVersion, 7);
  assert.equal(before.domains.automations.counts.automation_mutation_receipts, 0);
  assert.equal(after.domains.automations.counts.automation_mutation_receipts, 0);
  assert.equal(before.domains.automations.counts.automation_mutation_deliveries, 0);
  assert.equal(after.domains.automations.counts.automation_mutation_deliveries, 0);
  assert.equal(compareCustomerReconciliationReports(before, after).compatible, true);
});

test("treats v7 receipts and their v8 acknowledged delivery backfill as equivalent", async (context) => {
  const beforeFixture = await customerFixture(context, "automation-v7");
  const afterFixture = await customerFixture(context, "automation-v8-empty");
  const beforeDatabase = new DatabaseSync(path.join(beforeFixture.root, "automations-v1.sqlite3"));
  beforeDatabase.exec("DROP TABLE automation_mutation_deliveries; PRAGMA user_version=7;");
  beforeDatabase.close();
  const afterDatabase = new DatabaseSync(path.join(afterFixture.root, "automations-v1.sqlite3"));
  afterDatabase.exec(`
    DELETE FROM automation_mutation_deliveries;
    INSERT INTO automation_mutation_deliveries
      (recovery_id, owner_scope_hash, request_id_hash, automation_id, operation,
       created_at_ms, acknowledged_at_ms)
    SELECT 'migration-ack', owner_scope_hash, request_id_hash,
           'automation', 'create', 1, 1
      FROM automation_mutation_receipts;
  `);
  afterDatabase.close();

  const before = buildCustomerReconciliationReport({ root: beforeFixture.root });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root });
  assert.equal(before.status, "ok");
  assert.equal(after.status, "ok");
  assert.equal(before.domains.automations.schemaVersion, 7);
  assert.equal(after.domains.automations.schemaVersion, 8);
  assert.equal(before.domains.automations.counts.automation_mutation_deliveries, 1);
  assert.equal(after.domains.automations.counts.automation_mutation_deliveries, 1);
  assert.equal(compareCustomerReconciliationReports(before, after).compatible, true);
});

test("blocks a v8 automation database without its delivery table", async (context) => {
  const fixture = await customerFixture(context, "automation-v8-missing-delivery");
  const database = new DatabaseSync(path.join(fixture.root, "automations-v1.sqlite3"));
  database.exec("DROP TABLE automation_mutation_deliveries;");
  database.close();

  const report = buildCustomerReconciliationReport({ root: fixture.root });
  assert.equal(report.status, "blocked");
  assert.equal(report.domains.automations.readable, false);
  assert.ok(report.failures.includes("automations"));
});

test("detects automation receipt count loss", async (context) => {
  const beforeFixture = await customerFixture(context, "automation-receipt-before");
  const afterFixture = await customerFixture(context, "automation-receipt-after");
  const afterDatabase = new DatabaseSync(path.join(afterFixture.root, "automations-v1.sqlite3"));
  afterDatabase.exec("PRAGMA foreign_keys=OFF; DELETE FROM automation_mutation_receipts;");
  afterDatabase.close();

  const before = buildCustomerReconciliationReport({ root: beforeFixture.root });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root });
  const compared = compareCustomerReconciliationReports(before, after);
  assert.equal(compared.compatible, false);
  assert.ok(compared.mismatches.includes("automations"));
});

test("detects automation delivery count loss", async (context) => {
  const beforeFixture = await customerFixture(context, "automation-delivery-before");
  const afterFixture = await customerFixture(context, "automation-delivery-after");
  const afterDatabase = new DatabaseSync(path.join(afterFixture.root, "automations-v1.sqlite3"));
  afterDatabase.exec("DELETE FROM automation_mutation_deliveries WHERE acknowledged_at_ms IS NULL;");
  afterDatabase.close();

  const before = buildCustomerReconciliationReport({ root: beforeFixture.root });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root });
  const compared = compareCustomerReconciliationReports(before, after);
  assert.equal(compared.compatible, false);
  assert.ok(compared.mismatches.includes("automations"));
});

test("treats v3 and an empty v4 owner receipt table as equivalent", async (context) => {
  const beforeFixture = await customerFixture(context, "owner-v3");
  const afterFixture = await customerFixture(context, "owner-v4-empty");
  const beforeRegistry = new DatabaseSync(
    path.join(beforeFixture.root, "account-owner-registry-v1.sqlite3"),
  );
  beforeRegistry.exec("DROP TABLE workspace_mutation_receipts; PRAGMA user_version=3;");
  beforeRegistry.close();
  const afterRegistry = new DatabaseSync(
    path.join(afterFixture.root, "account-owner-registry-v1.sqlite3"),
  );
  afterRegistry.exec("DELETE FROM workspace_mutation_receipts;");
  afterRegistry.close();

  const before = buildCustomerReconciliationReport({ root: beforeFixture.root });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root });
  assert.equal(before.status, "ok");
  assert.equal(after.status, "ok");
  assert.equal(before.domains.account.ownerRegistry.schemaVersion, 3);
  assert.equal(after.domains.account.ownerRegistry.schemaVersion, 4);
  assert.equal(before.domains.account.ownerRegistry.counts.workspace_mutation_receipts, 0);
  assert.equal(after.domains.account.ownerRegistry.counts.workspace_mutation_receipts, 0);
  assert.equal(compareCustomerReconciliationReports(before, after).compatible, true);
});

test("reports a missing critical artifact and account-session regression", async (context) => {
  const fixture = await customerFixture(context, "regression");
  const before = buildCustomerReconciliationReport({
    root: fixture.root,
    accountState: "active",
    criticalFiles: [{ label: "primary-artifact", path: fixture.artifact }],
  });
  await rm(fixture.artifact);
  await rm(path.join(fixture.root, "runtime", "agent-home", "product-session.json"));
  const after = buildCustomerReconciliationReport({
    root: fixture.root,
    accountState: "signedOut",
    criticalFiles: [{ label: "primary-artifact", path: fixture.artifact }],
  });
  const compared = compareCustomerReconciliationReports(before, after);
  assert.equal(compared.compatible, false);
  assert.ok(compared.mismatches.includes("criticalFiles"));
  assert.ok(compared.mismatches.includes("account.sessionFile"));
  assert.ok(compared.mismatches.includes("account.state"));
});

test("checks final logical paths against their physical staging copies before publish", async (context) => {
  const fixture = await customerFixture(context, "staging");
  const finalRoot = path.join(path.dirname(fixture.root), "final-customer-root");
  const database = new DatabaseSync(
    path.join(fixture.root, "runtime", "agent-home", "state_5.sqlite"),
  );
  database.prepare("UPDATE threads SET cwd=?,rollout_path=?").run(
    path.join(finalRoot, "cw", "task-000001", "w"),
    path.join(finalRoot, "runtime", "agent-home", "sessions", "thread.jsonl"),
  );
  database.close();
  const report = buildCustomerReconciliationReport({
    root: fixture.root,
    logicalRoot: finalRoot,
    accountState: "active",
  });
  assert.equal(report.status, "ok");
  assert.equal(report.domains.threads.resumePrerequisitesOpenable, 1);
});

test("detects live transcript row loss from schema v5 meeting storage", async (context) => {
  const beforeFixture = await customerFixture(context, "meeting-transcript-before");
  const afterFixture = await customerFixture(context, "meeting-transcript-after");
  for (const [fixture, includeRow] of [[beforeFixture, true], [afterFixture, false]]) {
    const database = new DatabaseSync(path.join(fixture.root, "meetings", "meeting-v1.sqlite3"));
    database.exec(`
      CREATE TABLE live_transcript_segments(meeting_id TEXT,sequence INTEGER);
      PRAGMA user_version=5;
    `);
    if (includeRow) database.exec("INSERT INTO live_transcript_segments VALUES('meeting',0)");
    database.close();
  }

  const before = buildCustomerReconciliationReport({
    root: beforeFixture.root,
    accountState: "active",
  });
  const after = buildCustomerReconciliationReport({
    root: afterFixture.root,
    accountState: "active",
  });
  const compared = compareCustomerReconciliationReports(before, after);
  assert.equal(compared.compatible, false);
  assert.ok(compared.mismatches.includes("meetings"));
});

test("treats schema v4 meeting transcript count as an implicit zero", async (context) => {
  const beforeFixture = await customerFixture(context, "meeting-v4-before");
  const afterFixture = await customerFixture(context, "meeting-v4-after");
  for (const fixture of [beforeFixture, afterFixture]) {
    const database = new DatabaseSync(path.join(fixture.root, "meetings", "meeting-v1.sqlite3"));
    database.exec("PRAGMA user_version=4;");
    database.close();
  }
  const before = buildCustomerReconciliationReport({ root: beforeFixture.root, accountState: "active" });
  const after = buildCustomerReconciliationReport({ root: afterFixture.root, accountState: "active" });
  assert.equal(compareCustomerReconciliationReports(before, after).compatible, true);
});
