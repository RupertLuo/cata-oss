// Boundary: Renderer platform adapter for the data-root and legacy-migration host APIs.
// Thin typed wrappers over window.catalystDesktop so components/tests don't touch the
// global bridge directly.

const bridge = () => window.catalystDesktop;

export function hasDataMigrationSupport(): boolean {
  return Boolean(
    window.catalystDesktop?.dataRoot
    && window.catalystDesktop?.migration,
  );
}

export const dataRoot = {
  get: () => bridge().dataRoot.get(),
  pick: () => bridge().dataRoot.pick(),
  inspect: (root: string) => bridge().dataRoot.inspect(root),
  set: (root: string, moveData?: boolean) => bridge().dataRoot.set(root, moveData),
  clear: () => bridge().dataRoot.clear(),
  relaunch: () => bridge().dataRoot.relaunch(),
  onProgress: (callback: (payload: { step: string; detail: string | null }) => void) =>
    bridge()?.dataRoot?.onProgress(callback) ?? (() => {}),
};

export const dataRecovery = {
  recover: (domain: string) => bridge().dataRecovery.recover(domain),
};

export const migration = {
  detect: (legacyRoot?: string) => bridge().migration.detect(legacyRoot),
  run: (legacyRoot?: string) => bridge().migration.run(legacyRoot),
  describeDeletion: (legacyRoot?: string) => bridge().migration.describeDeletion(legacyRoot),
  deleteLegacy: (legacyRoot?: string) => bridge().migration.deleteLegacy(legacyRoot),
  // Subscribing must not crash when the host bridge predates the migration
  // namespace (older preload, and the component tests' minimal bridge mock).
  onProgress: (callback: (payload: { step: string; detail: string | null }) => void) =>
    bridge()?.migration?.onProgress(callback) ?? (() => {}),
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
