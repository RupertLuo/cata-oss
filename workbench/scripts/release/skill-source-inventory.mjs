// Shared reader for the private Skill source tree, used by both the baseline writer
// and the release freshness gate so the two can never disagree about what the tree
// currently declares.
//
// The fingerprint is git's tree object for `skills/`, not a hand-rolled content
// hash: git blobs are newline-normalized, so Windows and macOS agree on the value.
// Hashing the working tree directly would not — this repository checks out CRLF —
// and a gate that reports differences between the two release machines is worse
// than no gate.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

export const SOURCE_REPOSITORY = "RupertLuo/catalyst-codex-private";

export function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/// Same sibling-checkout convention `dev-with-source-skills.mjs` uses, so release
/// tooling needs no configuration a developer does not already have.
export function resolveCodexDir({ workbenchRoot, explicit = "" } = {}) {
  const configured = explicit || process.env.CATALYST_CODEX_DIR?.trim() || "";
  const candidate = configured
    ? path.resolve(configured)
    : path.join(path.dirname(workbenchRoot), "catalyst-codex-private");
  if (!existsSync(path.join(candidate, "skills", "catalog.toml"))) {
    throw new Error(
      `no skills/catalog.toml under ${candidate}; set CATALYST_CODEX_DIR or pass --codex`,
    );
  }
  return candidate;
}

/// The catalog is a TOML array of inline tables. Reading it with a regex keeps this
/// dependency-free and matches how the release scripts on both sides already parse
/// it; the packer stays the authority on what actually ships.
export function readCatalogPackages(catalogText) {
  const packages = new Map();
  for (const match of catalogText.matchAll(/\{[^}]*\}/gu)) {
    const entry = match[0];
    const id = /id\s*=\s*"([^"]+)"/u.exec(entry);
    const target = /path\s*=\s*"([^"]+)"/u.exec(entry);
    const kind = /kind\s*=\s*"([^"]+)"/u.exec(entry);
    if (id && target) packages.set(id[1], { path: target[1], kind: kind?.[1] ?? "skill" });
  }
  return packages;
}

export function readSkillMetadata(tomlText) {
  const version = /^\s*version\s*=\s*"([^"]+)"/mu.exec(tomlText);
  const capability = /required_capability\s*=\s*"([^"]+)"/u.exec(tomlText);
  return { version: version?.[1] ?? null, capability: capability?.[1] ?? null };
}

export function assertNoRetiredOfficeCliSkills(packageIds) {
  const retired = [...packageIds]
    .filter((id) => id.toLowerCase().includes("officecli"))
    .sort();
  if (retired.length > 0) {
    throw new Error(
      `retired OfficeCLI Skills remain in the publish catalog: ${retired.join(", ")}`,
    );
  }
}

/// Reads everything the gate compares. `treeDigest` is null when the tree is dirty:
/// an uncommitted edit has no commit describing it, so there is nothing honest to
/// record or compare against.
export function collectSkillInventory(codexDir) {
  const skillsRoot = path.join(codexDir, "skills");
  const dirty = git(codexDir, ["status", "--porcelain", "--", "skills"]);
  const packages = readCatalogPackages(readFileSync(path.join(skillsRoot, "catalog.toml"), "utf8"));
  if (packages.size === 0) throw new Error("the Skill catalog lists no packages");
  assertNoRetiredOfficeCliSkills(packages.keys());

  const packageVersions = {};
  const capabilities = new Set();
  for (const [id, entry] of [...packages].sort(([left], [right]) => (left < right ? -1 : 1))) {
    const manifest = path.join(skillsRoot, entry.path, "catalyst-skill.toml");
    if (!existsSync(manifest)) throw new Error(`Skill ${id} has no catalyst-skill.toml`);
    const { version, capability } = readSkillMetadata(readFileSync(manifest, "utf8"));
    if (!version) throw new Error(`Skill ${id} declares no version`);
    packageVersions[id] = version;
    // Experts gate on the product-wide capability rather than a per-Skill one, the
    // same rule the publish script's prod-auth preflight applies.
    if (entry.kind === "expert") capabilities.add("catalyst.access");
    else if (capability) capabilities.add(capability);
  }

  return {
    codexDir,
    dirty,
    sourceCommit: git(codexDir, ["rev-parse", "HEAD"]),
    treeDigest: dirty ? null : git(codexDir, ["rev-parse", "HEAD:skills"]),
    requiredCapabilities: [...capabilities].sort(),
    packageVersions,
    packagePaths: Object.fromEntries([...packages].map(([id, entry]) => [id, entry.path])),
  };
}

/// Files that changed between two `skills/` tree objects. Both must be reachable in
/// the local object database, which holds for any tree a published commit contains.
export function changedFilesBetweenTrees(codexDir, fromTree, toTree) {
  try {
    const output = git(codexDir, ["diff", "--name-only", fromTree, toTree]);
    return output ? output.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  } catch {
    // error-policy: expected-failure a baseline tree missing from this checkout
    // must not mask the digest mismatch the caller already detected
    return null;
  }
}
