// Boundary: historical Chromium browser state that current runtime code must never mount.
// Recovery code may inspect this metadata only when implementing an explicit, receipt-bound,
// atomic and reversible migration. Ordinary startup, OpenCLI and QCC must not import the legacy
// partition name or infer an owner from its contents.

export const CHROMIUM_PARTITIONS_DIRECTORY = "Partitions";

export const SEALED_LEGACY_BROWSER_PARTITION = Object.freeze({
  activeMountAllowed: false,
  automaticMigrationAllowed: false,
  deletionAllowed: false,
  directory: "Partitions/opencli-default",
  partition: "persist:opencli-default",
  recovery: "explicit-receipt-bound-atomic-migration-only",
  state: "sealed-legacy-mixed-browser-state",
});
