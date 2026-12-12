const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const BETA_VERSION = /^\d+\.\d+\.\d+-(?:beta\.\d+|oss(?:\.\d+)?)$/u;

export function resolveDesktopPackageVersion(packageVersion, environment = process.env) {
  if (typeof packageVersion !== "string" || !VERSION.test(packageVersion)) {
    throw new Error("Desktop package.json version is invalid.");
  }

  const override = environment.CATALYST_DESKTOP_VERSION_OVERRIDE?.trim();
  if (!override) return packageVersion;
  if (environment.CATALYST_BETA_PACKAGE !== "1") {
    throw new Error("Desktop version overrides are reserved for isolated Beta packaging.");
  }
  if (!BETA_VERSION.test(override)) {
    throw new Error("Beta package version must use X.Y.Z-beta.N.");
  }
  return override;
}
