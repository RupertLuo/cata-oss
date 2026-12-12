// Boundary: launches one detached writer for an already-bounded fatal diagnostic; no request data.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sanitizeDiagnosticRecordInput } from "./error-log.mjs";

const DEFAULT_HELPER = fileURLToPath(new URL("./fatal-error-log-helper.mjs", import.meta.url));

export function persistFatalRecordDetached(dataRoot, record, {
  execPath = process.execPath,
  helperPath = DEFAULT_HELPER,
  spawnProcess = spawn,
} = {}) {
  try {
    if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) return false;
    const sanitized = sanitizeDiagnosticRecordInput(record);
    const payload = Buffer.from(JSON.stringify(sanitized), "utf8").toString("base64url");
    const child = spawnProcess(execPath, [helperPath, dataRoot, payload], {
      detached: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}
