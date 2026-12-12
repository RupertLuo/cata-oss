#!/usr/bin/env node
// Records which private Skill source tree produced the currently locked Skill Release.
//
// `runtime/skill-release.lock.json` pins the published bytes but says nothing about
// the source they came from, so nothing can tell a Skill that was edited without a
// version bump from one that was never touched. The encrypted bundle cannot answer
// that either: its plaintext index carries only `skill_id@version`.
//
// This writes the missing half into a separate file on purpose. `SkillReleaseLock`
// is deserialized with `deny_unknown_fields`
// (crates/release-runtime/src/manifest.rs:175), so an extra field there would fail
// the core's `stage-production-runtime` outright.
//
// Run this immediately after publishing a Skill Release, while the source tree and
// the published bundle are known to agree.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  SOURCE_REPOSITORY,
  collectSkillInventory,
  resolveCodexDir,
} from "./skill-source-inventory.mjs";

const workbenchRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function fail(message) {
  console.error(`\n[skill-source-lock] ${message}\n`);
  process.exit(1);
}

function option(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

let inventory;
try {
  inventory = collectSkillInventory(resolveCodexDir({ workbenchRoot, explicit: option("codex") }));
} catch (error) {
  console.error(`[skill-source-lock] cannot inspect the private Skill source: ${error.message}`);
  process.exitCode = 1;
  process.exit(1);
}

if (inventory.dirty) {
  fail(
    "the private Skill source tree has uncommitted changes, so no commit describes what was "
      + `published:\n${inventory.dirty}`,
  );
}

const releaseLock = JSON.parse(
  readFileSync(path.join(workbenchRoot, "runtime", "skill-release.lock.json"), "utf8"),
);

const record = {
  schemaVersion: 1,
  releaseId: releaseLock.releaseId,
  releaseSequence: releaseLock.releaseSequence,
  bundleSha256: releaseLock.bundle.sha256,
  sourceRepository: SOURCE_REPOSITORY,
  sourceCommit: inventory.sourceCommit,
  skillsTreeDigest: inventory.treeDigest,
  requiredCapabilities: inventory.requiredCapabilities,
  packageVersions: inventory.packageVersions,
};

const output = path.join(workbenchRoot, "runtime", "skill-source.lock.json");
writeFileSync(output, `${JSON.stringify(record, null, 2)}\n`, "utf8");
console.log(`Wrote ${path.relative(workbenchRoot, output)}`);
console.log(`  release        ${record.releaseId} (sequence ${record.releaseSequence})`);
console.log(`  source commit  ${record.sourceCommit}`);
console.log(`  skills tree    ${record.skillsTreeDigest}`);
console.log(`  packages       ${Object.keys(record.packageVersions).length}`);
console.log(`  capabilities   ${record.requiredCapabilities.length}`);
