import path from "node:path";

export const RUN_PROFILE_MODES = Object.freeze({
  DEVELOPMENT: "development",
  E2E: "e2e",
  ADHOC: "adhoc",
  FORMAL_RELEASE: "formal-release",
});

export const PRODUCT_ACCOUNT_AUTHORITIES = Object.freeze({
  LIVE: "live",
  MOCK: "mock",
});

const VALID_MODES = new Set(Object.values(RUN_PROFILE_MODES));

export function resolveRunProfile(
  mode,
  {
    isPackaged,
    productAccountAuthority = PRODUCT_ACCOUNT_AUTHORITIES.LIVE,
  } = {},
) {
  if (!VALID_MODES.has(mode))
    throw new Error(`Unsupported Cata RunProfile: ${mode ?? "missing"}.`);
  if (typeof isPackaged !== "boolean") {
    throw new Error(
      "Cata RunProfile resolution requires an explicit packaged state.",
    );
  }
  if (mode === RUN_PROFILE_MODES.DEVELOPMENT && isPackaged) {
    throw new Error(
      "The development RunProfile cannot be used by a packaged application.",
    );
  }
  if (
    (mode === RUN_PROFILE_MODES.ADHOC
      || mode === RUN_PROFILE_MODES.FORMAL_RELEASE)
    && !isPackaged
  ) {
    throw new Error(`${mode} RunProfile requires a packaged application.`);
  }
  if (
    !Object.values(PRODUCT_ACCOUNT_AUTHORITIES).includes(
      productAccountAuthority,
    )
  ) {
    throw new Error("Cata Product Account authority selection is invalid.");
  }
  if (
    productAccountAuthority === PRODUCT_ACCOUNT_AUTHORITIES.MOCK
    && (isPackaged
      || ![RUN_PROFILE_MODES.DEVELOPMENT, RUN_PROFILE_MODES.E2E].includes(mode))
  ) {
    throw new Error(
      "Mock Product Account authority is unavailable for this RunProfile.",
    );
  }

  const vendorClass = isPackaged ? "packaged" : "development";
  return Object.freeze({
    mode,
    isPackaged,
    vendorClass,
    vendorSchemaVersion: isPackaged ? 4 : 2,
    rendererSource: isPackaged ? "packaged" : "development-server",
    dataPolicy:
      mode === RUN_PROFILE_MODES.E2E
        ? "temporary"
        : isPackaged
          ? "persistent"
          : "isolated",
    updates: mode === RUN_PROFILE_MODES.FORMAL_RELEASE ? "release" : "disabled",
    observability: isPackaged ? "bounded" : "detailed",
    credentialPolicy: "scrub-release",
    productAccountAuthority,
  });
}

export function resolvePreparationRunProfile(mode) {
  return resolveRunProfile(mode, {
    isPackaged:
      mode === RUN_PROFILE_MODES.ADHOC
      || mode === RUN_PROFILE_MODES.FORMAL_RELEASE,
  });
}

export function localBackendCargoFeatures(profile) {
  if (!profile || !["development", "packaged"].includes(profile.vendorClass)) {
    throw new Error("Cata RunProfile vendor class is invalid.");
  }
  return profile.vendorClass === "development" ? ["mock-product-account"] : [];
}

export function resolveBuilderRunProfile(environment = process.env) {
  const formalRelease =
    environment.CATALYST_MACOS_RELEASE === "1"
    || environment.CATALYST_WINDOWS_RELEASE === "1";
  return resolveRunProfile(
    formalRelease ? RUN_PROFILE_MODES.FORMAL_RELEASE : RUN_PROFILE_MODES.ADHOC,
    { isPackaged: true },
  );
}

export function resolveElectronRunProfile({
  isPackaged,
  environment = process.env,
  packagedMode = null,
}) {
  if (!isPackaged && environment.CATALYST_DEV_USE_PRODUCTION_HOME === "1") {
    throw new Error("Development may not use the production data layout.");
  }
  const requestedMode = environment.CATALYST_RUN_PROFILE?.trim() || null;
  const productAccountAuthority =
    environment.CATALYST_PRODUCT_ACCOUNT_AUTHORITY?.trim()
    || PRODUCT_ACCOUNT_AUTHORITIES.LIVE;
  if (requestedMode && requestedMode !== RUN_PROFILE_MODES.E2E) {
    throw new Error(
      "Only the E2E RunProfile may override an application's embedded mode.",
    );
  }
  const mode =
    requestedMode
    ?? (isPackaged ? packagedMode : RUN_PROFILE_MODES.DEVELOPMENT);
  if (isPackaged && !packagedMode) {
    throw new Error("Packaged Cata is missing its embedded RunProfile.");
  }
  return resolveRunProfile(mode, {
    isPackaged,
    productAccountAuthority,
  });
}

export function embeddedRunProfileMode(packageMetadata) {
  const mode = packageMetadata?.catalystRunProfile;
  if (
    mode !== RUN_PROFILE_MODES.ADHOC
    && mode !== RUN_PROFILE_MODES.FORMAL_RELEASE
  ) {
    throw new Error("Packaged Cata has an invalid embedded RunProfile.");
  }
  return mode;
}

export function runProfileVendorRoot(desktopRoot, platform, profile) {
  if (typeof desktopRoot !== "string" || !path.isAbsolute(desktopRoot)) {
    throw new Error("Cata desktop root must be absolute.");
  }
  if (typeof platform !== "string" || !platform) {
    throw new Error("Cata vendor platform is required.");
  }
  if (!profile || !["development", "packaged"].includes(profile.vendorClass)) {
    throw new Error("Cata RunProfile vendor class is invalid.");
  }
  return path.join(
    desktopRoot,
    "vendor",
    "catalyst",
    profile.vendorClass,
    platform,
  );
}
