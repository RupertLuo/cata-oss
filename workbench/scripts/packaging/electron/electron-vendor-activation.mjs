import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import {
  recordElectronBestEffortFailure,
} from "../../../apps/desktop/electron/best-effort-diagnostics.mjs";

export async function activateElectronVendor(incoming, destination, {
  processId = process.pid,
  makeDirectory = mkdir,
  move = rename,
  remove = rm,
} = {}) {
  await makeDirectory(path.dirname(destination), { recursive: true });
  const backup = `${destination}.previous-${processId}`;
  await remove(backup, { recursive: true, force: true });
  let hadDestination = false;
  try {
    await move(destination, backup);
    hadDestination = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    await move(incoming, destination);
    await remove(backup, { recursive: true, force: true });
  } catch (error) {
    if (hadDestination) await move(backup, destination).catch((rollbackError) => {
      // error-policy: best-effort vendor rollback cannot replace the activation failure
      recordElectronBestEffortFailure("electron-vendor.rollback", rollbackError);
    });
    throw error;
  }
}
