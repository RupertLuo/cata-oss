#!/usr/bin/env node

import { spawn } from "node:child_process";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TARGET = "x86_64-pc-windows-msvc";
const BINARIES = [
  ["catalyst-launcher.exe", "Cata Launcher.exe"],
  ["catalyst-process-supervisor.exe", "Cata Process Supervisor.exe"],
];

const defaultRepoRoot = fileURLToPath(new URL("../../../", import.meta.url));

export async function buildWindowsDoctor({
  arch = process.arch,
  platform = process.platform,
  repoRoot = defaultRepoRoot,
  cargoTargetDir = process.env.CARGO_TARGET_DIR?.trim() || null,
  testBuild = process.env.CATALYST_TEST_BUILD === "1",
  execFile: run = spawnFile,
} = {}) {
  if (platform !== "win32" || arch !== "x64") {
    throw new Error(
      `Windows x64 is required to build Catalyst native helpers; got ${platform}-${arch}.`,
    );
  }

  const cargoArguments = [
    "build",
    "-p",
    "catalyst-windows-doctor",
    "--release",
    "--target",
    TARGET,
  ];
  if (testBuild) cargoArguments.push("--features", "startup-fault-injection");
  await run("cargo", cargoArguments, { cwd: repoRoot, stdio: "inherit" });

  const targetRoot = cargoTargetDir
    ? path.resolve(repoRoot, cargoTargetDir)
    : path.join(repoRoot, "target");
  const releaseRoot = path.join(targetRoot, TARGET, "release");
  const outputRoot = path.join(
    repoRoot,
    "apps",
    "desktop",
    "build",
    "windows-native",
  );
  await rm(outputRoot, { force: true, recursive: true });
  await mkdir(outputRoot, { recursive: true });

  const outputs = [];
  for (const [sourceName, destinationName] of BINARIES) {
    const source = path.join(releaseRoot, sourceName);
    let metadata;
    try {
      metadata = await stat(source);
    } catch {
      throw new Error(`missing or empty native executable: ${sourceName}`);
    }
    if (!metadata.isFile() || metadata.size < 1) {
      throw new Error(`missing or empty native executable: ${sourceName}`);
    }
    const destination = path.join(outputRoot, destinationName);
    await copyFile(source, destination);
    outputs.push(destination);
  }
  return outputs;
}

function spawnFile(file, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, options);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`${file} exited ${code ?? signal ?? "without a status"}`),
        );
    });
  });
}

if (
  process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href
) {
  buildWindowsDoctor().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
