import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const committed = resolve(repoRoot, "apps/catalyst-desktop/src/generated/protocol");
const temporary = mkdtempSync(join(tmpdir(), "catalyst-protocol-"));
const configuredTarget = process.env.CATALYST_PROTOCOL_TARGET_DIR;
const temporaryTarget = configuredTarget
  ? resolve(configuredTarget)
  : mkdtempSync(join(tmpdir(), "catalyst-protocol-target-"));

function hashes(root) {
  const result = new Map();
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else result.set(relative(root, path).replaceAll("\\", "/"), createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  visit(root);
  return result;
}

let deferredError;
let deferredExitCode;
try {
  const generatorExecutable = process.env.CATALYST_PROTOCOL_GENERATOR_EXECUTABLE ?? process.execPath;
  const generatorArgs = generatorExecutable === process.execPath
    ? [process.env.CATALYST_PROTOCOL_GENERATOR_SCRIPT ?? join(scriptDir, "generate-protocol.mjs"), "--out", temporary]
    : ["--out", temporary];
  const generated = spawnSync(generatorExecutable, generatorArgs, {
    cwd: repoRoot,
    stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: temporaryTarget },
  });
  if (generated.error) {
    deferredError = generated.error;
  } else if (generated.status === null) {
    deferredError = new Error(`Protocol generator terminated without an exit status${generated.signal ? ` (${generated.signal})` : ""}.`);
  } else if (generated.status !== 0) {
    deferredExitCode = generated.status;
  } else {
    try {
      const expected = hashes(temporary);
      const actual = hashes(committed);
      const paths = [...new Set([...expected.keys(), ...actual.keys()])].sort();
      const differences = paths.filter((path) => expected.get(path) !== actual.get(path));
      if (differences.length) {
        deferredError = new Error(`Generated desktop protocol is stale:\n${differences.join("\n")}`);
      } else {
        console.log(`Desktop protocol is synchronized (${actual.size} files).`);
      }
    } catch (error) {
      deferredError = error;
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
  if (!configuredTarget) rmSync(temporaryTarget, { recursive: true, force: true });
}

if (deferredError) throw deferredError;
if (deferredExitCode !== undefined) process.exitCode = deferredExitCode;
