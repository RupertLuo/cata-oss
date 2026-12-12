// Boundary: owns removal of the one disposable Chromium profile used while relocation runs.

import path from "node:path";
import { rmSync } from "node:fs";

export function registerRelocationBootstrapProfileCleanup(
  profileRoot,
  {
    appObject,
    processObject = process,
    removeProfile = rmSync,
    onFailure = () => {},
  } = {},
) {
  if (typeof profileRoot !== "string" || !path.isAbsolute(profileRoot)) {
    throw new TypeError("Relocation bootstrap profile root must be absolute.");
  }
  const exactProfileRoot = path.resolve(profileRoot);
  if (exactProfileRoot !== profileRoot) {
    throw new TypeError(
      "Relocation bootstrap profile root must be normalized.",
    );
  }
  if (!appObject || typeof appObject.once !== "function") {
    throw new TypeError(
      "Electron app lifecycle is required for profile cleanup.",
    );
  }
  let removed = false;
  const cleanup = () => {
    if (removed) return;
    try {
      // Electron's `quit` follows BrowserWindow release. `process.exit` is a fallback for the
      // immediate app.exit paths. Keep deletion synchronous and scoped to the exact mkdtemp result.
      removeProfile(exactProfileRoot, { recursive: true, force: true });
      removed = true;
    } catch (error) {
      onFailure(error);
    }
  };
  appObject.once("quit", cleanup);
  processObject.once("exit", cleanup);
  return exactProfileRoot;
}
