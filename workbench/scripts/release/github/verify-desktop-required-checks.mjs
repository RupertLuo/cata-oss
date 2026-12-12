#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const OPTIONAL_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const repoRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));

export function evaluateRequiredChecks({ policy, requestedSha, checkRuns }) {
  validatePolicy(policy);
  if (!SHA.test(requestedSha ?? "") || !Array.isArray(checkRuns)) {
    throw new Error("Desktop required-check evaluation input is invalid.");
  }
  const exactRuns = checkRuns.filter((run) => run?.head_sha === requestedSha);
  const contexts = [];
  const errors = [];

  for (const requirement of policy.contexts) {
    const candidates = exactRuns.filter((run) => run.name === requirement.name);
    if (candidates.length === 0) {
      const context = {
        name: requirement.name,
        optional: requirement.optional,
        state: "missing",
        runId: null,
        detailsUrl: null,
      };
      contexts.push(context);
      if (!requirement.optional) errors.push(`${requirement.name}: missing required check.`);
      continue;
    }

    const ranked = candidates.map((run) => ({ run, timestamp: activityTimestamp(run) }));
    const latestTime = Math.max(...ranked.map(({ timestamp }) => timestamp));
    const latest = ranked.filter(({ timestamp }) => timestamp === latestTime).map(({ run }) => run);
    if (latest.length !== 1) {
      contexts.push({
        name: requirement.name,
        optional: requirement.optional,
        state: "conflict",
        runId: null,
        detailsUrl: null,
      });
      errors.push(`${requirement.name}: conflicting latest check runs.`);
      continue;
    }

    const selected = latest[0];
    const state = selected.status === "completed"
      ? String(selected.conclusion ?? "missing-conclusion")
      : "pending";
    contexts.push({
      name: requirement.name,
      optional: requirement.optional,
      state,
      runId: Number.isSafeInteger(selected.id) ? selected.id : null,
      detailsUrl: typeof selected.details_url === "string" ? selected.details_url : null,
    });
    const accepted = selected.status === "completed"
      && (requirement.optional ? OPTIONAL_CONCLUSIONS.has(state) : state === "success");
    if (!accepted) errors.push(`${requirement.name}: latest check is ${state}.`);
  }

  return {
    schemaVersion: 1,
    ok: errors.length === 0,
    sha: requestedSha,
    contexts,
    errors,
  };
}

export async function fetchCommitCheckRuns({
  repository,
  sha,
  token,
  fetchImpl = globalThis.fetch,
}) {
  if (!REPOSITORY.test(repository ?? "") || !SHA.test(sha ?? "") || !token
    || typeof fetchImpl !== "function") {
    throw new Error("GitHub required-check query configuration is invalid.");
  }
  const runs = [];
  for (let page = 1; page <= 100; page += 1) {
    const url = new URL(`https://api.github.com/repos/${repository}/commits/${sha}/check-runs`);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page));
    const response = await fetchImpl(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`GitHub required-check query failed with HTTP ${response.status}.`);
    const body = await response.json();
    if (!Number.isSafeInteger(body.total_count) || body.total_count < 0
      || !Array.isArray(body.check_runs)) {
      throw new Error("GitHub required-check response is invalid.");
    }
    runs.push(...body.check_runs);
    if (runs.length >= body.total_count || body.check_runs.length === 0) return runs;
  }
  throw new Error("GitHub required-check pagination exceeded the safety limit.");
}

export function renderRequiredChecksMarkdown(result) {
  if (result?.schemaVersion !== 1 || !Array.isArray(result.contexts)) {
    throw new Error("Desktop required-check result is invalid.");
  }
  const lines = [
    "## Desktop required checks",
    "",
    `Commit: \`${result.sha}\``,
    "",
    "| Context | Required | Result |",
    "| --- | --- | --- |",
    ...result.contexts.map((context) => (
      `| ${context.name} | ${context.optional ? "no" : "yes"} | ${context.state} |`
    )),
    "",
    result.ok ? "Result: PASS" : `Result: FAIL\n\n${result.errors.map((error) => `- ${error}`).join("\n")}`,
    "",
  ];
  return lines.join("\n");
}

async function runCli() {
  const repository = argument("--repository") || process.env.GITHUB_REPOSITORY;
  const sha = argument("--sha") || process.env.GITHUB_SHA;
  const output = path.resolve(argument("--output")
    || path.join(repoRoot, "target", "desktop-release", "required-checks"));
  const policyPath = path.resolve(argument("--policy")
    || path.join(repoRoot, "scripts", "release", "github", "desktop-required-checks.json"));
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const policy = JSON.parse(await readFile(policyPath, "utf8"));
  const checkRuns = await fetchCommitCheckRuns({ repository, sha, token });
  const result = evaluateRequiredChecks({ policy, requestedSha: sha, checkRuns });
  await mkdir(output, { recursive: true });
  const jsonPath = path.join(output, "desktop-required-checks-result.json");
  const markdownPath = path.join(output, "desktop-required-checks-summary.md");
  await Promise.all([
    writeFile(jsonPath, `${JSON.stringify(result, null, 2)}\n`),
    writeFile(markdownPath, renderRequiredChecksMarkdown(result)),
  ]);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, renderRequiredChecksMarkdown(result), { flag: "a" });
  }
  process.stdout.write(`${JSON.stringify({ ...result, jsonPath, markdownPath })}\n`);
  if (!result.ok) process.exitCode = 1;
}

function validatePolicy(policy) {
  if (policy?.schemaVersion !== 1 || !Array.isArray(policy.contexts)
    || policy.contexts.length === 0
    || policy.contexts.some((context) => (
      !context || typeof context.name !== "string" || context.name.length === 0
      || typeof context.optional !== "boolean"
    ))
    || new Set(policy.contexts.map(({ name }) => name)).size !== policy.contexts.length) {
    throw new Error("Desktop required-check policy is invalid.");
  }
}

function activityTimestamp(run) {
  if (!run || typeof run.name !== "string" || !Number.isSafeInteger(run.id)
    || typeof run.status !== "string") {
    throw new Error("GitHub check run is invalid.");
  }
  const value = run.status === "completed" ? run.completed_at : run.started_at;
  const timestamp = Date.parse(value ?? "");
  if (!Number.isFinite(timestamp)) throw new Error(`GitHub check run timestamp is invalid: ${run.name}.`);
  return timestamp;
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
