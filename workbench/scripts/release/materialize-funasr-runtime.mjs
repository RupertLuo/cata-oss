#!/usr/bin/env node

import { appendFile, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { materializeFunAsrRelease } from "../funasr-release.mjs";

export async function materializeLockedFunAsrRuntime({
  platform,
  output,
  cacheRoot,
  token,
  lockPath = path.resolve("runtime/funasr-release.lock.json"),
  materialize = materializeFunAsrRelease,
}) {
  if (!new Set(["windows-x64", "darwin-arm64"]).has(platform)) {
    throw new Error("FunASR materialization platform is invalid");
  }
  const lock = JSON.parse(await readFile(lockPath, "utf8"));
  return materialize({
    lock,
    platform,
    cacheRoot: path.resolve(cacheRoot),
    outputRoot: path.resolve(output),
    token,
  });
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : process.argv[index + 1];
}

async function runCli() {
  const platform = argument("--platform");
  const output = argument("--output");
  const cacheRoot = argument("--cache-root");
  const githubOutput = argument("--github-output");
  if (!platform || !output || !cacheRoot) {
    throw new Error("--platform, --output, and --cache-root are required");
  }
  const result = await materializeLockedFunAsrRuntime({
    platform,
    output,
    cacheRoot,
    token: process.env.CATALYST_RELEASE_TOKEN,
  });
  if (githubOutput) await appendFile(githubOutput, `funasr_root=${result.root}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ platform, contentId: result.contentId, root: result.root })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "FunASR materialization failed"}\n`);
    process.exitCode = 1;
  });
}
