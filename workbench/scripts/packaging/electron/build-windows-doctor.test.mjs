import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { buildWindowsDoctor } from "./build-windows-doctor.mjs";

const TARGET = "x86_64-pc-windows-msvc";
const supervisorCargo = await readFile(
  new URL("../../../apps/windows-doctor/Cargo.toml", import.meta.url),
  "utf8",
);
const supervisorContract = await readFile(
  new URL(
    "../../../apps/windows-doctor/src/process_supervisor.rs",
    import.meta.url,
  ),
  "utf8",
);
const supervisorWindows = await readFile(
  new URL(
    "../../../apps/windows-doctor/src/windows/process_job.rs",
    import.meta.url,
  ),
  "utf8",
);
const supervisorBinary = await readFile(
  new URL(
    "../../../apps/windows-doctor/src/bin/catalyst-process-supervisor.rs",
    import.meta.url,
  ),
  "utf8",
);

async function fixture(targetDirectory = "target") {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "catalyst-doctor-build-"));
  const releaseRoot = path.join(repoRoot, targetDirectory, TARGET, "release");
  await mkdir(releaseRoot, { recursive: true });
  await writeFile(path.join(releaseRoot, "catalyst-launcher.exe"), "launcher");
  await writeFile(
    path.join(releaseRoot, "catalyst-process-supervisor.exe"),
    "supervisor",
  );
  return repoRoot;
}

test("uses CARGO_TARGET_DIR and never falls back to stale repository target output", async () => {
  const repoRoot = await fixture("cargo-output");
  const staleRoot = path.join(repoRoot, "target", TARGET, "release");
  await mkdir(staleRoot, { recursive: true });
  for (const name of [
    "catalyst-launcher.exe",
    "catalyst-process-supervisor.exe",
  ])
    await writeFile(path.join(staleRoot, name), `stale:${name}`);

  const outputs = await buildWindowsDoctor({
    arch: "x64",
    platform: "win32",
    repoRoot,
    cargoTargetDir: "cargo-output",
    execFile: async () => {},
  });
  assert.deepEqual(
    await Promise.all(outputs.map((entry) => readFile(entry, "utf8"))),
    ["launcher", "supervisor"],
  );

  await writeFile(
    path.join(
      repoRoot,
      "cargo-output",
      TARGET,
      "release",
      "catalyst-process-supervisor.exe",
    ),
    "",
  );
  await assert.rejects(
    buildWindowsDoctor({
      arch: "x64",
      platform: "win32",
      repoRoot,
      cargoTargetDir: "cargo-output",
      execFile: async () => {},
    }),
    /missing or empty.*catalyst-process-supervisor\.exe/iu,
  );
});

test("builds Windows native helpers with an argument array and copies only the entry points", async () => {
  const repoRoot = await fixture();
  const outputRoot = path.join(
    repoRoot,
    "apps",
    "desktop",
    "build",
    "windows-native",
  );
  await mkdir(outputRoot, { recursive: true });
  await writeFile(path.join(outputRoot, "stale.exe"), "stale");
  const invocations = [];

  const outputs = await buildWindowsDoctor({
    arch: "x64",
    platform: "win32",
    repoRoot,
    execFile: async (file, args, options) =>
      invocations.push({ file, args, options }),
  });

  assert.deepEqual(invocations, [
    {
      file: "cargo",
      args: [
        "build",
        "-p",
        "catalyst-windows-doctor",
        "--release",
        "--target",
        TARGET,
      ],
      options: { cwd: repoRoot, stdio: "inherit" },
    },
  ]);
  assert.deepEqual((await readdir(outputRoot)).sort(), [
    "Cata Launcher.exe",
    "Cata Process Supervisor.exe",
  ]);
  assert.equal(
    await readFile(path.join(outputRoot, "Cata Launcher.exe"), "utf8"),
    "launcher",
  );
  assert.equal(
    await readFile(
      path.join(outputRoot, "Cata Process Supervisor.exe"),
      "utf8",
    ),
    "supervisor",
  );
  assert.deepEqual(
    outputs.map((entry) => path.basename(entry)),
    ["Cata Launcher.exe", "Cata Process Supervisor.exe"],
  );
});

test("rejects unsupported hosts before invoking Cargo", async () => {
  let invoked = false;
  await assert.rejects(
    buildWindowsDoctor({
      arch: "arm64",
      platform: "win32",
      repoRoot: "ignored",
      execFile: async () => {
        invoked = true;
      },
    }),
    /Windows x64/u,
  );
  assert.equal(invoked, false);
});

test("enables fault injection only for an explicit test build", async () => {
  const repoRoot = await fixture();
  const invocations = [];
  await buildWindowsDoctor({
    arch: "x64",
    platform: "win32",
    repoRoot,
    testBuild: true,
    execFile: async (file, args) => invocations.push({ file, args }),
  });
  assert.deepEqual(invocations[0].args.slice(-2), [
    "--features",
    "startup-fault-injection",
  ]);
});

test("rejects a missing or empty native executable", async () => {
  const repoRoot = await fixture();
  await writeFile(
    path.join(
      repoRoot,
      "target",
      TARGET,
      "release",
      "catalyst-process-supervisor.exe",
    ),
    "",
  );
  await assert.rejects(
    buildWindowsDoctor({
      arch: "x64",
      platform: "win32",
      repoRoot,
      execFile: async () => {},
    }),
    /missing or empty.*catalyst-process-supervisor\.exe/iu,
  );
});

test("Windows process supervisor keeps atomic Job ownership and a private bounded stop contract", () => {
  assert.match(supervisorCargo, /name = "catalyst-process-supervisor"/u);
  assert.match(supervisorCargo, /"Win32_System_JobObjects"/u);
  assert.match(supervisorContract, /CATALYST_PROCESS_SUPERVISOR_TOKEN/u);
  assert.match(
    supervisorContract,
    /PROCESS_SUPERVISOR_FRAME_LIMIT: usize = 4 \* 1024/u,
  );
  assert.ok(
    supervisorContract.includes(
      String.raw`status\":\"treeExited\",\"activeProcesses\":0`,
    ),
  );
  assert.match(
    supervisorContract,
    /PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE: i32 = 64/u,
  );
  assert.match(
    supervisorContract,
    /PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE: i32 = 65/u,
  );
  assert.match(
    supervisorContract,
    /PROCESS_SUPERVISOR_UNKNOWN_FAILURE_EXIT_CODE: i32 = 125/u,
  );
  assert.match(supervisorWindows, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/u);
  assert.match(supervisorWindows, /PROC_THREAD_ATTRIBUTE_HANDLE_LIST/u);
  assert.match(supervisorWindows, /PROC_THREAD_ATTRIBUTE_JOB_LIST_VALUE/u);
  assert.match(
    supervisorWindows,
    /CREATE_SUSPENDED \| CREATE_UNICODE_ENVIRONMENT \| EXTENDED_STARTUPINFO_PRESENT/u,
  );
  assert.doesNotMatch(supervisorWindows, /AssignProcessToJobObject/u);
  assert.doesNotMatch(supervisorWindows, /OpenProcess\(/u);
  assert.match(supervisorWindows, /accept_persistent_attachment/u);
  assert.match(supervisorWindows, /PROCESS_SUPERVISOR_ATTACHED_ACK/u);
  assert.match(supervisorWindows, /quarantine_until_empty/u);
  assert.match(supervisorWindows, /GetEnvironmentStringsW/u);
  assert.match(supervisorWindows, /TerminateJobObject/u);
  assert.match(supervisorBinary, /std::panic::catch_unwind/u);
  assert.match(
    supervisorBinary,
    /PROCESS_SUPERVISOR_UNKNOWN_FAILURE_EXIT_CODE/u,
  );
  assert.match(supervisorWindows, /filter_target_environment_block/u);
  assert.doesNotMatch(supervisorWindows, /taskkill/iu);
  const serveStart = supervisorWindows.indexOf("fn serve_attached_parent(");
  const authentication = supervisorWindows.indexOf(
    "if !validate_force_tree_frame(&frame, &token)",
    serveStart,
  );
  const authenticatedTermination = supervisorWindows.indexOf(
    "quarantine_until_empty(&job);",
    authentication,
  );
  assert.ok(serveStart >= 0 && authentication > serveStart);
  assert.ok(authenticatedTermination > authentication);
  assert.match(
    supervisorWindows,
    /write_exact_pipe_frame\(&pipe, PROCESS_SUPERVISOR_ACK\)/u,
  );
});
