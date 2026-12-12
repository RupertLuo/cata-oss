import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  RELEASE_CREDENTIAL_ENV_NAMES,
  clearReleaseCredentials,
  withoutReleaseCredentials,
} from "./run-without-release-credentials.mjs";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const runner = path.join(repoRoot, "scripts", "run-without-release-credentials.mjs");

test("removes Release credentials without changing the caller environment", () => {
  const environment = {
    PATH: "/system/bin",
    CATALYST_RELEASE_TOKEN: "catalyst-secret",
    GH_TOKEN: "gh-secret",
    GITHUB_TOKEN: "github-secret",
  };
  assert.deepEqual(withoutReleaseCredentials(environment), { PATH: "/system/bin" });
  assert.equal(environment.CATALYST_RELEASE_TOKEN, "catalyst-secret");

  clearReleaseCredentials(environment);
  assert.deepEqual(environment, { PATH: "/system/bin" });
});

test("runs child commands without exposing Release credentials", () => {
  const probe = [
    "const names = JSON.parse(process.argv[1]);",
    "process.stdout.write(JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name]]))));",
  ].join("");
  const result = spawnSync(process.execPath, [
    runner,
    process.execPath,
    "-e",
    probe,
    JSON.stringify(RELEASE_CREDENTIAL_ENV_NAMES),
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      CATALYST_RELEASE_TOKEN: "catalyst-secret",
      GH_TOKEN: "gh-secret",
      GITHUB_TOKEN: "github-secret",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {});
});

test("runs command shims on Windows", { skip: process.platform !== "win32" }, () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "catalyst-command-shim-"));
  try {
    writeFileSync(
      path.join(directory, "shim.cmd"),
      "@echo shim-ran:%1^|%2\r\n",
      "utf8",
    );
    const result = spawnSync(
      process.execPath,
      [runner, "shim", "first value", "second & value"],
      {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /shim-ran:"first value"\|"second & value"/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("vendor preparation and formal desktop packaging isolate credential-bearing processes", () => {
  const preparation = readFileSync(
    path.join(repoRoot, "scripts", "prepare-electron-vendor.mjs"),
    "utf8",
  );
  const formalMacos = readFileSync(
    path.join(repoRoot, "scripts", "release", "desktop", "build-macos-desktop.mjs"),
    "utf8",
  );
  const adHocMacos = readFileSync(
    path.join(repoRoot, "scripts", "release", "desktop", "build-macos-adhoc.mjs"),
    "utf8",
  );
  const windowsPackaging = readFileSync(
    path.join(repoRoot, "scripts", "release", "desktop", "build-windows-desktop.mjs"),
    "utf8",
  );
  assert.ok(
    preparation.indexOf("clearReleaseCredentials();")
      < preparation.indexOf('await run("cargo"'),
    "the preparer must scrub inherited credentials before Cargo starts",
  );
  assert.match(
    preparation,
    /\.\.\.packagedRustBuildEnvironment\(withoutReleaseCredentials\(\), \{ repoRoot \}\)/u,
  );
  assert.match(
    preparation,
    /env: token\s*\? \{ \.\.\.withoutReleaseCredentials\(\), CATALYST_RELEASE_TOKEN: token \}\s*: withoutReleaseCredentials\(\)/u,
  );
  assert.match(formalMacos, /\.\.\.withoutReleaseCredentials\(\)/u);
  assert.match(adHocMacos, /\.\.\.withoutReleaseCredentials\(\)/u);
  assert.match(adHocMacos, /providedReleaseToken\s*\? \{ \.\.\.environment, CATALYST_RELEASE_TOKEN: providedReleaseToken \}\s*: environment/u);
  const afterPreparation = formalMacos.slice(formalMacos.indexOf("await run(process.execPath"));
  assert.doesNotMatch(afterPreparation, /env\.CATALYST_RELEASE_TOKEN\s*=/u);
  assert.match(windowsPackaging, /\.\.\.withoutReleaseCredentials\(\)/u);
  assert.match(
    windowsPackaging,
    /environment: providedReleaseToken[\s\S]*?CATALYST_RELEASE_TOKEN: providedReleaseToken/u,
  );
  assert.match(windowsPackaging, /await run\("pnpm", \["build"\]/u);
});
