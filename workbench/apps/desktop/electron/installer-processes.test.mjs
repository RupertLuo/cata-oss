import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Installer regression: execute production PowerShell selection against synthetic process
// snapshots. No real processes, registry, or customer data are touched. Trigger on installer
// cleanup changes; run: node --test apps/desktop/electron/installer-processes.test.mjs.
// This does not prove NSIS/UAC behavior or qualify a signed Windows installation.
const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const probe = spawnSync(powershell, ["-NoProfile", "-Command", "exit 0"]);
test("installer process cleanup preserves setup and blocks destructive in-place upgrades", {
  skip: probe.error?.code === "ENOENT" ? `${powershell} unavailable` : false,
}, () => {
  const result = spawnSync(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", fileURLToPath(new URL("./fixtures/installer-processes.test.ps1", import.meta.url)),
  ], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout.match(/^PASS:/gm)?.length, 11, result.stdout);
});
