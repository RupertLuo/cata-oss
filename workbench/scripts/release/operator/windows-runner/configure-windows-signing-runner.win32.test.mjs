import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL(
  "./configure-windows-signing-runner.ps1",
  import.meta.url,
));

test("signing runner task uses an interactive least-privilege logon trigger", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("pwsh", [
    "-NoProfile",
    "-File",
    script,
    "-Mode",
    "Describe",
    "-RunnerRoot",
    "D:\\catalyst-source\\actions-runner\\actions-runner",
    "-ExpectedUser",
    "KELLENSTRIX\\kailu",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const definition = JSON.parse(result.stdout);
  assert.equal(definition.taskName, "Catalyst Workbench Signing Runner");
  assert.equal(definition.user, "KELLENSTRIX\\kailu");
  assert.equal(definition.logonType, "Interactive");
  assert.equal(definition.runLevel, "Limited");
  assert.equal(definition.delay, "PT30S");
  assert.equal(definition.restartInterval, "PT1M");
  assert.equal(definition.multipleInstances, "IgnoreNew");
  assert.match(
    definition.executable,
    /^C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu,
  );
  assert.match(definition.arguments, /-WindowStyle Hidden/u);
  assert.match(definition.arguments, /run\.cmd/u);
});
