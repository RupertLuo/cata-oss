import { spawnSync } from "node:child_process";
import { lstat, mkdir, rm, rmdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const engineRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const legacyNodeModules = join(engineRoot, "node_modules");
const legacyTsx = join(legacyNodeModules, "tsx");
const packageTsx = join(engineRoot, "apps", "sheets", "node_modules", "tsx");

let createdNodeModules = false;
let createdLegacyTsx = false;

try {
  await lstat(packageTsx);
  try {
    await lstat(legacyTsx);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    try {
      await lstat(legacyNodeModules);
    } catch (nodeModulesError) {
      if (nodeModulesError.code !== "ENOENT") throw nodeModulesError;
      await mkdir(legacyNodeModules, { recursive: true });
      createdNodeModules = true;
    }
    await symlink(packageTsx, legacyTsx, process.platform === "win32" ? "junction" : "dir");
    createdLegacyTsx = true;
  }

  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "pnpm";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", "pnpm --filter @genoffice/sheets exec vitest run"]
    : ["--filter", "@genoffice/sheets", "exec", "vitest", "run"];
  const result = spawnSync(command, args, { cwd: engineRoot, stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (createdLegacyTsx) await rm(legacyTsx, { force: true, recursive: true });
  if (createdNodeModules) await rmdir(legacyNodeModules).catch((error) => {
    if (error.code !== "ENOTEMPTY") throw error;
  });
}
