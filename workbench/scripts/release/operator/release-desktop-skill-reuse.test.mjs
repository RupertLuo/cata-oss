import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);

test("production desktop entrypoint no longer builds or publishes Runtime and Skill releases", async () => {
  const script = await readFile(new URL("scripts/release/release-desktop.ps1", root), "utf8");
  for (const obsolete of [
    "publish-private-skill-release.ps1",
    "build-runtime-release.ps1",
    "build-runtime-release.sh",
    "desktop-runtime-components.yml",
    "Invoke-Mac",
    "SkipMacRuntime",
    "ForceSkillRelease",
  ]) assert.doesNotMatch(script, new RegExp(obsolete.replaceAll(".", "\\."), "u"));
});

test("production entrypoint validates the already-published locks and protocol contract", async () => {
  const script = await readFile(new URL("scripts/release/release-desktop.ps1", root), "utf8");
  assert.match(script, /verify-desktop-release-inputs\.mjs/u);
  assert.match(script, /cross-platform-complete/u);
  assert.match(script, /desktop-runtime\.lock\.json/u);
  assert.match(script, /protocol-lock\.json/u);
});
