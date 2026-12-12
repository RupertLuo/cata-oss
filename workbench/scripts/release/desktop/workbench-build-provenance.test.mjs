import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  resolveCleanWorkbenchCommit,
} from "./workbench-build-provenance.mjs";

function gitFixture({ commit = "a".repeat(40), status = "" } = {}) {
  const calls = [];
  const execute = (command, args, options) => {
    calls.push({ command, args, options });
    return args[0] === "rev-parse" ? `${commit}\n` : status;
  };
  return { calls, execute };
}

test("release provenance accepts only the expected clean HEAD", () => {
  const fixture = gitFixture();
  assert.equal(resolveCleanWorkbenchCommit({
    repoRoot: "/repo",
    expectedCommit: "a".repeat(40),
    execute: fixture.execute,
  }), "a".repeat(40));
  assert.deepEqual(fixture.calls.map(({ args }) => args), [
    ["rev-parse", "HEAD"],
    ["status", "--porcelain"],
  ]);
});

test("release provenance rejects a mismatched or dirty source tree", () => {
  assert.throws(() => resolveCleanWorkbenchCommit({
    repoRoot: "/repo",
    expectedCommit: "b".repeat(40),
    execute: gitFixture().execute,
  }), /does not match/u);
  assert.throws(() => resolveCleanWorkbenchCommit({
    repoRoot: "/repo",
    expectedCommit: "a".repeat(40),
    execute: gitFixture({ status: " M source.mjs\n" }).execute,
  }), /clean Workbench source tree/u);
});

test("release provenance uses RELEASE_COMMIT instead of the workflow trigger SHA", () => {
  const head = "a".repeat(40);
  const environment = {
    GITHUB_SHA: "b".repeat(40),
    RELEASE_COMMIT: head,
  };
  assert.equal(resolveCleanWorkbenchCommit({
    repoRoot: "/repo",
    expectedCommit: environment.RELEASE_COMMIT,
    execute: gitFixture({ commit: head }).execute,
  }), head);

  for (const releaseCommit of [undefined, "", "not-a-commit", "A".repeat(40)]) {
    assert.throws(() => resolveCleanWorkbenchCommit({
      repoRoot: "/repo",
      expectedCommit: releaseCommit,
      execute: gitFixture({ commit: head }).execute,
    }), /exact RELEASE_COMMIT/u);
  }
});

test("release provenance allows only the two workflow-owned external checkouts", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-provenance-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const hooks = path.join(root, ".git", "empty-hooks");
  await mkdir(hooks);
  await writeFile(path.join(root, "tracked.txt"), "tracked\n");
  execFileSync("git", ["add", "tracked.txt"], { cwd: root });
  execFileSync("git", [
    "-c", `core.hooksPath=${hooks}`,
    "-c", "user.name=Catalyst Test", "-c", "user.email=catalyst@example.invalid",
    "commit", "--quiet", "-m", "fixture",
  ], { cwd: root });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  for (const checkout of ["catalyst-codex-private", "codex"]) {
    const checkoutRoot = path.join(root, checkout);
    await mkdir(checkoutRoot);
    execFileSync("git", ["init", "--quiet"], { cwd: checkoutRoot });
    await writeFile(path.join(checkoutRoot, "external-source.txt"), "external\n");
  }

  assert.equal(resolveCleanWorkbenchCommit({ repoRoot: root, expectedCommit: commit }), commit);
  await writeFile(path.join(root, "unrelated-untracked.txt"), "must fail\n");
  assert.throws(
    () => resolveCleanWorkbenchCommit({ repoRoot: root, expectedCommit: commit }),
    /clean Workbench source tree/u,
  );
});

test("formal and canonical macOS adhoc builders embed only a verified RELEASE_COMMIT", async () => {
  const root = new URL("../../../", import.meta.url);
  const [config, macos, adhocMacos, windows, desktopPackage] = await Promise.all([
    readFile(new URL("apps/desktop/electron-builder.config.mjs", root), "utf8"),
    readFile(new URL("scripts/release/desktop/build-macos-desktop.mjs", root), "utf8"),
    readFile(new URL("scripts/release/desktop/build-macos-adhoc.mjs", root), "utf8"),
    readFile(new URL("scripts/release/desktop/build-windows-desktop.mjs", root), "utf8"),
    readFile(new URL("apps/desktop/package.json", root), "utf8"),
  ]);
  assert.match(config, /runProfile\.mode === "formal-release"[\s\S]*CATALYST_WORKBENCH_COMMIT/u);
  assert.match(config, /catalystWorkbenchCommit: workbenchBuildCommit/u);
  assert.match(macos, /expectedCommit: process\.env\.RELEASE_COMMIT\?\.trim\(\) \|\| null/u);
  assert.match(adhocMacos, /expectedCommit: process\.env\.RELEASE_COMMIT\?\.trim\(\) \|\| null/u);
  assert.match(adhocMacos, /CATALYST_WORKBENCH_COMMIT: workbenchCommit/u);
  for (const name of ["CATALYST_MACOS_RELEASE", "CATALYST_WINDOWS_ADHOC_RELEASE", "CATALYST_WINDOWS_RELEASE"]) {
    assert.match(adhocMacos, new RegExp(`"${name}"`, "u"));
  }
  assert.match(windows, /CATALYST_WINDOWS_RELEASE === "1"[\s\S]*expectedCommit: process\.env\.RELEASE_COMMIT\?\.trim\(\) \|\| null/u);
  assert.match(windows, /else delete env\.CATALYST_WORKBENCH_COMMIT/u);
  assert.match(JSON.parse(desktopPackage).scripts["electron:pack"], /CATALYST_WORKBENCH_COMMIT=/u);
  assert.doesNotMatch(`${macos}\n${adhocMacos}\n${windows}`, /expectedCommit: process\.env\.GITHUB_SHA/u);
  assert.doesNotMatch(desktopPackage, /catalystWorkbenchCommit/u);
});
