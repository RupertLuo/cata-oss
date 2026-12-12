import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

const DEVICE_ID_FILE = "desktop-update-device-id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const pending = new Map();

export function loadOrCreateUpdateDeviceId(userDataRoot, dependencies = {}) {
  if (typeof userDataRoot !== "string" || !path.isAbsolute(userDataRoot)) {
    return Promise.reject(new Error("Electron user data root must be absolute."));
  }
  const file = path.join(userDataRoot, DEVICE_ID_FILE);
  const existing = pending.get(file);
  if (existing) return existing;
  const operation = loadOrCreate(file, {
    generateId: dependencies.generateId ?? randomUUID,
  }).finally(() => {
    if (pending.get(file) === operation) pending.delete(file);
  });
  pending.set(file, operation);
  return operation;
}

async function loadOrCreate(file, { generateId }) {
  const stored = await readValidId(file);
  if (stored) return stored;

  const generated = String(generateId()).toLowerCase();
  if (!UUID.test(generated)) throw new Error("Generated update device ID is invalid.");
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${generated}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
    await chmod(file, 0o600);
  } finally {
    await rm(temporary, { force: true }).catch((error) => {
      // error-policy: best-effort temporary ID cleanup cannot replace the authoritative ID result
      recordElectronBestEffortFailure("desktop-update.device-id.cleanup", error);
    });
  }
  return generated;
}

async function readValidId(file) {
  try {
    const value = (await readFile(file, "utf8")).trim();
    return UUID.test(value) ? value : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
