import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { mapBounded } from "../../../shared/async/bounded-worker-pool.mjs";

const execFileAsync = promisify(execFile);

// Catalyst owns and must Developer ID sign these trees. Pandoc already carries a valid upstream
// Developer ID signature; replacing it adds nested signing churn and diverges from the last known
// good macOS notarization pipeline.
export const MACOS_CATALYST_OWNED_RUNTIME_PREFIXES = Object.freeze([
  "bin",
  "funasr",
  "runtime/python",
]);

export const MACOS_ADHOC_RUNTIME_PREFIXES = Object.freeze([
  "bin",
  "funasr",
  "runtime",
]);

export async function signMacExecutable(
  executable,
  { identity, teamId },
  run = runTool,
  {
    sleep = delay,
    attempts = 4,
    retryDelayMs = 15_000,
    onThrottle = () => {},
  } = {},
) {
  if (!identity?.startsWith("Developer ID Application: ")) {
    throw new Error("APPLE_SIGNING_IDENTITY must name a Developer ID Application certificate.");
  }
  if (!/^[A-Z0-9]{10}$/u.test(teamId || "")) {
    throw new Error("APPLE_TEAM_ID must be a ten-character Apple Team ID.");
  }
  const signArgs = [
    "--force",
    "--options", "runtime",
    "--timestamp",
    "--sign", identity,
    executable,
  ];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await run("/usr/bin/codesign", signArgs);
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/timestamp service is not available/iu.test(message) || attempt === attempts) {
        throw error;
      }
      console.warn(
        `Apple timestamp service is unavailable; retrying codesign `
        + `in ${retryDelayMs / 1_000}s (${attempt}/${attempts}).`,
      );
      onThrottle();
      await sleep(retryDelayMs);
    }
  }
  await verifyMacDeveloperIdFile(
    executable,
    { expectedTeamId: teamId, requireHardenedRuntime: true },
    run,
  );
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Developer ID signs every Mach-O under the owned prefixes that does not already satisfy the gate
 * verifyMacDeveloperIdTree applies to them.
 *
 * The Runtime and FunASR payloads arrive ad-hoc signed — their builds have no access to the
 * certificate, which lives in this job's ephemeral keychain and nowhere else. Nothing downstream
 * re-hashes the vendor tree against the Runtime manifest (runtimeContentId is derived from the
 * lock's asset descriptors, and validate_cached_source_root only checks path safety), so signing
 * here is safe. Only files under an owned prefix are touched; the managed Python tree is included
 * because its interpreter and extension modules must satisfy the same hardened Runtime gate.
 * Pandoc ships correctly signed by its own vendor and is none of our business.
 *
 * Skipping files that already pass keeps this idempotent, and avoids a second timestamped signature
 * on the core service binary the caller signs on its own.
 */
export async function signMacOwnedTree(
  root,
  { identity, teamId, ownedRelativePrefixes = [] } = {},
  run = runTool,
  { concurrency = signingConcurrency(), onThrottle = () => {} } = {},
) {
  const canonicalRoot = path.resolve(root);
  const discovered = await mapBounded(await regularFiles(canonicalRoot), concurrency, async (file) => {
    const relative = normalize(path.relative(canonicalRoot, file));
    const owned = ownedRelativePrefixes.some(
      (prefix) => prefix === "" || relative === prefix || relative.startsWith(`${prefix}/`),
    );
    if (!owned) return null;
    const kind = await run("/usr/bin/file", ["-b", file]);
    if (!kind.stdout.includes("Mach-O")) return null;
    if (await alreadySatisfiesGate(file, teamId, run)) return null;
    return { file, relative, depth: relative.split("/").length };
  });
  const pending = discovered.filter(Boolean);
  const signed = [];
  let currentConcurrency = concurrency;
  for (const depth of [...new Set(pending.map(({ depth: value }) => value))].sort((a, b) => b - a)) {
    const level = pending.filter(({ depth: value }) => value === depth);
    const completed = await mapBounded(level, currentConcurrency, async ({ file, relative }) => {
      await signMacExecutable(file, { identity, teamId }, run, {
        onThrottle: () => {
          currentConcurrency = 1;
          onThrottle();
        },
      });
      return relative;
    });
    signed.push(...completed);
  }
  return signed.sort();
}

export async function signMacAdHocTree(
  root,
  { ownedRelativePrefixes = MACOS_ADHOC_RUNTIME_PREFIXES } = {},
  run = runTool,
  { concurrency = signingConcurrency() } = {},
) {
  const canonicalRoot = path.resolve(root);
  const discovered = await mapBounded(await regularFiles(canonicalRoot), concurrency, async (file) => {
    const relative = normalize(path.relative(canonicalRoot, file));
    const owned = ownedRelativePrefixes.some(
      (prefix) => prefix === "" || relative === prefix || relative.startsWith(`${prefix}/`),
    );
    if (!owned) return null;
    const kind = await run("/usr/bin/file", ["-b", file]);
    if (!kind.stdout.includes("Mach-O")) return null;
    if (await hasValidMacSignature(file, run)) return null;
    return { file, relative, depth: relative.split("/").length };
  });
  const pending = discovered.filter(Boolean);
  const signed = [];
  // Keep discovery parallel, but serialize codesign itself. Concurrent ad-hoc signing of the
  // extracted Runtime tree has reproducibly left otherwise independent Runtime executables with
  // modified/invalid signatures on macOS. The affected set is small,
  // so correctness is more valuable than a few seconds of signing throughput.
  for (const depth of [...new Set(pending.map(({ depth: value }) => value))].sort((a, b) => b - a)) {
    const level = pending.filter(({ depth: value }) => value === depth);
    const completed = await mapBounded(level, 1, async ({ file, relative }) => {
      await run("/usr/bin/codesign", [
        "--force",
        "--options", "runtime",
        "--preserve-metadata=entitlements",
        "--sign", "-",
        file,
      ]);
      await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", file]);
      return relative;
    });
    signed.push(...completed);
  }
  return signed.sort();
}

async function hasValidMacSignature(file, run) {
  try {
    await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", file]);
    return true;
  } catch {
    // error-policy: expected-failure an invalid Mach-O signature is represented by a false probe
    return false;
  }
}

async function alreadySatisfiesGate(file, expectedTeamId, run) {
  try {
    await verifyMacDeveloperIdFile(
      file,
      { expectedTeamId, requireHardenedRuntime: true },
      run,
    );
    return true;
  } catch {
    // error-policy: expected-failure a file outside the signing gate is represented by a false probe
    return false;
  }
}

export async function verifyMacDeveloperIdTree(
  root,
  {
    expectedTeamId,
    ownedRelativePrefixes = [],
  } = {},
  run = runTool,
  { concurrency = signingConcurrency() } = {},
) {
  const canonicalRoot = path.resolve(root);
  const files = await regularFiles(canonicalRoot);
  const verified = await mapBounded(files, concurrency, async (file) => {
    const kind = await run("/usr/bin/file", ["-b", file]);
    if (!kind.stdout.includes("Mach-O")) return false;
    const relative = normalize(path.relative(canonicalRoot, file));
    const owned = ownedRelativePrefixes.some(
      (prefix) => prefix === "" || relative === prefix || relative.startsWith(`${prefix}/`),
    );
    await verifyMacDeveloperIdFile(
      file,
      {
        expectedTeamId: owned ? expectedTeamId : undefined,
        requireHardenedRuntime: owned,
      },
      run,
    );
    return true;
  });
  const machOCount = verified.filter(Boolean).length;
  if (machOCount === 0) {
    throw new Error(`macOS release contains no Mach-O files: ${canonicalRoot}`);
  }
}

function signingConcurrency() {
  const configured = Number(process.env.CATALYST_MACOS_SIGNING_CONCURRENCY || "3");
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 8 ? configured : 3;
}

async function verifyMacDeveloperIdFile(
  file,
  { expectedTeamId, requireHardenedRuntime = false },
  run,
) {
  await run("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", file]);
  const details = await run("/usr/bin/codesign", ["-d", "--verbose=4", file], {
    includeStderr: true,
  });
  const output = `${details.stdout}${details.stderr}`;
  if (!output.includes("Authority=Developer ID Application:")) {
    throw new Error(`Mach-O is not Developer ID signed: ${file}`);
  }
  if (!output.includes("Timestamp=")) {
    throw new Error(`Mach-O is missing a secure timestamp: ${file}`);
  }
  if (expectedTeamId && !output.includes(`TeamIdentifier=${expectedTeamId}`)) {
    throw new Error(`Mach-O was not signed by Apple Team ${expectedTeamId}: ${file}`);
  }
  if (requireHardenedRuntime && !/flags=0x[0-9a-f]*10000\(runtime\)/iu.test(output)) {
    throw new Error(`owned Mach-O is missing hardened runtime: ${file}`);
  }
}

async function regularFiles(root) {
  const result = [];
  await visit(root, result);
  return result.sort();
}

async function visit(directory, result) {
  for (const name of await readdir(directory)) {
    const child = path.join(directory, name);
    const metadata = await lstat(child);
    if (metadata.isDirectory()) {
      await visit(child, result);
    } else if (metadata.isFile() && !metadata.isSymbolicLink()) {
      result.push(child);
    }
  }
}

async function runTool(command, args, options = {}) {
  try {
    const result = await execFileAsync(command, args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      stdout: result.stdout || "",
      stderr: options.includeStderr ? result.stderr || "" : "",
    };
  } catch (error) {
    const detail = `${error.stdout || ""}${error.stderr || ""}`.trim();
    throw new Error(`${path.basename(command)} failed for ${args.at(-1)}${detail ? `: ${detail}` : ""}`);
  }
}

function normalize(relative) {
  return relative.split(path.sep).join("/");
}
