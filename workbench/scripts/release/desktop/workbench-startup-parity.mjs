#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  fileURLToPath(new URL("../../../", import.meta.url)),
);

async function source(relativePath) {
  try {
    return await readFile(path.join(repositoryRoot, relativePath), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}

function appearsBefore(text, first, second) {
  const firstIndex = text.indexOf(first);
  const secondIndex = text.indexOf(second);
  return firstIndex >= 0 && secondIndex >= 0 && firstIndex < secondIndex;
}

export async function evaluateWorkbenchStartupParity() {
  const [
    cargo,
    builder,
    installer,
    nativeBuild,
    main,
    failureReporter,
    launcher,
    launcherBinary,
    health,
    startupShell,
    localBackend,
    windowsSandbox,
    rendererLoad,
    startupPipeline,
    backendRecovery,
    gpuRecovery,
    rendererCache,
    updateIpc,
    ffmpegRecovery,
    ffmpegLock,
    observabilityStore,
    stageClient,
    stageServer,
    stageContract,
    windowsProcessJob,
    dataRoot,
    dataRootPreflight,
    windowsProvenance,
    releaseFinalizer,
    deadlinePolicy,
    installVerifier,
    installVerifierConfig,
    windowsReleaseWorkflow,
    desktopReleaseManifest,
    installVerifierWorker,
    installVerifierRequest,
    releasePublisher,
    dataRootRelocationWorker,
    dataRootRelocationExecutor,
    relocationBootstrapProfile,
    rendererStartupReadiness,
    appIdentity,
    installTicket,
  ] = await Promise.all([
    source("apps/windows-doctor/Cargo.toml"),
    source("apps/desktop/electron-builder.config.mjs"),
    source("apps/desktop/build/installer.nsh"),
    source("scripts/packaging/electron/build-windows-doctor.mjs"),
    source("apps/desktop/electron/main.mjs"),
    source("apps/desktop/electron/startup-failure-reporter.mjs"),
    source("apps/windows-doctor/src/launch.rs"),
    source("apps/windows-doctor/src/bin/catalyst-launcher.rs"),
    source("apps/windows-doctor/src/windows/health.rs"),
    source("apps/desktop/electron/startup-shell-window.mjs"),
    source("apps/desktop/electron/local-backend-process.mjs"),
    source("crates/core-service/src/windows_sandbox.rs"),
    source("apps/desktop/electron/renderer-load-recovery.mjs"),
    source("apps/desktop/electron/startup-pipeline.mjs"),
    source("apps/desktop/electron/local-backend-recovery.mjs"),
    source("apps/desktop/electron/gpu-startup-recovery.mjs"),
    source("apps/desktop/electron/renderer-cache-recovery.mjs"),
    source("apps/desktop/electron/update-ipc.mjs"),
    source("apps/windows-doctor/src/windows/electron_runtime_recovery.rs"),
    source("apps/desktop/build/windows-electron-recovery.lock.json"),
    source("apps/desktop/electron/observability-store.mjs"),
    source("apps/desktop/electron/startup-stage-client.mjs"),
    source("apps/windows-doctor/src/stage_channel.rs"),
    source("crates/catalyst-doctor-engine/src/startup.rs"),
    source("apps/windows-doctor/src/windows/process_job.rs"),
    source("apps/desktop/electron/data-root.mjs"),
    source("apps/desktop/electron/data-root-preflight-client.mjs"),
    source("scripts/release/desktop/write-windows-build-provenance.mjs"),
    source("scripts/release/github/finalize-desktop-github-release.mjs"),
    source("crates/catalyst-doctor-engine/src/policy.rs"),
    source(
      "scripts/release/operator/windows-install-verifier/verify-windows-install.ps1",
    ),
    source(
      "scripts/release/operator/windows-install-verifier/configure-windows-install-verifier.ps1",
    ),
    source(".github/workflows/desktop-release-windows.yml"),
    source("scripts/release/github/desktop-release-manifest.mjs"),
    source(
      "scripts/release/operator/windows-install-verifier/windows-install-verifier-worker.mjs",
    ),
    source(
      "scripts/release/operator/windows-install-verifier/request-windows-install-verification.ps1",
    ),
    source("scripts/release/github/publish-windows-release.mjs"),
    source("apps/desktop/electron/data-root-relocation-worker-client.mjs"),
    source("apps/desktop/electron/data-root-relocation-executor.mjs"),
    source("apps/desktop/electron/relocation-bootstrap-profile.mjs"),
    source("apps/desktop/electron/renderer-startup-readiness-recovery.mjs"),
    source("apps/desktop/electron/app-identity.mjs"),
    source(
      "scripts/release/operator/windows-install-verifier/windows-install-ticket.mjs",
    ),
  ]);

  const doctorArtifactText = `${cargo}\n${builder}\n${nativeBuild}`;
  const checks = [
    {
      id: "doctor-product-removed",
      pass: !/name\s*=\s*"catalyst-doctor"|Catalyst Doctor\.exe/u.test(
        doctorArtifactText,
      ),
    },
    {
      id: "doctor-runtime-dependency-removed",
      pass: !/openStartupDoctor|Catalyst Doctor/u.test(
        `${main}\n${failureReporter}`,
      ),
    },
    {
      id: "early-failure-hooks-before-data-root",
      pass: appearsBefore(
        main,
        "installEarlyFailureGuards(",
        "preflightRunProfileDataRoot({",
      ),
    },
    {
      id: "windows-entry-through-launcher",
      pass:
        /CreateShortCut[^\n]+Cata Launcher\.exe/u.test(installer)
        && /StrCpy \$launchLink "\$INSTDIR\\Cata Launcher\.exe"/u.test(
          installer,
        )
        && !/!macro customInstall[^]*\$keepShortcuts[^]*!macroend/u.test(
          installer,
        )
        && /^#!\[cfg_attr\(windows, windows_subsystem = "windows"\)\]/u.test(
          launcherBinary,
        )
        && /argument == "--updated"/u.test(launcherBinary)
        && /LaunchRequest::updated/u.test(launcherBinary)
        && /electron_arguments/u.test(launcher),
    },
    {
      id: "schema4-launcher-health-preflight",
      pass:
        /prepare_launch_environment/u.test(launcher)
        && /run_owned_task_with_timeout/u.test(launcher)
        && /WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS/u.test(deadlinePolicy)
        && /schemaVersion/u.test(health)
        && /bundled/u.test(health)
        && /paths/u.test(health),
    },
    {
      id: "window-before-update-initialization",
      pass: appearsBefore(
        main,
        "createStartupShellWindow({",
        "loadOrCreateUpdateDeviceId(",
      ),
    },
    {
      id: "window-before-runtime-validation",
      pass: appearsBefore(
        main,
        "createStartupShellWindow({",
        "await resolveElectronVendor({",
      ),
    },
    {
      id: "bounded-renderer-load-recovery",
      pass:
        /MAX_RENDERER_LOAD_ATTEMPTS\s*=\s*3/u.test(rendererLoad)
        && /RENDERER_LOAD_ATTEMPT_TIMEOUT_MS\s*=\s*20_000/u.test(rendererLoad)
        && /RENDERER_CACHE_RECOVERY_TIMEOUT_MS\s*=\s*10_000/u.test(
          rendererLoad,
        )
        && /RENDERER_FALLBACK_LOAD_TIMEOUT_MS\s*=\s*10_000/u.test(
          rendererLoad,
        )
        && /cancelPrimary/u.test(rendererLoad)
        && /loadFallback/u.test(rendererLoad),
    },
    {
      id: "main-owned-renderer-readiness-watchdog",
      pass:
        /RENDERER_BACKEND_REQUEST_TIMEOUT_MS\s*=\s*45_000/u.test(
          rendererStartupReadiness,
        )
        && /RENDERER_BUSINESS_READY_TIMEOUT_MS\s*=\s*20_000/u.test(
          rendererStartupReadiness,
        )
        && /MAX_RENDERER_LOAD_ATTEMPTS/u.test(rendererStartupReadiness)
        && /loadRendererFallbackWithTimeout/u.test(rendererStartupReadiness)
        && /rendererStartupReadinessRecovery\.rendererLoaded/u.test(main)
        && /rendererStartupReadinessRecovery\?\.businessReady/u.test(main)
        && /await loadRendererFallbackWithTimeout/u.test(main),
    },
    {
      id: "ten-second-visible-shell-fallback",
      pass: /VISIBLE_SHELL_FALLBACK_MS\s*=\s*10_000/u.test(startupShell),
    },
    {
      id: "explicit-startup-phases-and-timeouts",
      pass:
        [
          "preAppInit",
          "appConfig",
          "windowBringup",
          "backendBringup",
          "rendererReady",
          "postReady",
        ].every((phase) => startupPipeline.includes(phase))
        && /timeoutMs/u.test(startupPipeline)
        && /WINDOWS_ELECTRON_READY_ABSOLUTE_CAP_MS:\s*u64\s*=\s*135_000/u.test(
          deadlinePolicy,
        )
        && /WINDOWS_RENDERER_READY_ABSOLUTE_CAP_MS:\s*u64\s*=\s*180_000/u.test(
          deadlinePolicy,
        ),
    },
    {
      id: "bounded-vendor-config-before-renderer",
      pass:
        /id: "vendor-check"[^]*phase: "appConfig"[^]*dependsOn: \["app-config"\][^]*critical: true[^]*timeoutMs: 60_000/u.test(
          main,
        )
        && /id: "vendor-check"[^]*resolveElectronVendor\([^]*prepareFunasrModelConfig/u.test(
          main,
        )
        && appearsBefore(
          main,
          'id: "vendor-check"',
          'publishStartupStage("vendorCheckComplete"',
        )
        && /id: "main-window-load"[^]*dependsOn: \["vendor-check"\]/u.test(main),
    },
    {
      id: "backend-budget-outlives-windows-sandbox",
      pass:
        /START_TIMEOUT_MS\s*=\s*150_000/u.test(localBackend)
        && /WINDOWS_SANDBOX_SETUP_TIMEOUT[^=]*=\s*Duration::from_secs\(120\)/u.test(
          windowsSandbox,
        ),
    },
    {
      id: "bounded-backend-crash-recovery",
      pass: [
        "500",
        "8_000",
        "MAX_STARTUP_FAILURES",
        "MAX_CRASHES_PER_WINDOW",
        "60_000",
      ].every((token) => backendRecovery.includes(token)),
    },
    {
      id: "gpu-next-launch-fallback",
      pass:
        /24 \* 60 \* 60 \* 1_000/u.test(gpuRecovery)
        && /disableHardwareAcceleration/u.test(gpuRecovery),
    },
    {
      id: "renderer-cache-recovery",
      pass:
        /recoverBeforeRetry/u.test(rendererLoad)
        && /clearCache/u.test(rendererCache)
        && /serviceworkers/u.test(rendererCache),
    },
    {
      id: "post-ready-update-initialization",
      pass:
        /function schedulePostReady\(\)[^]*startupBootstrapSettled[^]*beginDesktopUpdatesPostReady/u.test(
          main,
        )
        && /coordinatorReady/u.test(updateIpc)
        && /coordinator: desktopUpdaterReady/u.test(main),
    },
    {
      id: "pinned-windows-ffmpeg-recovery",
      pass:
        /ffmpeg\.dll\.bak/u.test(ffmpegRecovery)
        && /ShellExecuteExW/u.test(ffmpegRecovery)
        && /MoveFileW/u.test(ffmpegRecovery)
        && /8b7cbc841fd42443cfa4011badb5cf6b9fb41a7a2c277ccbf8e0c321ae44af37/u.test(
          ffmpegLock,
        )
        && /stageWindowsFfmpegBackup/u.test(builder),
    },
    {
      id: "single-bounded-startup-observability-store",
      pass:
        !/diagnostics["',/\\]+startup/u.test(failureReporter)
        && /OBSERVABILITY_TOTAL_MAX_BYTES/u.test(observabilityStore)
        && /recordStartupFailure/u.test(main)
        && !/appendFile|startup\.jsonl|SpoolSettings/u.test(
          `${stageClient}\n${stageServer}`,
        ),
    },
    {
      id: "bounded-symlink-safe-data-root-preflight",
      pass:
        /ensurePlainDirectoryTree/u.test(dataRoot)
        && /isTrustedSystemRootAlias/u.test(dataRoot)
        && /resolveDataRootInWorker/u.test(dataRootPreflight)
        && /CAT-DATA-ROOT-RESOLUTION-TIMEOUT/u.test(dataRootPreflight)
        && /timeoutMs\s*=\s*10_000/u.test(dataRootPreflight)
        && /Worker/u.test(dataRootPreflight),
    },
    {
      id: "visible-bounded-retryable-data-root-relocation",
      pass:
        /DATA_ROOT_RELOCATION_TIMEOUT_MS\s*=\s*300_000/u.test(
          dataRootRelocationWorker,
        )
        && /await worker\.terminate/u.test(dataRootRelocationWorker)
        && /STAGING_OWNER_FILE/u.test(dataRootRelocationExecutor)
        && /recoverOrphanStaging/u.test(dataRootRelocationExecutor)
        && /appObject\.once\("quit", cleanup\)/u.test(relocationBootstrapProfile)
        && appearsBefore(
          main,
          'createStartupShellWindow({',
          'processDataRootRelocationInWorker({',
        )
        && appearsBefore(
          main,
          'publishStartupStage("electronReady"',
          'processDataRootRelocationInWorker({',
        ),
    },
    {
      id: "electron-owned-single-instance-routing",
      pass:
        /createStartupStageClient\(\)[^]*resolveDataRootInWorker\([^]*app\.setPath\("userData", dataRootResolution\.root\)[^]*requestSingleInstanceLock\(\)/u.test(
          main,
        )
        && /if \(!hasInstanceLock\)[^]*startupCompleted[^]*app\.exit\(0\)/u.test(
          main,
        )
        && /relaunchWithoutInheritedStartupChannel[^]*startupCompleted[^]*delete process\.env\.CATALYST_STAGE_PIPE[^]*app\.relaunch\(\)/u.test(
          main,
        )
        && /activateRelocatedDataRoot\([^]*relaunchWithoutInheritedStartupChannel\(\{ completeLauncher: true \}\)/u.test(
          main,
        )
        && !/CATALYST_ACTIVATION_PIPE|createActivationServer/u.test(main),
    },
    {
      id: "authenticated-bounded-terminal-ack",
      pass:
        /STARTUP_STAGE_ACK_TIMEOUT_MS\s*=\s*1_000/u.test(stageClient)
        && /MAX_STAGE_ACK_BYTES\s*=\s*512/u.test(stageClient)
        && /waitForTerminalAck/u.test(stageClient)
        && /ack\.startupSessionId[^]*ack\.processInstanceId[^]*ack\.sequence/u.test(
          stageClient,
        )
        && /StartupStageAck/u.test(stageContract)
        && /deny_unknown_fields/u.test(stageContract)
        && /PIPE_ACCESS_DUPLEX/u.test(windowsProcessJob)
        && /terminal_ack_delivered/u.test(windowsProcessJob),
    },
    {
      id: "ffmpeg-recovery-identity-bound-through-release",
      pass:
        /loadWindowsElectronRecoveryContract/u.test(windowsProvenance)
        && /ffmpegRecoveryIdentity/u.test(windowsProvenance)
        && /loadWindowsElectronRecoveryContract/u.test(releaseFinalizer)
        && /ffmpeg\.dll\.bak/u.test(releaseFinalizer)
        && /windows-electron-recovery\.lock\.json/u.test(installVerifier)
        && /Join-Path \$PSScriptRoot 'windows-electron-recovery\.lock\.json'/u.test(
          installVerifier,
        )
        && /windows-electron-recovery\.lock\.json/u.test(installVerifierConfig)
        && /Get-FileHash/u.test(installVerifier)
        && /request-windows-install-verification\.ps1/u.test(
          windowsReleaseWorkflow,
        )
        && /windows-install-verifier-result\.json/u.test(
          desktopReleaseManifest,
        )
        && /schemaVersion:\s*2/u.test(installVerifierWorker)
        && /installerSha256/u.test(installVerifierWorker)
        && /sourceCommit/u.test(installVerifierWorker)
        && /Cata Launcher\.exe/u.test(installVerifier)
        && /CloseMainWindow/u.test(installVerifier)
        && /installerSha256/u.test(installVerifierRequest)
        && /sourceCommit/u.test(installVerifierRequest)
        && /installerSha256/u.test(releasePublisher)
        && /sourceCommit/u.test(releasePublisher),
    },
    {
      id: "windows-real-entry-identity-and-readiness-qualified",
      pass:
        /com\.ruipul\.catalyst/u.test(appIdentity)
        && /CATALYST_APP_USER_MODEL_ID/u.test(builder)
        && /setAppUserModelId\(CATALYST_APP_USER_MODEL_ID\)/u.test(main)
        && appearsBefore(main, "setAppUserModelId", "createStartupShellWindow({")
        && /Test-AuthoritativeStartupCompletion/u.test(installVerifier)
        && /localBackendTransport/u.test(installVerifier)
        && /businessReady/u.test(installVerifier)
        && /startupCompleted/u.test(installVerifier)
        && /\$ActualVersion -ne \$ExpectedVersion[^]*\$ActualVersion -ne "\$ExpectedVersion\.0"/u.test(
          installVerifier,
        )
        && /LaunchOutcome::StartupFailed[^]*ExitCode::FAILURE/u.test(
          launcherBinary,
        ),
    },
    {
      id: "release-qualification-outlives-serial-launcher-contract",
      pass:
        /WINDOWS_VENDOR_CHECK_ABSOLUTE_CAP_MS:\s*u64\s*=\s*390_000/u.test(
          deadlinePolicy,
        )
        && /WINDOWS_LOCAL_BACKEND_ABSOLUTE_CAP_MS:\s*u64\s*=\s*660_000/u.test(
          deadlinePolicy,
        )
        && /LAUNCHER_QUALIFICATION_TIMEOUT_MS\s*=\s*1500000/u.test(
          installVerifier,
        )
        && /VERIFY_TIMEOUT_MS\s*=\s*2_100_000/u.test(installVerifierWorker)
        && /INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES\s*=\s*40/u.test(
          installVerifierRequest,
        )
        && /INSTALL_TICKET_TTL_MS\s*=\s*2_400_000/u.test(installTicket)
        && /timeout-minutes:\s*160/u.test(windowsReleaseWorkflow),
    },
    {
      id: "post-ready-runs-for-normal-and-degraded-terminal",
      pass:
        /createStartupCoordinator\(\{[^]*onComplete:[^]*schedulePostReady\(\)/u.test(
          main,
        )
        && /\.finally\(\(\) => resolveStartupBootstrapSettled\(\)\)/u.test(main)
        && /completeDegraded/u.test(main),
    },
  ];
  return {
    checks,
    passed: checks.filter((check) => check.pass).length,
    total: checks.length,
  };
}

if (
  process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const result = await evaluateWorkbenchStartupParity();
  for (const check of result.checks) {
    process.stdout.write(`${check.pass ? "PASS" : "FAIL"}\t${check.id}\n`);
  }
  process.stdout.write(`startup_parity_score=${result.passed}\n`);
  process.stdout.write(`startup_parity_total=${result.total}\n`);
  if (
    process.argv.includes("--require-complete")
    && result.passed !== result.total
  ) {
    process.exitCode = 1;
  }
}
