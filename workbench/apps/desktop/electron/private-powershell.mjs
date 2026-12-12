import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class PowerShellRuntimeError extends Error {
  constructor(message, supportCode, options) {
    super(message, options);
    this.name = "PowerShellRuntimeError";
    this.supportCode = supportCode;
  }
}

export function validatePowerShellRuntimeLock(lock) {
  const properties = Object.keys(lock ?? {}).sort().join(",");
  const assetProperties = Object.keys(lock?.asset ?? {}).sort().join(",");
  if (
    properties !== "asset,executable,publisher,schemaVersion,version"
    || assetProperties !== "length,name,sha256,url"
    || lock.schemaVersion !== 1
    || !/^7\.\d+\.\d+$/u.test(lock.version ?? "")
    || lock.asset.name !== `PowerShell-${lock.version}-win-x64.zip`
    || lock.asset.url !== `https://github.com/PowerShell/PowerShell/releases/download/v${lock.version}/${lock.asset.name}`
    || !Number.isSafeInteger(lock.asset.length)
    || lock.asset.length < 1
    || !/^[0-9a-f]{64}$/u.test(lock.asset.sha256 ?? "")
    || lock.executable !== "pwsh.exe"
    || lock.publisher !== "Microsoft Corporation"
  ) {
    throw new PowerShellRuntimeError(
      "The bundled PowerShell identity lock is invalid.",
      "CAT-POWERSHELL-INTEGRITY",
    );
  }
  return lock;
}

export async function resolvePrivatePowerShell(catalystRoot) {
  const root = await realpath(catalystRoot);
  return resolvePowerShellAt(root, path.join(root, "runtime", "powershell"));
}

export async function resolveExternalPowerShell(componentRoot) {
  const root = await realpath(componentRoot);
  return resolvePowerShellAt(root, root);
}

async function resolvePowerShellAt(containmentRoot, runtimeBase) {
  let lock;
  try {
    lock = validatePowerShellRuntimeLock(JSON.parse(await readFile(
      path.join(runtimeBase, "runtime.lock.json"),
      "utf8",
    )));
  } catch (error) {
    if (error instanceof PowerShellRuntimeError) throw error;
    throw new PowerShellRuntimeError(
      "The bundled PowerShell identity lock is missing or unreadable.",
      "CAT-POWERSHELL-INTEGRITY",
      { cause: error },
    );
  }
  const runtimeRoot = path.join(runtimeBase, "7");
  const executable = await resolveContainedFile(
    containmentRoot,
    path.join(runtimeRoot, lock.executable),
    "The bundled PowerShell executable is missing.",
    "CAT-POWERSHELL-MISSING",
  );
  const profile = await resolveContainedFile(
    containmentRoot,
    path.join(runtimeRoot, "Catalyst.Profile.ps1"),
    "The Cata PowerShell profile is missing.",
    "CAT-POWERSHELL-PROFILE-MISSING",
  );
  return { executable, profile };
}

async function resolveContainedFile(root, expected, message, supportCode) {
  try {
    const resolved = await realpath(expected);
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error("path escaped Runtime root");
    if (!(await stat(resolved)).isFile()) throw new Error("Runtime path is not a regular file");
    return resolved;
  } catch (error) {
    throw new PowerShellRuntimeError(message, supportCode, { cause: error });
  }
}
