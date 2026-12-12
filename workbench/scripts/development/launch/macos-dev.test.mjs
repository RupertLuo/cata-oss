import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const launcherPath = path.join(root, "scripts", "macos-dev.sh");

test(
  "macOS launcher has valid Bash syntax",
  { skip: process.platform !== "darwin" },
  () => {
    execFileSync("bash", ["-n", launcherPath], { stdio: "pipe" });
  },
);

test("macOS launcher keeps the development runtime and data boundaries explicit", async () => {
  const source = await readFile(launcherPath, "utf8");

  assert.match(source, /pnpm install --frozen-lockfile --prefer-offline/u);
  assert.match(source, /verify_installed_dependencies --source-runtime/u);
  assert.match(source, /verify-dependencies\.mjs" "\$@"/u);
  assert.match(
    source,
    /prepare-electron-vendor\.mjs"[\s\\]*--run-profile development --platform darwin-arm64/u,
  );
  assert.match(
    source,
    /vendor\/catalyst\/development\/darwin-arm64\/active\.json/u,
  );
  assert.match(source, /\.schemaVersion \/\/ empty/u);
  assert.match(source, /CATALYST_DEV_DATA_ROOT/u);
  assert.match(source, /target\/dev-user-data/u);
  assert.match(source, /development-data-root\.mjs/u);
  assert.doesNotMatch(
    source,
    /CATALYST_DEV_DATA_ROOT must not name a production Catalyst data root/u,
  );
  assert.match(source, /CATALYST_DEV_USE_PRODUCTION_HOME is forbidden/u);
  assert.match(source, /vite --host 127\.0\.0\.1 --port 1420 --strictPort/u);
  assert.match(source, /concurrently -k/u);
  assert.match(source, /unset CATALYST_RELEASE_TOKEN GH_TOKEN GITHUB_TOKEN/u);
  assert.doesNotMatch(source, /private\/tmp\/catalyst-release-token/u);
  assert.doesNotMatch(source, /(?:cat|sed|head|tail).*CATALYST_RELEASE_TOKEN/u);
});

test(
  "macOS launcher documents its read-only check mode",
  { skip: process.platform !== "darwin" },
  () => {
    const output = execFileSync("bash", [launcherPath, "--help"], {
      encoding: "utf8",
    });
    assert.match(output, /--check/u);
    assert.match(output, /Does not download assets or start Electron/u);
  },
);

test(
  "macOS launcher compares its 13.5 floor numerically",
  { skip: process.platform !== "darwin" },
  () => {
    const accepts = (actual) =>
      spawnSync("bash", [
        "-c",
        'source "$1"; version_at_least "$2" "$3"',
        "catalyst-macos-version-test",
        launcherPath,
        actual,
        "13.5",
      ]).status === 0;

    assert.equal(accepts("13.5"), true);
    assert.equal(accepts("13.10"), true);
    assert.equal(accepts("14.0"), true);
    assert.equal(accepts("13.4.9"), false);
    assert.equal(accepts("12.99"), false);
    assert.equal(accepts("invalid"), false);
  },
);
