import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  rebaseAutomationDatabase,
  rebaseConversationProjectionDirectory,
  rebaseMeetingDatabase,
  rebaseStateDatabase,
  rebaseTransferStationDatabase,
} from "./path-rebase.mjs";

async function roots(context) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "catalyst-path-rebase-"));
  context.after(() => rm(parent, { recursive: true, force: true }));
  const source = path.join(parent, "source");
  const target = path.join(parent, "target");
  const project = path.join(parent, "customer-project");
  await Promise.all([mkdir(source), mkdir(target), mkdir(project)]);
  return {
    source: await realpath(source),
    target: await realpath(target),
    project: await realpath(project),
  };
}

function database(file, schema) {
  const db = new DatabaseSync(file);
  db.exec(schema);
  return db;
}

test("rebases managed thread paths and preserves an external project cwd byte-for-byte", async (context) => {
  const root = await roots(context);
  const sourceCwd = path.join(root.source, "cw", "task-000001", "w");
  const targetCwd = path.join(root.target, "cw", "task-000001", "w");
  const sourceRollout = path.join(root.source, "runtime", "agent-home", "sessions", "a.jsonl");
  const targetRollout = path.join(root.target, "runtime", "agent-home", "sessions", "a.jsonl");
  const sourceProjectRollout = path.join(root.source, "runtime", "agent-home", "sessions", "b.jsonl");
  const targetProjectRollout = path.join(root.target, "runtime", "agent-home", "sessions", "b.jsonl");
  await Promise.all([
    mkdir(sourceCwd, { recursive: true }),
    mkdir(targetCwd, { recursive: true }),
    mkdir(path.dirname(sourceRollout), { recursive: true }),
    mkdir(path.dirname(targetRollout), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(sourceRollout, "{}\n"),
    writeFile(targetRollout, "{}\n"),
    writeFile(sourceProjectRollout, "{}\n"),
    writeFile(targetProjectRollout, "{}\n"),
  ]);
  const file = path.join(root.target, "runtime", "agent-home", "state_5.sqlite");
  const db = database(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("managed", sourceCwd, sourceRollout);
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("project", root.project, sourceProjectRollout);
  db.close();

  assert.deepEqual(rebaseStateDatabase({
    sourceRoot: root.source,
    targetRoot: root.target,
    databasePath: file,
  }), { status: "ok", domain: "runtime-state", updated: 2 });
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual({
    ...verify.prepare("SELECT cwd,rollout_path FROM threads WHERE id='managed'").get(),
  }, {
    cwd: targetCwd,
    rollout_path: targetRollout,
  });
  assert.equal(verify.prepare("SELECT cwd FROM threads WHERE id='project'").get().cwd, root.project);
  assert.equal(
    verify.prepare("SELECT rollout_path FROM threads WHERE id='project'").get().rollout_path,
    targetProjectRollout,
  );
  verify.close();
});

test("proves files in a physical staging root but writes the logical final target root", async (context) => {
  const root = await roots(context);
  const staging = path.join(path.dirname(root.target), "owned-staging");
  const finalTarget = path.join(path.dirname(root.target), "final-data-root");
  const sourceCwd = path.join(root.source, "cw", "task-000001", "w");
  const stagingCwd = path.join(staging, "cw", "task-000001", "w");
  const sourceRollout = path.join(root.source, "runtime", "agent-home", "sessions", "a.jsonl");
  const stagingRollout = path.join(staging, "runtime", "agent-home", "sessions", "a.jsonl");
  await Promise.all([
    mkdir(sourceCwd, { recursive: true }),
    mkdir(stagingCwd, { recursive: true }),
    mkdir(path.dirname(sourceRollout), { recursive: true }),
    mkdir(path.dirname(stagingRollout), { recursive: true }),
  ]);
  await Promise.all([writeFile(sourceRollout, "{}"), writeFile(stagingRollout, "{}")]);
  const file = path.join(staging, "runtime", "agent-home", "state_5.sqlite");
  const db = database(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("thread", sourceCwd, sourceRollout);
  db.close();

  assert.equal(rebaseStateDatabase({
    sourceRoot: root.source,
    targetRoot: finalTarget,
    stagingRoot: await realpath(staging),
    finalTargetRoot: finalTarget,
    databasePath: file,
  }).status, "ok");
  const verify = new DatabaseSync(file, { readOnly: true });
  const row = verify.prepare("SELECT cwd,rollout_path FROM threads").get();
  verify.close();
  assert.equal(row.cwd, path.join(finalTarget, "cw", "task-000001", "w"));
  assert.equal(
    row.rollout_path,
    path.join(finalTarget, "runtime", "agent-home", "sessions", "a.jsonl"),
  );
});

test("blocks a managed rollout that has no proven target copy without changing the database", async (context) => {
  const root = await roots(context);
  const cwd = path.join(root.source, "cw", "task-000001", "w");
  const targetCwd = path.join(root.target, "cw", "task-000001", "w");
  const rollout = path.join(root.source, "runtime", "agent-home", "sessions", "missing.jsonl");
  await Promise.all([
    mkdir(cwd, { recursive: true }),
    mkdir(targetCwd, { recursive: true }),
    mkdir(path.dirname(rollout), { recursive: true }),
  ]);
  await writeFile(rollout, "{}\n");
  const file = path.join(root.target, "state.sqlite");
  const db = database(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("thread", cwd, rollout);
  db.close();

  const result = rebaseStateDatabase({
    sourceRoot: root.source,
    targetRoot: root.target,
    databasePath: file,
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.block.reason, "target-path-unavailable");
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.equal(verify.prepare("SELECT cwd FROM threads").get().cwd, cwd);
  verify.close();
});

test("rejects a symlinked managed path", async (context) => {
  const root = await roots(context);
  const outside = path.join(path.dirname(root.source), "outside");
  await mkdir(outside);
  await symlink(outside, path.join(root.source, "cw"), "dir");
  await mkdir(path.join(root.target, "cw", "w"), { recursive: true });
  const rollout = path.join(root.source, "runtime", "agent-home", "sessions", "a.jsonl");
  const targetRollout = path.join(root.target, "runtime", "agent-home", "sessions", "a.jsonl");
  await Promise.all([
    mkdir(path.dirname(rollout), { recursive: true }),
    mkdir(path.dirname(targetRollout), { recursive: true }),
  ]);
  await Promise.all([writeFile(rollout, "{}"), writeFile(targetRollout, "{}")]);
  const file = path.join(root.target, "state.sqlite");
  const db = database(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,?)").run("thread", path.join(root.source, "cw", "w"), rollout);
  db.close();

  const result = rebaseStateDatabase({ sourceRoot: root.source, targetRoot: root.target, databasePath: file });
  assert.equal(result.status, "blocked");
  assert.equal(result.block.reason, "source-path-symlink");
});

test("rolls back every state row when a SQLite update fails", async (context) => {
  const root = await roots(context);
  const file = path.join(root.target, "state.sqlite");
  const db = database(file, "CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,rollout_path TEXT)");
  for (const id of ["a", "b"]) {
    const sourceCwd = path.join(root.source, "cw", id, "w");
    const targetCwd = path.join(root.target, "cw", id, "w");
    const sourceRollout = path.join(root.source, "runtime", `${id}.jsonl`);
    const targetRollout = path.join(root.target, "runtime", `${id}.jsonl`);
    await Promise.all([
      mkdir(sourceCwd, { recursive: true }),
      mkdir(targetCwd, { recursive: true }),
      mkdir(path.dirname(sourceRollout), { recursive: true }),
      mkdir(path.dirname(targetRollout), { recursive: true }),
    ]);
    await Promise.all([writeFile(sourceRollout, "{}"), writeFile(targetRollout, "{}")]);
    db.prepare("INSERT INTO threads VALUES(?,?,?)").run(id, sourceCwd, sourceRollout);
  }
  db.close();
  const result = rebaseStateDatabase({
    sourceRoot: root.source,
    targetRoot: root.target,
    databasePath: file,
    fault: (count) => { if (count === 1) throw new Error("fault"); },
  });
  assert.equal(result.status, "blocked");
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.ok(verify.prepare("SELECT cwd FROM threads WHERE id='a'").get().cwd.startsWith(root.source));
  assert.ok(verify.prepare("SELECT cwd FROM threads WHERE id='b'").get().cwd.startsWith(root.source));
  verify.close();
});

test("rebases projection paths and restores every file after a publish fault", async (context) => {
  const root = await roots(context);
  const projectionRoot = path.join(root.target, "conversation-projections-v1");
  const sourceFile = path.join(root.source, "cw", "a", "w", "report.pdf");
  const targetFile = path.join(root.target, "cw", "a", "w", "report.pdf");
  await Promise.all([
    mkdir(projectionRoot),
    mkdir(path.dirname(sourceFile), { recursive: true }),
    mkdir(path.dirname(targetFile), { recursive: true }),
  ]);
  await Promise.all([writeFile(sourceFile, "pdf"), writeFile(targetFile, "pdf")]);
  const names = [`${"a".repeat(64)}.json`, `${"b".repeat(64)}.json`];
  for (const name of names) {
    await writeFile(path.join(projectionRoot, name), JSON.stringify({
      id: name,
      cwd: path.dirname(sourceFile),
      turns: [{ items: [{ savedPath: sourceFile }, { path: root.project }] }],
    }));
  }
  const before = await Promise.all(names.map((name) => readFile(path.join(projectionRoot, name), "utf8")));
  const failed = rebaseConversationProjectionDirectory({
    sourceRoot: root.source,
    targetRoot: root.target,
    projectionRoot,
    fault: (count) => { if (count === 1) throw new Error("fault"); },
  });
  assert.equal(failed.status, "blocked");
  assert.deepEqual(
    await Promise.all(names.map((name) => readFile(path.join(projectionRoot, name), "utf8"))),
    before,
  );

  const success = rebaseConversationProjectionDirectory({
    sourceRoot: root.source,
    targetRoot: root.target,
    projectionRoot,
  });
  assert.equal(success.status, "ok");
  const projected = JSON.parse(await readFile(path.join(projectionRoot, names[0]), "utf8"));
  assert.equal(projected.cwd, path.dirname(targetFile));
  assert.equal(projected.turns[0].items[0].savedPath, targetFile);
  assert.equal(projected.turns[0].items[1].path, root.project);
});

test("rebases meeting workspaces, automation drafts, and Transfer Station internal paths", async (context) => {
  const root = await roots(context);
  const sourceWorkspace = path.join(root.source, "cw", "meeting", "w");
  const targetWorkspace = path.join(root.target, "cw", "meeting", "w");
  const sourceReference = path.join(root.source, "transfer-station-v1", "references", "a.sql");
  const targetReference = path.join(root.target, "transfer-station-v1", "references", "a.sql");
  await Promise.all([
    mkdir(sourceWorkspace, { recursive: true }),
    mkdir(targetWorkspace, { recursive: true }),
    mkdir(path.dirname(sourceReference), { recursive: true }),
    mkdir(path.dirname(targetReference), { recursive: true }),
  ]);
  await Promise.all([writeFile(sourceReference, "sql"), writeFile(targetReference, "sql")]);

  const meetingFile = path.join(root.target, "meetings.sqlite");
  let db = database(meetingFile, "CREATE TABLE meetings(meeting_id TEXT PRIMARY KEY,thread_id TEXT,workspace_path TEXT)");
  db.prepare("INSERT INTO meetings VALUES(?,?,?)").run("meeting", "thread", sourceWorkspace);
  db.close();
  assert.equal(rebaseMeetingDatabase({
    sourceRoot: root.source, targetRoot: root.target, databasePath: meetingFile,
  }).status, "ok");

  const automationFile = path.join(root.target, "automations.sqlite");
  db = database(automationFile, `
    CREATE TABLE automation_definitions(id TEXT PRIMARY KEY,draft_json TEXT NOT NULL);
    CREATE TABLE automation_runs(id TEXT PRIMARY KEY,execution_draft_json TEXT);
  `);
  db.prepare("INSERT INTO automation_definitions VALUES(?,?)")
    .run("definition", JSON.stringify({ workspace: sourceWorkspace, prompt: "test" }));
  db.prepare("INSERT INTO automation_runs VALUES(?,?)")
    .run("run", JSON.stringify({ workspace: root.project, prompt: "test" }));
  db.close();
  assert.deepEqual(rebaseAutomationDatabase({
    sourceRoot: root.source, targetRoot: root.target, databasePath: automationFile,
  }), { status: "ok", domain: "automations", definitionsUpdated: 1, runsUpdated: 0 });

  const transferFile = path.join(root.target, "transfer-station.sqlite");
  db = database(transferFile, `CREATE TABLE items(
    id TEXT PRIMARY KEY,source_key TEXT UNIQUE,source_ref TEXT,
    resolved_kind TEXT,resolved_value TEXT
  )`);
  db.prepare("INSERT INTO items VALUES(?,?,?,?,?)").run(
    "item",
    `file:${sourceReference}`,
    JSON.stringify({ kind: "file", absolutePath: sourceReference }),
    "attachment",
    JSON.stringify({ kind: "attachment", path: sourceReference }),
  );
  db.close();
  assert.equal(rebaseTransferStationDatabase({
    sourceRoot: root.source, targetRoot: root.target, databasePath: transferFile,
  }).status, "ok");
  const verify = new DatabaseSync(transferFile, { readOnly: true });
  const item = verify.prepare("SELECT source_key,source_ref,resolved_value FROM items").get();
  verify.close();
  assert.equal(item.source_key, `file:${targetReference}`);
  assert.equal(JSON.parse(item.source_ref).absolutePath, targetReference);
  assert.equal(JSON.parse(item.resolved_value).path, targetReference);
});
