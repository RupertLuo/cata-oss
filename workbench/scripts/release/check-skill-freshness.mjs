#!/usr/bin/env node
// Release gate: does the private Skill source tree still match the published Skill
// Release this Desktop release would ship?
//
// Run it first in the release preparation, before anything else is decided. A stale
// Skill means republishing, and republishing rewrites `runtime/skill-release.lock.json`,
// so discovering it later throws away whatever preparation already ran.
//
// Three layers, because no single one is sufficient:
//
//   L1  catalog membership and versions vs the published bundle's plaintext index.
//       Owned by codex-private's verify-ib-skill-release.ps1. Needs the bundle.
//   L2  `skills/` git tree vs the digest recorded when that release was published.
//       This is the layer the published artifacts cannot provide: the bundle is
//       encrypted and its manifest carries no source fingerprint, so a Skill edited
//       without a version bump is invisible to L1.
//   L3  required_capability set vs the set recorded at publish time. This is what
//       separates "repack only" from "migrate the prod auth database first".
//
// Exit codes are the contract for the caller:
//   0   up-to-date        proceed with the Desktop release
//   10  repack-only       run publish-private-skill-release.ps1; no DB migration
//   20  repack+migrate    deploy the capability migration to prod FIRST, then publish
//   1   the gate could not decide (misconfiguration, missing baseline, network)

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  changedFilesBetweenTrees,
  collectSkillInventory,
  resolveCodexDir,
} from "./skill-source-inventory.mjs";

const workbenchRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const EXIT_OK = 0;
const EXIT_UNDECIDED = 1;
const EXIT_REPACK = 10;
const EXIT_REPACK_AND_MIGRATE = 20;

function option(name, fallback = "") {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

function hasPwsh() {
  return spawnSync(
    "pwsh",
    ["-NoProfile", "-Command", "exit 0"],
    { stdio: "ignore" },
  ).status === 0;
}

function undecided(message, hint = "") {
  console.error(`\n[skill-gate] cannot decide: ${message}`);
  if (hint) console.error(`[skill-gate] ${hint}`);
  console.error("");
  process.exit(EXIT_UNDECIDED);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

const releaseLockPath = path.join(workbenchRoot, "runtime", "skill-release.lock.json");
const sourceLockPath = path.join(workbenchRoot, "runtime", "skill-source.lock.json");
const bundledSourceLockPath = path.join(workbenchRoot, "runtime", "desktop-bundled-source.lock.json");

if (!existsSync(sourceLockPath)) {
  undecided(
    "runtime/skill-source.lock.json is missing, so there is no baseline to compare against",
    "publish a Skill Release and run scripts/release/write-skill-source-lock.mjs to establish one",
  );
}

const releaseLock = readJson(releaseLockPath);
const baseline = readJson(sourceLockPath);
const bundledSource = readJson(bundledSourceLockPath);

// The two lock files describe the same release from opposite ends. If they drift,
// every comparison below is meaningless, so refuse rather than report a green gate.
if (
  baseline.releaseId !== releaseLock.releaseId
  || baseline.releaseSequence !== releaseLock.releaseSequence
  || baseline.bundleSha256 !== releaseLock.bundle.sha256
) {
  undecided(
    "skill-source.lock.json and skill-release.lock.json describe different releases\n"
      + `  source lock  ${baseline.releaseId} seq ${baseline.releaseSequence} sha ${baseline.bundleSha256?.slice(0, 12)}\n`
      + `  release lock ${releaseLock.releaseId} seq ${releaseLock.releaseSequence} sha ${releaseLock.bundle.sha256.slice(0, 12)}`,
    "re-run scripts/release/write-skill-source-lock.mjs against the source tree that produced the locked release",
  );
}

// Bundle format is pinned in two places that must move together; a mismatch here is
// exactly the split that breaks a format migration halfway.
if (bundledSource.privateSkillBundleFormat !== releaseLock.bundleFormatVersion) {
  undecided(
    "bundle format disagrees between the release contracts\n"
      + `  desktop-bundled-source.lock.json privateSkillBundleFormat = ${bundledSource.privateSkillBundleFormat}\n`
      + `  skill-release.lock.json bundleFormatVersion              = ${releaseLock.bundleFormatVersion}`,
    "both platforms and the Skill Release must move to a new bundle format in one step",
  );
}

let inventory;
try {
  inventory = collectSkillInventory(resolveCodexDir({ workbenchRoot, explicit: option("codex") }));
} catch (error) {
  console.error(`[skill-gate] cannot inspect the private Skill source: ${error.message}`);
  process.exitCode = 1;
  process.exit(EXIT_UNDECIDED);
}

if (inventory.dirty) {
  undecided(
    `the private Skill source tree has uncommitted changes:\n${inventory.dirty}`,
    "commit or stash them; a release must be describable by a commit",
  );
}

console.log(`[skill-gate] locked release   ${releaseLock.releaseId} (sequence ${releaseLock.releaseSequence})`);
console.log(`[skill-gate] baseline tree    ${baseline.skillsTreeDigest}`);
console.log(`[skill-gate] current tree     ${inventory.treeDigest}`);
console.log(`[skill-gate] source commit    ${inventory.sourceCommit}`);

// ---------------------------------------------------------------- L3: authorization surface
const baselineCapabilities = new Set(baseline.requiredCapabilities ?? []);
const currentCapabilities = new Set(inventory.requiredCapabilities);
const addedCapabilities = [...currentCapabilities].filter((c) => !baselineCapabilities.has(c)).sort();
const removedCapabilities = [...baselineCapabilities].filter((c) => !currentCapabilities.has(c)).sort();

const baselineIds = new Set(Object.keys(baseline.packageVersions ?? {}));
const currentIds = new Set(Object.keys(inventory.packageVersions));
const addedSkills = [...currentIds].filter((id) => !baselineIds.has(id)).sort();
const removedSkills = [...baselineIds].filter((id) => !currentIds.has(id)).sort();

// ---------------------------------------------------------------- L2: source content
const treeMatches = inventory.treeDigest === baseline.skillsTreeDigest;
const changedVersions = [...currentIds]
  .filter((id) => baselineIds.has(id) && baseline.packageVersions[id] !== inventory.packageVersions[id])
  .sort();

// Content that moved without a version bump still ships: the packer scopes every
// package to `<version>+release.<sequence>`, so each release carries a fresh identity
// and clients update regardless. What is lost is the ability to tell from a version
// number which content a user actually holds, which is what makes a bad release hard
// to pin down afterwards. Reported, not blocking.
let editedWithoutBump = [];
if (!treeMatches) {
  const changedFiles = changedFilesBetweenTrees(
    inventory.codexDir,
    baseline.skillsTreeDigest,
    inventory.treeDigest,
  );
  if (changedFiles === null) {
    console.warn("[skill-gate] baseline tree object is not present locally; per-Skill detail unavailable");
  } else {
    const touched = new Set();
    for (const file of changedFiles) {
      // paths are relative to the tree, i.e. "<skill-path>/..."
      const head = file.split("/")[0];
      for (const [id, relative] of Object.entries(inventory.packagePaths)) {
        if (relative === head) touched.add(id);
      }
    }
    editedWithoutBump = [...touched]
      .filter((id) => baselineIds.has(id) && !changedVersions.includes(id))
      .sort();
    if (changedFiles.length > 0) {
      console.log(`[skill-gate] changed files     ${changedFiles.length}`);
    }
  }
}

// ---------------------------------------------------------------- L1: published bundle
// Tracked as a state, not just printed: L1 failing while L2 passes is a contradiction
// (the baseline claims this tree produced the locked release, the bundle disagrees),
// and a contradiction must not be reported as a green gate.
let l1Status = "skipped";
if (!flag("skip-bundle-verify")) {
  const codexVerifier = path.join(inventory.codexDir, "scripts", "private-skills", "verify-ib-skill-release.ps1");
  const bundle = option("bundle");
  if (!bundle) {
    console.log("[skill-gate] L1 skipped        no --bundle supplied (pass a downloaded private-skills.bundle, or --skip-bundle-verify)");
  } else if (!existsSync(codexVerifier)) {
    console.log("[skill-gate] L1 skipped        verifier not found in the codex checkout");
  } else if (!hasPwsh()) {
    l1Status = "unavailable";
    console.log("[skill-gate] L1 unavailable    pwsh is not installed (the verifier is a PowerShell script)");
  } else {
    try {
      execFileSync("pwsh", [
        "-NoProfile", "-File", codexVerifier,
        "-SkillsRoot", path.join(inventory.codexDir, "skills"),
        "-BundlePath", path.resolve(bundle),
        "-ReleaseSequence", String(releaseLock.releaseSequence),
      ], { cwd: inventory.codexDir, stdio: "inherit" });
      l1Status = "passed";
      console.log("[skill-gate] L1 passed         catalog membership and versions match the published bundle");
    } catch {
      l1Status = "failed";
      console.log("[skill-gate] L1 FAILED         the published bundle does not match the current catalog");
    }
  }
}

// ---------------------------------------------------------------- verdict
const membershipChanged = addedSkills.length > 0 || removedSkills.length > 0;
const authorizationChanged = addedCapabilities.length > 0 || removedCapabilities.length > 0;

console.log("");
if (l1Status === "failed" && treeMatches && !membershipChanged && !authorizationChanged) {
  undecided(
    "the source tree matches the baseline, but the published bundle does not match the catalog",
    "one of runtime/skill-source.lock.json or runtime/skill-release.lock.json no longer describes "
      + "the bytes on GitHub; re-derive both from the source tree that produced the locked release",
  );
}
if (treeMatches && !membershipChanged && !authorizationChanged) {
  console.log("[skill-gate] up-to-date: the locked Skill Release was built from this exact source tree.");
  process.exit(EXIT_OK);
}

if (membershipChanged) {
  console.log("Skill membership changed:");
  if (addedSkills.length) console.log(`  added   ${addedSkills.join(", ")}`);
  if (removedSkills.length) console.log(`  removed ${removedSkills.join(", ")}`);
}
if (authorizationChanged) {
  console.log("required_capability set changed:");
  if (addedCapabilities.length) console.log(`  added   ${addedCapabilities.join(", ")}`);
  if (removedCapabilities.length) console.log(`  removed ${removedCapabilities.join(", ")}`);
}
if (changedVersions.length) {
  console.log("Version bumps not yet published:");
  for (const id of changedVersions) {
    console.log(`  ${id.padEnd(34)} ${baseline.packageVersions[id]} -> ${inventory.packageVersions[id]}`);
  }
}
if (editedWithoutBump.length) {
  console.log("Content changed without a version bump (still ships — each release is scoped to");
  console.log("+release.<sequence> — but the version no longer identifies the content):");
  for (const id of editedWithoutBump) {
    console.log(`  ${id.padEnd(34)} still ${inventory.packageVersions[id]}`);
  }
}

console.log("");
if (authorizationChanged) {
  console.log("VERDICT: repack + migrate.");
  console.log("  1. add or remove the capability in crates/catalyst-auth-server/src/db.rs and deploy it");
  console.log("     to prod (deploy.sh) — the data key publish is rejected for a capability prod lacks");
  console.log("  2. pwsh scripts/publish-private-skill-release.ps1");
  console.log("  3. node scripts/release/write-skill-source-lock.mjs");
  process.exit(EXIT_REPACK_AND_MIGRATE);
}

console.log("VERDICT: repack only. No prod auth database migration is required.");
if (editedWithoutBump.length) {
  console.log("  0. optional: bump the versions listed above so the version identifies the content");
}
console.log("  1. pwsh scripts/publish-private-skill-release.ps1");
console.log("     (this also publishes the new data keys to prod and rewrites the Workbench lock)");
console.log("  2. node scripts/release/write-skill-source-lock.mjs");
process.exit(EXIT_REPACK);
