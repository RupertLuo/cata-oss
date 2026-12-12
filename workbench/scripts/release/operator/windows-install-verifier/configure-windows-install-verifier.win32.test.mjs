import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = "scripts/release/operator/windows-install-verifier/configure-windows-install-verifier.ps1";

test("install verifier task is the isolated highest-run-level boundary", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("pwsh", [
    "-NoProfile",
    "-File",
    script,
    "-Mode",
    "Describe",
    "-RunnerRoot",
    String.raw`D:\catalyst-source\actions-runner\actions-runner`,
    "-WorkspaceRoot",
    String.raw`D:\w`,
    "-ExpectedUser",
    String.raw`KELLENSTRIX\kailu`,
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const definition = JSON.parse(result.stdout);
  assert.equal(definition.taskName, "Catalyst Windows Install Verifier");
  assert.equal(definition.user, String.raw`KELLENSTRIX\kailu`);
  assert.equal(definition.logonType, "Interactive");
  assert.equal(definition.runLevel, "Highest");
  assert.equal(definition.delay, "PT30S");
  assert.equal(definition.restartInterval, "PT1M");
  assert.equal(definition.multipleInstances, "IgnoreNew");
  assert.equal(definition.executionTimeLimit, "PT0S");
  assert.equal(definition.installRoot, String.raw`C:\Program Files\Catalyst Release Verifier`);
  assert.equal(definition.dataRoot, String.raw`C:\ProgramData\Catalyst\ReleaseVerifier`);
  assert.equal(definition.workspaceRoot, String.raw`D:\w`);
  assert.equal(
    definition.verifierPowerShell,
    String.raw`C:\Program Files\PowerShell\7\pwsh.exe`,
  );
  assert.match(definition.executable, /WindowsPowerShell\\v1\.0\\powershell\.exe$/iu);
  assert.match(definition.arguments, /-WindowStyle Hidden/u);
  assert.match(definition.arguments, /windows-install-verifier-worker\.mjs/u);
  assert.match(definition.arguments, /policy\.json/u);
  assert.doesNotMatch(definition.arguments, /\$\{|%[A-Za-z_]+%|\.\.\\/u);
  assert.deepEqual(definition.sourceFiles.sort(), [
    "verify-installed-runtime.mjs",
    "verify-windows-install.ps1",
    "windows-install-ticket.mjs",
    "windows-install-verifier-worker.mjs",
  ]);
});
