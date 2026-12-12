import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

// Preparation runs before Electron takes its business-data lock, so it needs separate storage.
function rejectSymlinkAncestors(target) {
  for (let current = target; ; current = path.dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new Error("Source Runtime storage must not contain symlinks.");
    }
    if (path.dirname(current) === current) break;
  }
}

export function sourceRuntimeHome({ dataRoot, worktreeRoot, runtimeExecutable }) {
  if (!path.isAbsolute(dataRoot) || !path.isAbsolute(runtimeExecutable)
    || !lstatSync(runtimeExecutable).isFile()) {
    throw new Error("Source Runtime preparation requires absolute, regular paths.");
  }
  rejectSymlinkAncestors(dataRoot);
  mkdirSync(dataRoot, { recursive: true });
  if (realpathSync(dataRoot) !== path.resolve(dataRoot)) {
    throw new Error("Source Runtime data root must not contain symlinks.");
  }
  const worktreeId = createHash("sha256").update(realpathSync(worktreeRoot)).digest("hex").slice(0, 16);
  const runtimeContentId = createHash("sha256").update(readFileSync(runtimeExecutable)).digest("hex");
  const home = path.join(dataRoot, "source-preparation", "development", worktreeId, runtimeContentId);
  rejectSymlinkAncestors(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (realpathSync(home) !== home) {
    throw new Error("Source Runtime home must not contain symlinks.");
  }
  return home;
}
