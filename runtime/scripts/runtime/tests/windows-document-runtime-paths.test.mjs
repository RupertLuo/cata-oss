import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const script = path.resolve(import.meta.dirname, "../../windows/prepare-document-runtime.ps1");

test("Windows Runtime release authorizes only its exact staging and cache roots", async () => {
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
  const [builder, stager] = await Promise.all([
    readFile(path.join(repositoryRoot, "scripts/runtime/build-runtime-release.ps1"), "utf8"),
    readFile(path.join(repositoryRoot, "scripts/desktop/stage-app-server-runtime.ps1"), "utf8"),
  ]);

  assert.match(builder, /-DestinationRoot\s+\$stage/u);
  assert.match(builder, /-CacheRoot\s+\$targetRoot/u);
  assert.match(stager, /\[string\]\$DestinationRoot/u);
  assert.match(stager, /\[string\]\$CacheRoot/u);
  assert.match(stager, /-DestinationRoot\s+\$DestinationRoot/u);
  assert.match(stager, /-CacheRoot\s+\$CacheRoot/u);
});

async function runDry({ destination, cacheDir, destinationRoot, cacheRoot }) {
  return execFileAsync("pwsh", [
    "-NoProfile",
    "-File", script,
    "-DryRun",
    "-Destination", destination,
    "-CacheDir", cacheDir,
    "-DestinationRoot", destinationRoot,
    "-CacheRoot", cacheRoot,
    "-Component", "pandoc",
  ], { encoding: "utf8", windowsHide: true });
}

test("Windows document Runtime accepts explicitly owned staging and cache roots", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "catalyst-document-paths-"));
  const destinationRoot = path.join(fixture, "staged");
  const cacheRoot = path.join(fixture, "cache-root");
  await Promise.all([
    mkdir(destinationRoot, { recursive: true }),
    mkdir(cacheRoot, { recursive: true }),
  ]);
  try {
    const destination = path.join(destinationRoot, "pandoc");
    const result = await runDry({
      destination,
      cacheDir: path.join(cacheRoot, "document-runtime"),
      destinationRoot,
      cacheRoot,
    });
    assert.match(result.stdout, new RegExp(`RUNTIME_DESTINATION:${destination.replaceAll("\\", "\\\\")}`, "iu"));
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Windows document Runtime rejects a destination outside its explicit staging root", {
  skip: process.platform !== "win32",
}, async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "catalyst-document-paths-"));
  const destinationRoot = path.join(fixture, "staged");
  const cacheRoot = path.join(fixture, "cache-root");
  await Promise.all([
    mkdir(destinationRoot, { recursive: true }),
    mkdir(cacheRoot, { recursive: true }),
  ]);
  try {
    await assert.rejects(() => runDry({
      destination: path.join(fixture, "outside", "pandoc"),
      cacheDir: path.join(cacheRoot, "document-runtime"),
      destinationRoot,
      cacheRoot,
    }), /Destination must stay under its allowed root/u);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
