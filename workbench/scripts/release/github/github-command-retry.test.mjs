import assert from "node:assert/strict";
import test from "node:test";

import {
  isTransientGitHubFailure,
  retryGitHubCommand,
} from "./github-command-retry.mjs";

test("classifies only retryable GitHub transport and service failures", () => {
  for (const stderr of [
    'Get "https://api.github.com/repos/example": EOF',
    "Post https://api.github.com/graphql: connection reset by peer",
    "HTTP 502 Bad Gateway",
    "request timeout",
  ]) {
    assert.equal(isTransientGitHubFailure({ status: 1, stderr }), true, stderr);
  }
  assert.equal(isTransientGitHubFailure({ status: 1, stderr: "release not found" }), false);
  assert.equal(isTransientGitHubFailure({ status: 1, stderr: "HTTP 401 Unauthorized" }), false);
  assert.equal(isTransientGitHubFailure({ status: 0, stderr: "EOF" }), false);
});

test("retries transient failures with bounded delays and returns the final result", async () => {
  const results = [
    { status: 1, stderr: "EOF" },
    { status: 1, stderr: "HTTP 503" },
    { status: 0, stdout: "ok" },
  ];
  const waits = [];
  const retries = [];
  const result = await retryGitHubCommand({
    execute: () => results.shift(),
    wait: async (milliseconds) => { waits.push(milliseconds); },
    onRetry: (event) => { retries.push(event.nextAttempt); },
    delaysMs: [3, 7],
  });
  assert.deepEqual(result, { status: 0, stdout: "ok" });
  assert.deepEqual(waits, [3, 7]);
  assert.deepEqual(retries, [2, 3]);
});

test("does not retry permanent failures and returns an exhausted transient failure", async () => {
  let permanentAttempts = 0;
  const permanent = await retryGitHubCommand({
    execute: () => {
      permanentAttempts += 1;
      return { status: 1, stderr: "release not found" };
    },
    wait: async () => { throw new Error("must not wait"); },
  });
  assert.equal(permanentAttempts, 1);
  assert.equal(permanent.stderr, "release not found");

  let transientAttempts = 0;
  const exhausted = await retryGitHubCommand({
    execute: () => {
      transientAttempts += 1;
      return { status: 1, stderr: "EOF" };
    },
    wait: async () => {},
    delaysMs: [0, 0],
  });
  assert.equal(transientAttempts, 3);
  assert.equal(exhausted.stderr, "EOF");
});
