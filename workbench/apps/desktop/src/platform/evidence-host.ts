// Boundary: the Electron evidence bridge, exposed to Features as one optional capability.
// Features must not read `window.catalystDesktop` themselves: the preload whitelist is the host
// authorization point, and going through here keeps Features renderable outside Electron.

export type EvidenceHost = NonNullable<Window["catalystDesktop"]["evidence"]>;

/** Returns the stable host object, so callers can still detect a host swap by identity. */
export function getEvidenceHost(): EvidenceHost | null {
  return window.catalystDesktop?.evidence ?? null;
}
