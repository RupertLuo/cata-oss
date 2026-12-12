// Boundary: Node TLS defaults in Electron Main; system trust augments existing CA sources.
import tls from "node:tls";

export function initializeNodeTlsTrust(tlsApi = tls) {
  try {
    tlsApi.setDefaultCACertificates([
      ...tlsApi.getCACertificates("default"),
      ...tlsApi.getCACertificates("system"),
    ]);
    return true;
  } catch {
    // error-policy: best-effort system trust preserves existing defaults; Main records a fixed
    // diagnostic because native errors may contain private certificate or environment details.
    return false;
  }
}
