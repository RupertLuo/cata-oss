import { mkdir as defaultMkdir } from "node:fs/promises";
import { join } from "node:path";

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_NAME_CHARACTER = /[<>:"/\\|?*\u0000-\u001f]/;

export function validateEmptyProjectName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (!name || name === "." || name === "..") return null;
  if (name.endsWith(".") || name.endsWith(" ")) return null;
  if (INVALID_NAME_CHARACTER.test(name) || WINDOWS_RESERVED_NAME.test(name)) return null;
  return name;
}

export async function createEmptyProject(downloadsPath, value, dependencies = {}) {
  const failed = (code, message, error) => ({
    status: "failed",
    ...(dependencies.reportFailure?.(code, message, error) ?? { code }),
  });
  const name = validateEmptyProjectName(value);
  if (!name) return failed("invalid_name", "The project name is invalid.", new Error("Invalid project name."));
  const root = join(downloadsPath, name);
  try {
    await (dependencies.mkdir ?? defaultMkdir)(root, { recursive: false });
    return { status: "created", name, root };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "EEXIST") return failed("already_exists", "A project with this name already exists.", error);
    if (code === "EACCES" || code === "EPERM") {
      return failed("filesystem_denied", "The project directory could not be created because access was denied.", error);
    }
    return failed("filesystem_failed", "The project directory could not be created.", error);
  }
}
