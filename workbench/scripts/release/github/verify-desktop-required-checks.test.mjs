import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  evaluateRequiredChecks,
  fetchCommitCheckRuns,
} from "./verify-desktop-required-checks.mjs";

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const required = [
  "desktop-ci/frontend",
  "desktop-ci/rust",
  "desktop-ci/release-lock",
];
const policy = {
  schemaVersion: 1,
  contexts: required.map((name) => ({ name, optional: false })),
};

test("repository policy owns the three stable aggregate contexts", async () => {
  const configured = JSON.parse(await readFile(
    new URL("./desktop-required-checks.json", import.meta.url),
    "utf8",
  ));
  assert.deepEqual(configured, policy);
});

function run(name, overrides = {}) {
  return {
    id: required.indexOf(name) + 1,
    name,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    started_at: "2026-08-14T01:00:00Z",
    completed_at: "2026-08-14T01:01:00Z",
    details_url: `https://github.example/checks/${required.indexOf(name) + 1}`,
    ...overrides,
  };
}

test("exact commit with one completed successful latest run per context passes", () => {
  const result = evaluateRequiredChecks({
    policy,
    requestedSha: sha,
    checkRuns: required.map((name) => run(name)),
  });
  assert.equal(result.ok, true);
  assert.equal(result.sha, sha);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.contexts.map(({ name, state }) => [name, state]),
    required.map((name) => [name, "success"]));
});

for (const [label, overrides, state] of [
  ["pending", { id: 50, status: "in_progress", conclusion: null, started_at: "2026-08-14T02:00:00Z", completed_at: null }, "pending"],
  ["failure", { id: 50, conclusion: "failure", started_at: "2026-08-14T02:00:00Z", completed_at: "2026-08-14T02:01:00Z" }, "failure"],
  ["cancelled", { id: 50, conclusion: "cancelled", started_at: "2026-08-14T02:00:00Z", completed_at: "2026-08-14T02:01:00Z" }, "cancelled"],
]) {
  test(`${label} latest required check fails closed`, () => {
    const checkRuns = required.map((name) => run(name));
    checkRuns.push(run(required[0], overrides));
    const result = evaluateRequiredChecks({ policy, requestedSha: sha, checkRuns });
    assert.equal(result.ok, false);
    assert.equal(result.contexts[0].state, state);
    assert.match(result.errors.join("\n"), new RegExp(state, "i"));
  });
}

test("missing required context and matching context from another SHA both fail", () => {
  const checkRuns = required.slice(1).map((name) => run(name));
  checkRuns.push(run(required[0], { head_sha: otherSha }));
  const result = evaluateRequiredChecks({ policy, requestedSha: sha, checkRuns });
  assert.equal(result.ok, false);
  assert.equal(result.contexts[0].state, "missing");
  assert.match(result.errors.join("\n"), /missing/i);
});

test("two conflicting latest completed runs are rejected as ambiguous", () => {
  const checkRuns = required.map((name) => run(name));
  checkRuns.push(run(required[0], { id: 99, conclusion: "failure" }));
  const result = evaluateRequiredChecks({ policy, requestedSha: sha, checkRuns });
  assert.equal(result.ok, false);
  assert.equal(result.contexts[0].state, "conflict");
  assert.match(result.errors.join("\n"), /conflict/i);
});

test("skipped and neutral are accepted only for explicitly optional contexts", () => {
  for (const conclusion of ["skipped", "neutral"]) {
    const optionalPolicy = {
      schemaVersion: 1,
      contexts: [{ name: "desktop-ci/optional", optional: true }],
    };
    const result = evaluateRequiredChecks({
      policy: optionalPolicy,
      requestedSha: sha,
      checkRuns: [run("desktop-ci/optional", { name: "desktop-ci/optional", conclusion })],
    });
    assert.equal(result.ok, true);
    assert.equal(result.contexts[0].state, conclusion);
  }
  const missing = evaluateRequiredChecks({
    policy: { schemaVersion: 1, contexts: [{ name: "optional", optional: true }] },
    requestedSha: sha,
    checkRuns: [],
  });
  assert.equal(missing.ok, true);
});

test("check-run query is exact-SHA, paginated, and fail-closed", async () => {
  const pages = [];
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    pages.push(parsed);
    assert.equal(parsed.pathname, `/repos/RupertLuo/catalyst-workbench-private/commits/${sha}/check-runs`);
    assert.equal(parsed.searchParams.get("per_page"), "100");
    const page = Number(parsed.searchParams.get("page"));
    return new Response(JSON.stringify({
      total_count: 101,
      check_runs: page === 1
        ? Array.from({ length: 100 }, (_, index) => run(`extra-${index}`, { id: index + 1 }))
        : [run(required[0], { id: 101 })],
    }), { status: 200 });
  };
  const runs = await fetchCommitCheckRuns({
    repository: "RupertLuo/catalyst-workbench-private",
    sha,
    token: "token",
    fetchImpl,
  });
  assert.equal(runs.length, 101);
  assert.equal(pages.length, 2);

  await assert.rejects(fetchCommitCheckRuns({
    repository: "RupertLuo/catalyst-workbench-private",
    sha,
    token: "token",
    fetchImpl: async () => new Response("unavailable", { status: 503 }),
  }), /HTTP 503/i);
});
