import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const script = "scripts/release/operator/windows-install-verifier/configure-windows-install-verifier.ps1";
const requestScript = "scripts/release/operator/windows-install-verifier/request-windows-install-verification.ps1";
const installVerifierScript = "scripts/release/operator/windows-install-verifier/verify-windows-install.ps1";
const workerScript =
  "scripts/release/operator/windows-install-verifier/windows-install-verifier-worker.mjs";
const ticketScript =
  "scripts/release/operator/windows-install-verifier/windows-install-ticket.mjs";
const launcherPolicy = "crates/catalyst-doctor-engine/src/policy.rs";
const windowsReleaseWorkflow = ".github/workflows/desktop-release-windows.yml";

function numericConstant(source, name) {
  const match = source.match(
    new RegExp(`(?:const\\s+|\\$)${name}(?::\\s*u64)?\\s*=\\s*([\\d_]+)`, "u"),
  );
  assert.ok(match, `${name} must be an explicit numeric constant`);
  return Number(match[1].replaceAll("_", ""));
}

test("configuration source protects code and separates request/result ACLs", async () => {
  const source = await readFile(script, "utf8");
  assert.match(source, /IsInRole\(\[Security\.Principal\.WindowsBuiltInRole\]::Administrator\)/u);
  assert.match(source, /BUILTIN\\Administrators:\(OI\)\(CI\)F/u);
  assert.match(source, /SYSTEM:\(OI\)\(CI\)F/u);
  assert.match(source, /BUILTIN\\Users:\(OI\)\(CI\)RX/u);
  assert.match(source, /ExpectedUser[^\n]+\(OI\)\(CI\)M/u);
  assert.match(source, /requests/u);
  assert.match(source, /results/u);
  assert.match(source, /working/u);
  assert.match(source, /diagnostics/u);
  assert.match(source, /Export-ScheduledTask/u);
  assert.match(source, /Register-ScheduledTask/u);
  assert.match(source, /Move-Item -LiteralPath \$backup -Destination \$installRoot/u);
  assert.match(source, /existingTaskWasRunning/u);
  assert.match(source, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$WorkspaceRoot/u);
  assert.match(source, /PowerShell\\7\\pwsh\.exe/u);
  assert.doesNotMatch(source, /Get-Command pwsh/iu);
  assert.doesNotMatch(source, /Invoke-Expression|Start-Process[^\n]+-Verb\s+RunAs/iu);
  assert.match(
    source,
    /apps\\desktop\\build\\\$recoveryLockName/u,
    "configuration must source the official desktop recovery lock",
  );
  assert.match(
    source,
    /Copy-Item -LiteralPath \$recoveryLockSource -Destination \(Join-Path \$staging \$recoveryLockName\)/u,
    "the recovery lock must be copied into the ACL-protected verifier generation",
  );
  assert.equal(
    source.match(/if \(\$LASTEXITCODE -ne 0\) \{ throw 'Failed to configure verifier data ACLs\.' \}/gu)?.length,
    4,
  );
});

test("limited request client uses the workflow commit without consulting git", async () => {
  const source = await readFile(requestScript, "utf8");
  assert.match(source, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$SourceCommit/u);
  assert.match(source, /\$SourceCommit -notmatch '\^\[0-9a-fA-F\]\{40\}\$'/u);
  assert.match(source, /--source-commit \$SourceCommit/u);
  assert.match(source, /expectedInstallerSha256/u);
  assert.match(source, /\$result\.installerSha256 -eq \$expectedInstallerSha256/u);
  assert.match(source, /\$result\.version -eq \$ExpectedVersion/u);
  assert.match(source, /\$result\.sourceCommit -eq \$SourceCommit/u);
  assert.match(
    source,
    /Get-Command node -CommandType Application -ErrorAction Stop\s*\|\s*Select-Object -First 1/u,
  );
  assert.match(
    source,
    /@\(Compare-Object \$fields \$expectedFields\)\.Count -ne 0/u,
    "an exact result contract must count an empty Compare-Object result without dereferencing null",
  );
  assert.doesNotMatch(source, /\bgit\b|rev-parse|safe\.directory/iu);
});

test("installed Runtime verification uses Catalyst itself as the Node host", async () => {
  const source = await readFile(installVerifierScript, "utf8");
  assert.match(source, /\$env:ELECTRON_RUN_AS_NODE = '1'/u);
  assert.match(source, /& \$application \$RuntimeVerifierPath --catalyst-root \$catalystRoot/u);
  assert.match(source, /Start-Process -FilePath \$application/u);
  assert.doesNotMatch(source, /runtime\\node\\node\.exe|installed Node Runtime/u);
});

test("elevated qualification starts the installed product through the real Launcher", async () => {
  const source = await readFile(installVerifierScript, "utf8");
  assert.match(
    source,
    /Start-Process -FilePath \$launcher -PassThru/u,
    "the installed Launcher must own the real Electron startup",
  );
  assert.match(source, /\.WaitForExit\(/u);
  assert.match(source, /MainWindowHandle/u);
  assert.match(source, /--type=renderer/u);
  assert.match(source, /CloseMainWindow\(\)/u);
  assert.match(source, /Test-AuthoritativeStartupCompletion/u);
  for (const milestone of [
    "localBackendTransport",
    "businessReady",
    "startupCompleted",
  ]) {
    assert.match(
      source,
      new RegExp(milestone, "u"),
      `installed startup qualification must require ${milestone} evidence`,
    );
  }
  const realLaunch = source.slice(
    source.indexOf("$installedLaunchDataRoot = Join-Path"),
    source.indexOf("$catalystRoot = Join-Path"),
  );
  assert.doesNotMatch(realLaunch, /Start-Process -FilePath \$application/u);
});

test("installed ProductVersion matches the release exactly", async () => {
  const source = await readFile(installVerifierScript, "utf8");
  assert.match(source, /Assert-InstalledProductVersion/u);
  assert.doesNotMatch(source, /\.StartsWith\(\$ExpectedVersion/u);
  assert.match(
    source,
    /\$ActualVersion -ne \$ExpectedVersion[\s\S]+\$ActualVersion -ne "\$ExpectedVersion\.0"/u,
    "Windows may append only its conventional zero revision",
  );
});

test("install qualification timeout layers strictly outlive the serial Launcher contract", async () => {
  const [policy, verifier, worker, request, ticket, workflow] = await Promise.all([
    readFile(launcherPolicy, "utf8"),
    readFile(installVerifierScript, "utf8"),
    readFile(workerScript, "utf8"),
    readFile(requestScript, "utf8"),
    readFile(ticketScript, "utf8"),
    readFile(windowsReleaseWorkflow, "utf8"),
  ]);
  const serialLauncherContractMs = [
    "WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS",
    "WINDOWS_ELECTRON_READY_ABSOLUTE_CAP_MS",
    "WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS",
    "WINDOWS_LOCAL_BACKEND_ABSOLUTE_CAP_MS",
    "WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS",
    "STARTUP_STAGE_ACK_TIMEOUT_MS",
  ].reduce((total, name) => total + numericConstant(policy, name), 0);
  const launcherQualificationMs = numericConstant(
    verifier,
    "LAUNCHER_QUALIFICATION_TIMEOUT_MS",
  );
  const workerTimeoutMs = numericConstant(worker, "VERIFY_TIMEOUT_MS");
  const requestTimeoutMinutes = numericConstant(
    request,
    "INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES",
  );
  const requestTimeoutMs = requestTimeoutMinutes * 60_000;
  const ticketTtlMs = numericConstant(ticket, "INSTALL_TICKET_TTL_MS");
  const workflowTimeoutMinutes = Number(
    workflow.match(/timeout-minutes:\s*(\d+)/u)?.[1],
  );
  const signingWindowMinutes = Number(
    workflow.match(/AddMinutes\((\d+)\)/u)?.[1],
  );

  assert.equal(serialLauncherContractMs, 1_441_000);
  assert.equal(launcherQualificationMs, 1_500_000);
  assert.equal(workerTimeoutMs, 2_100_000);
  assert.equal(requestTimeoutMs, 2_400_000);
  assert.equal(ticketTtlMs, 2_400_000);
  assert.ok(launcherQualificationMs > serialLauncherContractMs);
  assert.ok(
    workerTimeoutMs - launcherQualificationMs >= 10 * 60_000,
    "the elevated worker needs ten minutes after Launcher settlement for the remaining gates",
  );
  assert.ok(
    requestTimeoutMs - workerTimeoutMs >= 5 * 60_000,
    "the limited requester needs five minutes for queue and result publication",
  );
  assert.ok(ticketTtlMs >= requestTimeoutMs);
  assert.ok(
    workflowTimeoutMinutes > signingWindowMinutes + requestTimeoutMinutes,
    "the job must outlive both bounded release phases",
  );
  assert.match(verifier, /WaitForExit\(\$LAUNCHER_QUALIFICATION_TIMEOUT_MS\)/u);
  assert.match(
    request,
    /AddMinutes\(\$INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES\)/u,
  );
});
