#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const EXPECTED = [
  "runtime/desktop-runtime.lock.json",
  "runtime/desktop-runtime.provenance.json",
];

export function validateDesktopRuntimeLockPullRequestChanges(paths) {
  const selected = [...new Set(paths)].sort();
  if (selected.length !== EXPECTED.length
    || selected.some((entry, index) => entry !== [...EXPECTED].sort()[index])) {
    throw new Error("desktop Runtime activation PR must change exactly the canonical lock and provenance");
  }
}

export function parsePorcelainPaths(output) {
  return output.split(/\r?\n/u).filter(Boolean).map((line) => line.slice(3));
}

export async function createDesktopRuntimeLockPullRequest({
  base,
  workflowCommit,
  run = runTool,
}) {
  if (!/^[0-9a-f]{40}$/u.test(workflowCommit ?? "") || !/^[A-Za-z0-9._/-]+$/u.test(base ?? "")) {
    throw new Error("lock PR base or workflow commit is invalid");
  }
  const [lockText, provenanceText] = await Promise.all(EXPECTED.map((file) => readFile(file, "utf8")));
  const lock = JSON.parse(lockText);
  const provenance = JSON.parse(provenanceText);
  const digest = createHash("sha256").update(lockText, "utf8").digest("hex");
  if (lock?.schemaVersion !== 3 || lock.published !== true
    || provenance?.schemaVersion !== 2 || provenance.workflowCommit !== workflowCommit
    || provenance.lockDigest !== digest) {
    throw new Error("canonical Runtime lock/provenance pair is not an active reviewed result");
  }
  const status = await run("git", ["status", "--porcelain=v1", "--untracked-files=all"]);
  const changed = parsePorcelainPaths(status.stdout);
  validateDesktopRuntimeLockPullRequestChanges(changed);
  const baseRef = `refs/remotes/origin/${base}`;
  await run("git", [
    "fetch", "--no-tags", "origin", `refs/heads/${base}:${baseRef}`,
  ]);
  await run("git", ["merge-base", "--is-ancestor", workflowCommit, baseRef]);

  const branch = `automation/desktop-runtime-lock-${digest.slice(0, 12)}`;
  const existing = JSON.parse((await run("gh", [
    "pr", "list", "--state", "open", "--head", branch, "--base", base,
    "--json", "number,url,files",
  ])).stdout || "[]");
  if (existing.length > 0) {
    validateDesktopRuntimeLockPullRequestChanges(
      existing[0].files?.map(({ path: filePath }) => filePath) ?? [],
    );
    return existing[0];
  }
  await run("git", ["config", "user.name", "github-actions[bot]"]);
  await run("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  await run("git", ["checkout", "-B", branch]);
  await run("git", ["add", "--", ...EXPECTED]);
  const staged = await run("git", ["diff", "--cached", "--name-only"]);
  validateDesktopRuntimeLockPullRequestChanges(staged.stdout.trim().split(/\r?\n/u).filter(Boolean));
  await run("git", ["commit", "-m", "chore(runtime): activate immutable desktop components"]);
  const pullRequestChanges = await run("git", [
    "diff", "--name-only", `${baseRef}...HEAD`,
  ]);
  validateDesktopRuntimeLockPullRequestChanges(
    pullRequestChanges.stdout.trim().split(/\r?\n/u).filter(Boolean),
  );
  const remote = (await run("git", [
    "ls-remote", "--heads", "origin", `refs/heads/${branch}`,
  ])).stdout.trim().split(/\s/u)[0];
  const lease = /^[0-9a-f]{40}$/u.test(remote ?? "")
    ? [`--force-with-lease=refs/heads/${branch}:${remote}`]
    : [];
  await run("git", ["push", ...lease, "origin", `HEAD:refs/heads/${branch}`]);
  const created = await run("gh", [
    "pr", "create", "--base", base, "--head", branch,
    "--title", "chore(runtime): activate immutable desktop components",
    "--body", `Automated lock-only activation from reviewed workflow commit ${workflowCommit}.`,
  ]);
  return { url: created.stdout.trim() };
}

async function runTool(command, args) {
  return execFileAsync(command, args, {
    cwd: path.resolve("."),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const base = argument("--base");
  const workflowCommit = argument("--workflow-commit");
  if (!base || !workflowCommit) throw new Error("--base and --workflow-commit are required");
  const result = await createDesktopRuntimeLockPullRequest({ base, workflowCommit });
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `### Desktop Runtime lock activation\n\n${result.url}\n`,
      "utf8",
    );
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "lock PR creation failed"}\n`);
    process.exitCode = 1;
  });
}
