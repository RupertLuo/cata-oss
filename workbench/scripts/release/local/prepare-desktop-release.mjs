#!/usr/bin/env node
// Stage 1 of the local Desktop release: decide what gets built, and pin it.
//
// Runs ONCE, on one machine. Stages 2 (build+sign) and 3 (publish) then run on both
// the Windows and macOS machines against the tag this produces. The tag is what keeps
// the two machines building the same commit — without it, each would sync origin/main
// independently and could land on different heads.
//
// Order matters here. The Skill gate runs after the source sync (so it judges the
// tree that would actually ship) but before anything is written (so a stale Skill
// costs nothing but a rerun). Republishing a Skill Release rewrites
// runtime/skill-release.lock.json, which would invalidate any preparation already done.
//
//   node scripts/release/local/prepare-desktop-release.mjs [options]
//     --version X.Y.Z      explicit Desktop version (default: bump the patch if the
//                          current version is already tagged, else reuse it)
//     --dry-run            resolve and report; write nothing, commit nothing, push nothing
//     --skip-skill-gate    only when the gate itself is broken; you own the consequence
//     --codex PATH         catalyst-codex-private checkout (default: sibling)
//     --codex-oss PATH     RupertLuo/codex checkout (default: sibling `codex`)

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { createDesktopBundledSourceLock } from "../desktop-bundled-source-lock.mjs";
import { withoutReleaseCredentials } from "../../run-without-release-credentials.mjs";

const workbenchRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const option = (name, fallback = "") => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const dryRun = flag("dry-run");

function fail(message, hint = "") {
  console.error(`\n[prepare] ${message}`);
  if (hint) console.error(`[prepare] ${hint}`);
  console.error("");
  process.exit(1);
}

function git(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  } catch (error) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${error.stderr || error.message}`);
  }
}

function step(title) {
  console.log(`\n=== ${title}`);
}

// ---------------------------------------------------------------- checkouts
const codexDir = path.resolve(
  option("codex") || process.env.CATALYST_CODEX_DIR?.trim()
    || path.join(path.dirname(workbenchRoot), "catalyst-codex-private"),
);
const codexOssDir = path.resolve(
  option("codex-oss") || process.env.CATALYST_CODEX_OSS_DIR?.trim()
    || path.join(path.dirname(workbenchRoot), "codex"),
);

for (const [label, dir, marker] of [
  ["catalyst-codex-private", codexDir, "skills/catalog.toml"],
  // The workspace lives under codex-rs/; catalyst-codex-private reaches it through
  // `../../../codex/codex-rs/*` path dependencies, so this must be the same tree.
  ["codex", codexOssDir, "codex-rs/Cargo.toml"],
]) {
  if (!existsSync(path.join(dir, marker))) {
    fail(`${label} checkout not found at ${dir}`, "pass --codex / --codex-oss or set the matching env var");
  }
}

step("Preflight");
for (const [label, dir] of [
  ["workbench", workbenchRoot], ["codex-private", codexDir], ["codex", codexOssDir],
]) {
  const branch = git(dir, ["branch", "--show-current"]);
  if (branch !== "main") fail(`${label} is on '${branch}', not main`, "releases are cut from main in all three trees");
  const dirty = git(dir, ["status", "--porcelain"]);
  if (dirty && !dryRun) {
    fail(
      `${label} has uncommitted changes:\n${dirty}`,
      "commit or stash them; the release must be describable by three commits",
    );
  }
  // A dry run writes nothing, so a dirty tree only needs to be visible, not fatal —
  // otherwise the preview is unusable exactly when it is most wanted.
  if (dirty) console.warn(`  ${label.padEnd(14)} WARNING uncommitted changes (fatal outside --dry-run):\n${dirty}`);
  console.log(`  ${label.padEnd(14)} main @ ${git(dir, ["rev-parse", "--short", "HEAD"])} (clean)`);
}

// ---------------------------------------------------------------- sync
step("Sync all three trees to origin/main");
for (const [label, dir] of [
  ["workbench", workbenchRoot], ["codex-private", codexDir], ["codex", codexOssDir],
]) {
  try {
    // --quiet hides tag rejections, leaving only an unexplained exit status 1.
    git(dir, ["fetch", "origin", "main", "--tags"]);
  } catch (error) {
    fail(
      `${label} could not fetch origin/main and tags:\n${error.message}`,
      "if Git reports 'would clobber existing tag', compare the local and remote tag before reconciling it; do not force-fetch all tags",
    );
  }
  const before = git(dir, ["rev-parse", "HEAD"]);
  // --ff-only, never reset --hard: a local commit that was never pushed must stop the
  // release loudly rather than be silently discarded.
  try {
    git(dir, ["merge", "--ff-only", "origin/main"]);
  } catch {
    fail(
      `${label} cannot fast-forward to origin/main`,
      "it has local commits that were never pushed; push or drop them first",
    );
  }
  const after = git(dir, ["rev-parse", "HEAD"]);
  console.log(`  ${label.padEnd(14)} ${before.slice(0, 8)} -> ${after.slice(0, 8)}${before === after ? " (already current)" : ""}`);
}

// ---------------------------------------------------------------- skill gate
if (flag("skip-skill-gate")) {
  console.log("\n=== Skill freshness gate SKIPPED by request");
} else {
  step("Skill freshness gate");
  const gateStatus = spawnSync(
    process.execPath,
    [path.join(workbenchRoot, "scripts/release/check-skill-freshness.mjs"), "--codex", codexDir],
    { cwd: workbenchRoot, stdio: "inherit" },
  ).status ?? 1;
  if (gateStatus !== 0) {
    console.error(
      gateStatus === 10 || gateStatus === 20
        ? "\n[prepare] the published Skill Release is stale. Follow the gate's instructions above,\n"
          + "[prepare] commit the resulting runtime/skill-*.lock.json changes, then run this again.\n"
        : "\n[prepare] the Skill gate could not decide; resolve the reason above and run this again.\n",
    );
    process.exit(gateStatus);
  }
}

// ---------------------------------------------------------------- runtime identity
// protocolSchemaDigest cannot be derived from source: it is the digest of the schema
// the App Server actually exports. Building here also fails early if the three synced
// trees do not compile together, which is cheaper than discovering it during signing.
step("Read the Agent Runtime protocol identity");
const appServerExe = path.join(
  process.env.CARGO_TARGET_DIR?.trim() ? path.resolve(codexDir, process.env.CARGO_TARGET_DIR) : path.join(codexDir, "target"),
  "debug",
  process.platform === "win32" ? "catalyst-app-server.exe" : "catalyst-app-server",
);
console.log("  building catalyst-app-server (debug; reuses the development target cache)...");
try {
  execFileSync("cargo", ["build", "-p", "catalyst-app-server", "--bin", "catalyst-app-server"], {
    cwd: codexDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: withoutReleaseCredentials(),
  });
} catch {
  fail("catalyst-app-server did not build", "close the running app if Windows is holding the exe, then retry");
}
if (!existsSync(appServerExe)) fail(`expected a built App Server at ${appServerExe}`);

const schemaOut = mkdtempSync(path.join(tmpdir(), "catalyst-release-schema-"));
let identity;
try {
  execFileSync(appServerExe, ["generate-json-schema", "--out", schemaOut], {
    stdio: ["ignore", "ignore", "inherit"],
    env: withoutReleaseCredentials(),
  });
  identity = JSON.parse(readFileSync(path.join(schemaOut, "manifest.json"), "utf8"));
} catch {
  fail("could not export the protocol schema from the freshly built App Server");
} finally {
  rmSync(schemaOut, { recursive: true, force: true });
}
console.log(`  package version   ${identity.catalystPackageVersion}`);
console.log(`  codex revision    ${identity.codexRevision}`);
console.log(`  protocol version  ${identity.privateProtocolVersion}`);
console.log(`  schema digest     ${identity.schemaDigest}`);

// The App Server bakes in the codex revision it was compiled against. If that has
// drifted from the checkout this run just synced, the lock would describe a tree that
// did not produce this binary.
const codexOssHead = git(codexOssDir, ["rev-parse", "HEAD"]);
if (identity.codexRevision !== codexOssHead) {
  fail(
    "the built App Server reports a different codex revision than the synced checkout\n"
      + `  App Server reports ${identity.codexRevision}\n`
      + `  codex checkout is  ${codexOssHead}`,
    "the codex checkout is not what catalyst-codex-private builds against; reconcile them first",
  );
}

// ---------------------------------------------------------------- bundled source lock
step("Rewrite runtime/desktop-bundled-source.lock.json");
const compatibility = JSON.parse(
  readFileSync(path.join(codexDir, "scripts/runtime/release-compatibility.json"), "utf8"),
);
const bundledLockPath = path.join(workbenchRoot, "runtime", "desktop-bundled-source.lock.json");
const previousBundledLock = JSON.parse(readFileSync(bundledLockPath, "utf8"));
let bundledLock;
try {
  bundledLock = createDesktopBundledSourceLock({
    sourceCommit: git(codexDir, ["rev-parse", "HEAD"]),
    codexRevision: identity.codexRevision,
    packageVersion: identity.catalystPackageVersion,
    compatibility: {
      privateSkillBundleFormat: compatibility.privateSkillBundleFormat,
      privateProtocolVersion: identity.privateProtocolVersion,
      protocolSchemaDigest: identity.schemaDigest,
    },
  });
} catch (error) {
  console.error(`[prepare] could not create the bundled source lock: ${error.message}`);
  process.exitCode = 1;
  process.exit(1);
}
for (const field of Object.keys(bundledLock)) {
  if (previousBundledLock[field] !== bundledLock[field]) {
    console.log(`  ${field}: ${String(previousBundledLock[field]).slice(0, 16)} -> ${String(bundledLock[field]).slice(0, 16)}`);
  }
}
if (!dryRun) writeFileSync(bundledLockPath, `${JSON.stringify(bundledLock, null, 2)}\n`, "utf8");

// ---------------------------------------------------------------- version and tag
step("Resolve the Desktop version");
const packagePath = path.join(workbenchRoot, "apps/desktop/package.json");
const packageText = readFileSync(packagePath, "utf8");
const currentVersion = JSON.parse(packageText).version;

function remoteTagCommit(tag) {
  const line = git(workbenchRoot, ["ls-remote", "--tags", "origin", `refs/tags/${tag}^{}`], { allowFailure: true })
    || git(workbenchRoot, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { allowFailure: true });
  return line ? line.split(/\s+/u)[0].trim() : null;
}

let version = option("version");
if (version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)) fail(`invalid --version ${version}`);
if (!version) {
  version = currentVersion;
  if (remoteTagCommit(`desktop-v${version}`)) {
    const parts = /^(\d+)\.(\d+)\.(\d+)$/u.exec(currentVersion);
    if (!parts) fail("automatic bump needs a plain X.Y.Z version; pass --version");
    version = `${parts[1]}.${parts[2]}.${Number(parts[3]) + 1}`;
  }
}
const tag = `desktop-v${version}`;
const existingRemote = remoteTagCommit(tag);
const head = git(workbenchRoot, ["rev-parse", "HEAD"]);
if (existingRemote && existingRemote !== head) {
  fail(`${tag} already exists remotely at ${existingRemote.slice(0, 8)}`, "published tags are immutable; pick another version");
}
console.log(`  ${currentVersion} -> ${version}  (tag ${tag})`);

if (!dryRun && version !== currentVersion) {
  writeFileSync(
    packagePath,
    packageText.replace(/("version"\s*:\s*")[^"]+(")/u, `$1${version}$2`),
    "utf8",
  );
}

// ---------------------------------------------------------------- verify
step("Validate immutable release inputs");
if (dryRun) {
  console.log("  skipped: --dry-run wrote no lock or version to validate");
} else {
  try {
    execFileSync("node", [
      path.join(workbenchRoot, "scripts/release/verify-desktop-release-inputs.mjs"),
      "--root", workbenchRoot,
      "--tag", tag,
      "--release-status", "cross-platform-complete",
    ], { cwd: workbenchRoot, stdio: "inherit" });
  } catch {
    fail("release inputs are invalid; the working tree still holds the rewritten lock for inspection");
  }
}

// ---------------------------------------------------------------- commit, tag, push
step("Commit, tag, push");
if (dryRun) {
  console.log("  --dry-run: nothing was written, committed, or pushed.");
  console.log(`  would have released ${tag} from workbench ${head.slice(0, 8)}`);
  process.exit(0);
}

const pending = git(workbenchRoot, ["status", "--porcelain"]);
if (pending) {
  git(workbenchRoot, ["add", "runtime/desktop-bundled-source.lock.json", "apps/desktop/package.json"]);
  const staged = git(workbenchRoot, ["status", "--porcelain", "--", "runtime/desktop-bundled-source.lock.json", "apps/desktop/package.json"]);
  if (!staged) fail(`unexpected working-tree changes for a release preparation:\n${pending}`);
  git(workbenchRoot, ["commit", "-m", `chore(release): desktop v${version}`]);
}
const commit = git(workbenchRoot, ["rev-parse", "HEAD"]);
const leftover = git(workbenchRoot, ["status", "--porcelain"]);
if (leftover) fail(`release preparation left unexpected changes:\n${leftover}`);

const localTag = git(workbenchRoot, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{}`], { allowFailure: true });
if (localTag && localTag !== commit) fail(`${tag} exists locally at another commit`);
if (!localTag) git(workbenchRoot, ["tag", "-a", tag, "-m", `Catalyst Desktop ${version}`]);

if (!remoteTagCommit(tag)) {
  git(workbenchRoot, ["push", "--atomic", "origin", "HEAD:main", `refs/tags/${tag}`]);
  console.log(`  pushed ${tag} -> ${commit.slice(0, 8)}`);
} else {
  console.log(`  ${tag} already published at ${commit.slice(0, 8)}`);
}

console.log(`
Prepared ${tag}
  workbench      ${commit}
  codex-private  ${bundledLock.sourceCommit}
  codex          ${bundledLock.codexRevision}

Next, on BOTH machines, build stage 2 against this tag:
  git fetch origin --tags && git checkout ${tag}
`);
