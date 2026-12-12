import path from "node:path";

import { buildWindowsDoctor } from "./build-windows-doctor.mjs";

const REQUIRED_NATIVE_HELPERS = [
  "Cata Launcher.exe",
  "Cata Process Supervisor.exe",
];

export async function prepareElectronNativeHelpers({
  platform,
  buildNativeHelpers = buildWindowsDoctor,
} = {}) {
  if (platform !== "windows-x64") return [];
  const outputs = await buildNativeHelpers();
  if (
    !Array.isArray(outputs)
    || outputs
      .map((output) => path.basename(output))
      .sort()
      .join("\0") !== REQUIRED_NATIVE_HELPERS.join("\0")
  ) {
    throw new Error(
      "Windows native helper build did not produce the complete helper set.",
    );
  }
  return outputs;
}
