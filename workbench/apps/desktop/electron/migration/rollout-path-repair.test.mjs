import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  rebasedRolloutPath,
  repairStaleRolloutPaths,
} from "./rollout-path-repair.mjs";

const REPAIR_STATE_TABLE = "catalyst_rollout_path_repair_state";

function temporaryHomes(context) {
  const root = mkdtempSync(path.join(os.tmpdir(), "catalyst-rollout-path-repair-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const activeHome = path.join(root, "active", "agent-home");
  const oldHome = path.join(root, "legacy", "agent-home");
  mkdirSync(path.join(activeHome, "sessions"), { recursive: true });
  return { activeHome, oldHome };
}

function createRollout(codexHome, ...suffix) {
  const rolloutPath = path.join(codexHome, "sessions", ...suffix);
  mkdirSync(path.dirname(rolloutPath), { recursive: true });
  writeFileSync(rolloutPath, "{}\n");
  return rolloutPath;
}

function createStateDb(codexHome, schema = "id TEXT PRIMARY KEY, rollout_path TEXT") {
  const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (${schema})`);
  return db;
}

test("rebases only an existing jsonl sessions suffix into the active Runtime home", (context) => {
  const { activeHome, oldHome } = temporaryHomes(context);
  const suffix = ["2026", "08", "23", "rollout-id.jsonl"];
  const copiedRollout = createRollout(activeHome, ...suffix);

  assert.equal(
    rebasedRolloutPath(path.join(oldHome, "sessions", ...suffix), activeHome),
    copiedRollout,
  );
  assert.equal(
    rebasedRolloutPath(String.raw`C:\legacy\agent-home\sessions\2026\08\23\rollout-id.jsonl`, activeHome),
    copiedRollout,
  );
  assert.equal(rebasedRolloutPath(copiedRollout, activeHome), null);
  assert.equal(rebasedRolloutPath(path.join(oldHome, "sessions", "missing.jsonl"), activeHome), null);
  assert.equal(rebasedRolloutPath(path.join(oldHome, "sessions", "nested", "sessions", ...suffix), activeHome), null);
  assert.equal(rebasedRolloutPath(path.join(oldHome, "sessions", "note.txt"), activeHome), null);
});

test("rejects a rollout reached through a linked ancestor outside active sessions", (context) => {
  const { activeHome, oldHome } = temporaryHomes(context);
  const outsideDirectory = path.join(oldHome, "outside");
  const outsideRollout = path.join(outsideDirectory, "escaped.jsonl");
  const linkedDirectory = path.join(activeHome, "sessions", "linked");
  mkdirSync(outsideDirectory, { recursive: true });
  writeFileSync(outsideRollout, "{}\n");
  symlinkSync(
    outsideDirectory,
    linkedDirectory,
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.equal(
    rebasedRolloutPath(path.join(oldHome, "sessions", "linked", "escaped.jsonl"), activeHome),
    null,
  );
});

test("bounded repair persists its raw-row cursor and reaches stale rows on later startup", (context) => {
  const { activeHome, oldHome } = temporaryHomes(context);
  const current = createRollout(activeHome, "2026", "08", "23", "current.jsonl");
  const copied = createRollout(activeHome, "2026", "08", "23", "stale.jsonl");
  const stale = path.join(oldHome, "sessions", "2026", "08", "23", "stale.jsonl");
  const db = createStateDb(activeHome);
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?)");
  insert.run("current-0", current);
  insert.run("current-1", current);
  insert.run("current-2", current);
  insert.run("stale", stale);
  db.close();

  let rawRowsVisited = 0;
  assert.deepEqual(repairStaleRolloutPaths(activeHome, {
    maxCandidates: 2,
    onRawRow() { rawRowsVisited += 1; },
  }), {
    checked: 2,
    repaired: 0,
    supported: true,
    truncated: true,
  });
  assert.equal(rawRowsVisited, 3);

  const afterFirst = new DatabaseSync(path.join(activeHome, "state_5.sqlite"));
  assert.equal(
    afterFirst.prepare(`SELECT last_thread_id FROM ${REPAIR_STATE_TABLE}`).get().last_thread_id,
    "current-1",
  );
  afterFirst.close();

  assert.deepEqual(repairStaleRolloutPaths(activeHome, { maxCandidates: 2 }), {
    checked: 2,
    repaired: 1,
    supported: true,
    truncated: false,
  });
  const afterSecond = new DatabaseSync(path.join(activeHome, "state_5.sqlite"));
  assert.equal(
    afterSecond.prepare("SELECT rollout_path FROM threads WHERE id = 'stale'").get().rollout_path,
    copied,
  );
  afterSecond.close();
});

test("rolls back a repair batch and reports unsupported Runtime schemas", (context) => {
  const { activeHome, oldHome } = temporaryHomes(context);
  const missingHome = path.join(activeHome, "missing");
  mkdirSync(missingHome, { recursive: true });
  assert.deepEqual(repairStaleRolloutPaths(missingHome, { maxCandidates: 2 }), {
    checked: 0,
    repaired: 0,
    supported: false,
    truncated: false,
  });
  assert.equal(existsSync(path.join(missingHome, "state_5.sqlite")), false);

  createRollout(activeHome, "2026", "08", "23", "first.jsonl");
  createRollout(activeHome, "2026", "08", "23", "second.jsonl");
  const first = path.join(oldHome, "sessions", "2026", "08", "23", "first.jsonl");
  const second = path.join(oldHome, "sessions", "2026", "08", "23", "second.jsonl");
  const db = createStateDb(activeHome);
  db.prepare("INSERT INTO threads VALUES (?, ?)").run("first", first);
  db.prepare("INSERT INTO threads VALUES (?, ?)").run("second", second);
  db.exec(`
    CREATE TRIGGER fail_second_repair
      BEFORE UPDATE OF rollout_path ON threads
      WHEN OLD.id = 'second'
    BEGIN
      SELECT RAISE(ABORT, 'forced repair failure');
    END;
  `);
  db.close();

  assert.throws(() => repairStaleRolloutPaths(activeHome), /forced repair failure/u);
  const verify = new DatabaseSync(path.join(activeHome, "state_5.sqlite"));
  assert.deepEqual(
    verify.prepare("SELECT id, rollout_path FROM threads ORDER BY id").all().map((row) => ({ ...row })),
    [
      { id: "first", rollout_path: first },
      { id: "second", rollout_path: second },
    ],
  );
  verify.close();
  assert.equal(lstatSync(path.join(activeHome, "sessions")).isDirectory(), true);
});
