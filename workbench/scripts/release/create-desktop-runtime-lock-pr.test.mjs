import assert from "node:assert/strict";
import test from "node:test";

import * as lockPullRequest from "./create-desktop-runtime-lock-pr.mjs";

const { validateDesktopRuntimeLockPullRequestChanges } = lockPullRequest;

test("lock activation PR accepts exactly the canonical client lock and provenance", () => {
  assert.doesNotThrow(() => validateDesktopRuntimeLockPullRequestChanges([
    "runtime/desktop-runtime.lock.json",
    "runtime/desktop-runtime.provenance.json",
  ]));
  assert.throws(() => validateDesktopRuntimeLockPullRequestChanges([
    "runtime/desktop-runtime.lock.json",
    "apps/desktop/package.json",
  ]), /exactly the canonical lock and provenance/u);
});

test("parses porcelain status without removing the tracked-file status column", () => {
  assert.equal(typeof lockPullRequest.parsePorcelainPaths, "function");
  assert.deepEqual(lockPullRequest.parsePorcelainPaths(
    " M runtime/desktop-runtime.lock.json\n?? runtime/desktop-runtime.provenance.json\n",
  ), [
    "runtime/desktop-runtime.lock.json",
    "runtime/desktop-runtime.provenance.json",
  ]);
});

test("lock PR implementation proves base ancestry and the complete three-dot diff", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) => readFile(
    new URL("./create-desktop-runtime-lock-pr.mjs", import.meta.url),
    "utf8",
  ));
  assert.match(source, /merge-base", "--is-ancestor", workflowCommit, baseRef/u);
  assert.match(source, /"diff", "--name-only", `\$\{baseRef\}\.\.\.HEAD`/u);
});
