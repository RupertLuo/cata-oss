// Boundary: Renderer adapter for the Main-owned desktop version capability.

import { recordBestEffortFailure } from "./error-diagnostics";

export async function readAppVersion(): Promise<string | null> {
  const getVersion = window.catalystDesktop?.getVersion;
  if (!getVersion) return null;
  try {
    const version = await getVersion();
    return typeof version === "string" && version.length > 0 ? version : null;
  } catch (error) {
    // error-policy: best-effort version display cannot affect Renderer startup
    recordBestEffortFailure("desktop.version.read", error);
    return null;
  }
}
