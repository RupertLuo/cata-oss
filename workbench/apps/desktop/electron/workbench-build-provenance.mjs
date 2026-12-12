const COMMIT = /^[0-9a-f]{40}$/u;

export function embeddedWorkbenchBuildProvenance({ packageMetadata, runProfile, packagedMode }) {
  if (!runProfile || typeof runProfile.isPackaged !== "boolean") {
    throw new TypeError("Workbench build provenance requires a RunProfile.");
  }
  if (!runProfile.isPackaged) return null;
  const buildCommit = packageMetadata?.catalystWorkbenchCommit;
  if (packagedMode === "adhoc") {
    if (buildCommit === undefined) return null;
    if (typeof buildCommit !== "string" || !COMMIT.test(buildCommit)) {
      throw new Error("Ad-hoc Cata has invalid Workbench build provenance.");
    }
    return Object.freeze({ buildCommit });
  }
  if (packagedMode !== "formal-release" || typeof buildCommit !== "string"
    || !COMMIT.test(buildCommit)) {
    throw new Error("Formal Cata is missing trusted Workbench build provenance.");
  }
  return Object.freeze({ buildCommit });
}
