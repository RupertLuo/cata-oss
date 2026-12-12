import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  MAX_RENDERER_LOAD_ATTEMPTS,
  RENDERER_CACHE_RECOVERY_TIMEOUT_MS,
  RENDERER_FALLBACK_LOAD_TIMEOUT_MS,
  RENDERER_LOAD_ATTEMPT_TIMEOUT_MS,
} from "../../../apps/desktop/electron/renderer-load-recovery.mjs";
import {
  RENDERER_BACKEND_REQUEST_TIMEOUT_MS,
  RENDERER_BUSINESS_READY_TIMEOUT_MS,
} from "../../../apps/desktop/electron/renderer-startup-readiness-recovery.mjs";

const source = await readFile(
  new URL("./test-windows-startup-rescue.ps1", import.meta.url),
  "utf8",
);
const launcherSource = await readFile(
  new URL(
    "../../../apps/windows-doctor/src/bin/catalyst-launcher.rs",
    import.meta.url,
  ),
  "utf8",
);
const buildSource = await readFile(
  new URL("../../packaging/electron/build-windows-doctor.mjs", import.meta.url),
  "utf8",
);
const deadlinePolicySource = await readFile(
  new URL(
    "../../../crates/catalyst-doctor-engine/src/policy.rs",
    import.meta.url,
  ),
  "utf8",
);

test("startup rescue exercises every pre-window boundary", () => {
  for (const fault of [
    "electron-spawn",
    "electron-ready",
    "vendor-check",
    "core-spawn",
    "core-transport",
    "renderer-load",
  ])
    assert.match(source, new RegExp(fault, "u"));
  assert.match(source, /CAT-ELECTRON-EARLY-EXIT/u);
});

test("fault injection is build gated, bounded, and stripped from production", () => {
  assert.match(buildSource, /startup-fault-injection/u);
  assert.match(buildSource, /CATALYST_TEST_BUILD/u);
  assert.match(launcherSource, /cfg\(feature = "startup-fault-injection"\)/u);
  assert.match(launcherSource, /remove_var\("CATALYST_TEST_FAULT"\)/u);
  assert.match(source, /CATALYST_TEST_BUILD/u);
  assert.match(source, /CATALYST_TEST_RESULT_ID/u);
  assert.match(source, /Get-AuthenticodeSignature/u);
  assert.match(source, /TimeStamperCertificate/u);
  assert.match(source, /WaitForExit\(\$TimeoutSeconds \* 1000\)/u);
  assert.doesNotMatch(source, /ConvertTo-Json[^\n]*Depth\s+(?:[7-9]|\d{2,})/u);
});

test("acceptance report excludes paths and protects the user-data sentinel", () => {
  assert.match(source, /sentinel/u);
  assert.match(source, /lastConfirmedStage/u);
  assert.match(source, /supportCode/u);
  assert.doesNotMatch(source, /startup\.jsonl|incident-\*\.json/u);
  assert.doesNotMatch(source, /["']applicationRoot["']\s*=/iu);
  assert.doesNotMatch(source, /["']diagnosticsRoot["']\s*=/iu);
});

test("Windows-only launcher helpers are not compiled as dead code on other platforms", () => {
  assert.match(
    launcherSource,
    /^#!\[cfg_attr\(windows, windows_subsystem = "windows"\)\]/u,
    "the installed launcher must use the Windows GUI subsystem so startup does not flash a console",
  );
  for (const helper of ["launch_request", "strip_test_environment"]) {
    assert.match(
      launcherSource,
      new RegExp(
        `#\\[cfg\\(windows\\)\\]\\r?\\n(?:#\\[[^\\n]+\\]\\r?\\n)*fn ${helper}\\(`,
        "u",
      ),
    );
  }
});

test("acceptance launches the real Electron executable and waits for a visible window", () => {
  assert.match(
    source,
    /\$application\s*=\s*Join-Path \$ApplicationRoot 'Cata\.exe'/u,
  );
  assert.match(source, /function Invoke-HealthyElectronCase/u);
  assert.match(source, /Start-Process -FilePath \$application/u);
  assert.match(source, /MainWindowHandle/u);
  assert.match(source, /--type=renderer/u);
  assert.match(source, /DevToolsActivePort/u);
  assert.match(source, /\/json/u);
  assert.doesNotMatch(
    source,
    /\$targets\s*=\s*@\(Invoke-RestMethod/u,
    "Invoke-RestMethod JSON arrays must not be wrapped into a nested PowerShell array",
  );
  assert.match(source, /document\.readyState/u);
  assert.match(source, /did-finish-load/u);
  assert.match(source, /CancellationTokenSource/u);
  assert.match(source, /FromSeconds\(2\)/u);
  assert.doesNotMatch(source, /\[Threading\.CancellationToken\]::None/u);
  assert.match(source, /Invoke-HealthyElectronCase/u);
  assert.match(source, /\[switch\]\$HealthyOnly/u);
  assert.match(source, /processes remained after shutdown/u);
});

test("healthy acceptance crosses the real Launcher-to-Electron boundary", () => {
  assert.match(source, /function Invoke-HealthyLauncherCase/u);
  assert.match(
    source,
    /function Invoke-HealthyLauncherCase[^]*Start-Process -FilePath \$launcher[^]*Wait-TestProcess[^]*--type=renderer/u,
  );
  assert.match(
    source,
    /Invoke-HealthyLauncherCase\s+Invoke-HealthyElectronCase/u,
  );
});

test("startup rescue has no standalone Doctor product", () => {
  assert.doesNotMatch(buildSource, /Catalyst Doctor|catalyst-doctor\.exe/u);
  assert.doesNotMatch(source, /Catalyst Doctor|DoctorRequired/u);
  assert.match(source, /StartupFailed/u);
  assert.match(launcherSource, /--launcher-smoke-child/u);
});

test("Launcher returns a failing process status for a handled startup failure", () => {
  assert.match(
    launcherSource,
    /LaunchOutcome::Started => std::process::ExitCode::SUCCESS/u,
  );
  assert.match(
    launcherSource,
    /LaunchOutcome::StartupFailed \{ \.\. \} => std::process::ExitCode::FAILURE/u,
  );
  assert.match(
    source,
    /Wait-TestProcess -Process \$process -CaseName "\$Fault Launcher" -ExpectFailure/u,
    "fault acceptance must observe the Launcher's public nonzero exit contract",
  );
});

test("Launcher RendererReady deadline strictly outlives the complete Electron recovery budget", () => {
  const match = deadlinePolicySource.match(
    /WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS:\s*u64\s*=\s*([\d_]+)/u,
  );
  assert.ok(
    match,
    "Launcher RendererReady cap must be an explicit public constant",
  );
  const launcherCapMs = Number(match[1].replaceAll("_", ""));
  const electronRecoveryBudgetMs =
    MAX_RENDERER_LOAD_ATTEMPTS * RENDERER_LOAD_ATTEMPT_TIMEOUT_MS +
    (MAX_RENDERER_LOAD_ATTEMPTS - 1) * RENDERER_CACHE_RECOVERY_TIMEOUT_MS +
    RENDERER_BACKEND_REQUEST_TIMEOUT_MS +
    RENDERER_BUSINESS_READY_TIMEOUT_MS +
    RENDERER_FALLBACK_LOAD_TIMEOUT_MS;

  assert.ok(
    launcherCapMs > electronRecoveryBudgetMs,
    `Launcher ${launcherCapMs}ms cap must be outside Electron's ${electronRecoveryBudgetMs}ms recovery budget`,
  );
});
