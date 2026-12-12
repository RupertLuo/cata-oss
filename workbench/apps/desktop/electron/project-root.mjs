import { lstat as defaultLstat, realpath as defaultRealpath } from "node:fs/promises";
import path from "node:path";

export async function inspectProjectRoot(value, dependencies = {}) {
  const root = String(value || "");
  const unavailable = (code, message, error) => ({
    status: "unavailable",
    ...(dependencies.reportFailure?.(code, message, error, [root]) ?? { code }),
  });
  if (!path.isAbsolute(root)) {
    return unavailable("project_root_invalid", "The project root path is invalid.", new Error("Project root must be absolute."));
  }
  const lstat = dependencies.lstat ?? defaultLstat;
  const realpath = dependencies.realpath ?? defaultRealpath;
  try {
    const metadata = await lstat(root);
    if (metadata.isSymbolicLink()) {
      return unavailable("project_root_symlink", "A project root cannot be a symbolic link.", new Error("Project root is a symbolic link."));
    }
    if (!metadata.isDirectory()) {
      return unavailable("project_root_not_directory", "The project root is not a directory.", new Error("Project root is not a directory."));
    }
    // Resolve the directory only to validate its canonical target. The renderer already
    // authorized `root`; exposing a junction/symlink target would widen that boundary.
    await realpath(root);
    return { status: "available", root };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
    if (code === "ENOENT") return unavailable("project_root_missing", "The project root no longer exists.", error);
    if (code === "EACCES" || code === "EPERM") {
      return unavailable("project_root_denied", "Access to the project root was denied.", error);
    }
    return unavailable("project_root_unavailable", "The project root is unavailable.", error);
  }
}
