import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AUTHORIZATION_MIGRATIONS } from "../../../services/catalyst-skill-auth/src/storage/migration-catalog.mjs";
import {
  inspectAuthorizationMigrations,
  migrateAuthorizationDatabase,
} from "../../../services/catalyst-skill-auth/src/storage/migrations.mjs";

const CUTOFF = new Date("2026-07-03T00:00:00Z");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "migration-policy-gate-"));
  const path = join(directory, "authorization.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { path };
}

test("authorization migration catalog satisfies the release policy", (t) => {
  const { path } = fixture(t);
  migrateAuthorizationDatabase({
    path,
    grandfatheredBefore: CUTOFF,
  });

  const report = inspectAuthorizationMigrations({ path });
  assert.deepEqual(report.pending, []);
  assert.deepEqual(report.drift, []);
  assert.equal(report.checksumBaselineRequired, false);

  const connection = new DatabaseSync(path, { readOnly: true });
  assert.equal(
    connection
      .prepare(
        `SELECT COUNT(*) AS count FROM capabilities
         WHERE id IN (
           'skill.officecli',
           'skill.officecli-academic-paper',
           'skill.officecli-data-dashboard',
           'skill.officecli-docx',
           'skill.officecli-pitch-deck',
           'skill.officecli-pptx',
           'skill.officecli-word-form',
           'skill.morph-ppt',
           'skill.morph-ppt-3d',
           'skill.due_diligence_report'
         ) AND status = 'active'`,
      )
      .get().count,
    10,
  );
  connection.close();
});

test("release policy blocks a synthetic destructive migration", (t) => {
  const { path } = fixture(t);
  migrateAuthorizationDatabase({
    path,
    grandfatheredBefore: CUTOFF,
  });
  const destructive = Object.freeze({
    name: "0030_break_compatibility.sql",
    version: "0030_break_compatibility",
    sequence: 30,
    sha256: "a".repeat(64),
    sql: [
      "BEGIN IMMEDIATE;",
      "UPDATE capabilities SET status = 'disabled'",
      "WHERE id = 'skill.officecli-docx';",
      "INSERT INTO schema_migrations(version, applied_at)",
      "VALUES('0030_break_compatibility', strftime('%Y-%m-%dT%H:%M:%SZ', 'now'));",
      "COMMIT;",
    ].join("\n"),
  });

  assert.throws(
    () =>
      migrateAuthorizationDatabase({
        path,
        grandfatheredBefore: CUTOFF,
        migrations: Object.freeze([...AUTHORIZATION_MIGRATIONS, destructive]),
      }),
    /destructive migration blocked: 0030_break_compatibility/u,
  );
});
