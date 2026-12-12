import { execFileSync } from "node:child_process";

const COMMIT = /^[0-9a-f]{40}$/u;
const WORKFLOW_EXTERNAL_CHECKOUTS = new Set([
  "?? catalyst-codex-private/",
  "?? codex/",
]);

export function resolveCleanWorkbenchCommit({
  repoRoot,
  expectedCommit = null,
  execute = execFileSync,
} = {}) {
  if (typeof expectedCommit !== "string" || !COMMIT.test(expectedCommit)) {
    throw new Error("Formal release build requires an exact RELEASE_COMMIT.");
  }
  const runGit = (args) => execute("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  const buildCommit = runGit(["rev-parse", "HEAD"]);
  if (!COMMIT.test(buildCommit)) {
    throw new Error("Release build requires an exact Workbench commit.");
  }
  if (expectedCommit !== buildCommit) {
    throw new Error("Release build commit does not match the expected Workbench commit.");
  }
  const workbenchChanges = runGit(["status", "--porcelain"])
    .split(/\r?\n/u)
    .filter((entry) => entry !== "" && !WORKFLOW_EXTERNAL_CHECKOUTS.has(entry));
  if (workbenchChanges.length !== 0) {
    throw new Error("Release build requires a clean Workbench source tree.");
  }
  return buildCommit;
}
