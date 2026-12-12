import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT_MARKER = ".catalyst-data-root.json";
const POINTER_FILE = "data-location.json";

function isSameOrInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function rootsOverlap(left, right) {
  return isSameOrInside(left, right) || isSameOrInside(right, left);
}

function hasValidCatalystRootMarker(root) {
  try {
    const marker = path.join(root, ROOT_MARKER);
    const metadata = lstatSync(marker);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size > 4096
    ) {
      return false;
    }
    const value = JSON.parse(readFileSync(marker, "utf8"));
    return value?.schemaVersion === 1 && value?.app === "catalyst-workbench";
  } catch {
    return false;
  }
}

function installedAppDataDirectory({ environment, home, platform }) {
  if (platform === "win32") {
    return environment.APPDATA?.trim() || path.join(home, "AppData", "Roaming");
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support");
  }
  return environment.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
}

export function activeProductionDataRoots({
  environment = process.env,
  home = homedir(),
  platform = process.platform,
} = {}) {
  const roots = [];
  const configuredProductionRoot = environment.CATALYST_DATA_ROOT?.trim();
  if (configuredProductionRoot && path.isAbsolute(configuredProductionRoot)) {
    roots.push(path.resolve(configuredProductionRoot));
  }

  const defaultProductionRoot = path.join(
    installedAppDataDirectory({ environment, home, platform }),
    "catalyst_agent",
  );
  roots.push(path.resolve(defaultProductionRoot));

  try {
    const pointer = path.join(defaultProductionRoot, POINTER_FILE);
    const metadata = lstatSync(pointer);
    if (
      metadata.isFile() &&
      !metadata.isSymbolicLink() &&
      metadata.size <= 64 * 1024
    ) {
      const pointedRoot = JSON.parse(
        readFileSync(pointer, "utf8"),
      )?.root?.trim();
      if (pointedRoot && path.isAbsolute(pointedRoot)) {
        roots.push(path.resolve(pointedRoot));
      }
    }
  } catch {
    // Missing or invalid pointers are not active production roots.
  }

  const seen = new Set();
  return roots.filter((root) => {
    const key = platform === "win32" ? root.toLowerCase() : root;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveDevelopmentDataRoot({
  configuredRoot,
  defaultBase,
  environment = process.env,
  productionRoots,
  usesMockAccount = environment.CATALYST_PRODUCT_ACCOUNT_AUTHORITY === "mock",
  worktreeRoot,
}) {
  if (environment.CATALYST_DEV_USE_PRODUCTION_HOME === "1") {
    throw new Error(
      "CATALYST_DEV_USE_PRODUCTION_HOME is forbidden; development data must stay isolated.",
    );
  }
  const configured =
    configuredRoot ?? environment.CATALYST_DEV_DATA_ROOT?.trim();
  if (configured && !path.isAbsolute(configured)) {
    throw new Error("CATALYST_DEV_DATA_ROOT must be an absolute path.");
  }
  if (configured && usesMockAccount) {
    throw new Error(
      "mock Product Account uses its dedicated launcher-owned data root.",
    );
  }
  if (!path.isAbsolute(defaultBase)) {
    throw new Error(
      "the default development data base must be an absolute path.",
    );
  }

  const resolvedBase = path.resolve(defaultBase);
  const worktreeId = createHash("sha256")
    .update(realpathSync(worktreeRoot))
    .digest("hex")
    .slice(0, 16);
  const reusesLegacyDefault =
    !configured &&
    !usesMockAccount &&
    existsSync(resolvedBase) &&
    hasValidCatalystRootMarker(resolvedBase);
  let dataRoot = configured
    ? path.resolve(configured)
    : reusesLegacyDefault
      ? resolvedBase
      : path.join(resolvedBase, "development", worktreeId);
  if (usesMockAccount) dataRoot = path.join(dataRoot, "mock-product-account");

  const activeRoots =
    productionRoots ?? activeProductionDataRoots({ environment });
  if (
    activeRoots.some((productionRoot) => rootsOverlap(dataRoot, productionRoot))
  ) {
    throw new Error(
      "CATALYST_DEV_DATA_ROOT must not overlap an active production Catalyst data root.",
    );
  }
  return dataRoot;
}

export function resolveRuntimeGenerationDataRoot({ dataRoot, worktreeRoot, runtimeContentId }) {
  if (!path.isAbsolute(dataRoot) || !path.isAbsolute(worktreeRoot) || !/^[0-9a-f]{64}$/u.test(runtimeContentId ?? "")) {
    throw new Error("Runtime-isolated development requires absolute roots and a verified Runtime content ID.");
  }
  const worktreeId = createHash("sha256").update(realpathSync(worktreeRoot)).digest("hex").slice(0, 16);
  return path.join(dataRoot, "runtime-generations", runtimeContentId, "development", worktreeId);
}

function argumentValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const dataRoot = resolveDevelopmentDataRoot({
      defaultBase: argumentValue("--default-base"),
      usesMockAccount: process.argv.includes("--mock"),
      worktreeRoot: argumentValue("--worktree-root"),
    });
    process.stdout.write(dataRoot);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
