import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const workflow = await readFile(
  new URL(".github/workflows/windows-release-recovery.yml", root),
  "utf8",
);

test("legacy recovery is an inspection-only break-glass workflow", () => {
  for (const required of [
    "workflow_dispatch:",
    "release_ref:",
    "contents: read",
    "verify-desktop-release-inputs.mjs",
    "desktop-release-expected.json",
    "desktop-release-assets-windows-x64.json",
    "Windows recovery inspection",
    "reruns the live signing probe",
  ]) assert.ok(workflow.includes(required), required);
  for (const forbidden of [
    "contents: write",
    "catalyst-signing",
    "CATALYST_DESKTOP_UPDATE_PRIVATE_KEY_BASE64",
    "build-windows-release.mjs",
    "desktop-release-windows-x64",
    "publish-windows-release.mjs",
    "write-windows-build-provenance.mjs",
    "verify-windows-authenticode.ps1",
    "electron:pack",
    "electron-builder",
    "cargo ",
  ]) assert.ok(!workflow.includes(forbidden), forbidden);
  assert.doesNotMatch(workflow, /authorization receipt|authorization ID|consumed ID|sign.?out/iu);
});

test("recovery binds output to the immutable desktop tag commit", () => {
  assert.match(workflow, /RELEASE_COMMIT/u);
  assert.match(workflow, /git rev-parse/u);
  assert.match(workflow, /inputs\.release_ref/u);
  assert.match(workflow, /refs\/tags\/\$RELEASE_TAG/u);
  assert.match(workflow, /release target does not match the immutable tag commit/iu);
  assert.match(workflow, /--release-status cross-platform-complete/u);
});
