import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {
  PRODUCT_ACCOUNT_AUTHORITIES,
  RUN_PROFILE_MODES,
  embeddedRunProfileMode,
  localBackendCargoFeatures,
  resolveBuilderRunProfile,
  resolveElectronRunProfile,
  resolvePreparationRunProfile,
  resolveRunProfile,
  runProfileVendorRoot,
} from "./run-profile.mjs";

const desktopRoot = path.resolve("/workspace/apps/desktop");

test("maps every RunProfile to one explicit vendor and runtime policy", () => {
  const cases = [
    [
      RUN_PROFILE_MODES.DEVELOPMENT,
      false,
      "development",
      2,
      "development-server",
      "isolated",
    ],
    [
      RUN_PROFILE_MODES.E2E,
      false,
      "development",
      2,
      "development-server",
      "temporary",
    ],
    [RUN_PROFILE_MODES.E2E, true, "packaged", 4, "packaged", "temporary"],
    [RUN_PROFILE_MODES.ADHOC, true, "packaged", 4, "packaged", "persistent"],
    [
      RUN_PROFILE_MODES.FORMAL_RELEASE,
      true,
      "packaged",
      4,
      "packaged",
      "persistent",
    ],
  ];
  for (const [
    mode,
    isPackaged,
    vendorClass,
    schema,
    rendererSource,
    dataPolicy,
  ] of cases) {
    const profile = resolveRunProfile(mode, { isPackaged });
    assert.equal(profile.vendorClass, vendorClass);
    assert.equal(profile.vendorSchemaVersion, schema);
    assert.equal(profile.rendererSource, rendererSource);
    assert.equal(profile.dataPolicy, dataPolicy);
    assert.equal(profile.credentialPolicy, "scrub-release");
    assert.equal(
      profile.productAccountAuthority,
      PRODUCT_ACCOUNT_AUTHORITIES.LIVE,
    );
  }
});

test("mock Product Account authority is explicit and restricted to unpackaged development or E2E", () => {
  for (const mode of [RUN_PROFILE_MODES.DEVELOPMENT, RUN_PROFILE_MODES.E2E]) {
    const profile = resolveElectronRunProfile({
      isPackaged: false,
      environment: {
        CATALYST_RUN_PROFILE:
          mode === RUN_PROFILE_MODES.E2E ? "e2e" : undefined,
        CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "mock",
      },
    });
    assert.equal(profile.productAccountAuthority, "mock");
  }
  for (const packagedMode of [
    RUN_PROFILE_MODES.ADHOC,
    RUN_PROFILE_MODES.FORMAL_RELEASE,
  ]) {
    assert.throws(
      () =>
        resolveElectronRunProfile({
          isPackaged: true,
          packagedMode,
          environment: {
            CATALYST_RUN_PROFILE: "e2e",
            CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "mock",
          },
        }),
      /unavailable/u,
    );
  }
  assert.throws(
    () =>
      resolveElectronRunProfile({
        isPackaged: false,
        environment: {
          CATALYST_DEV_USE_PRODUCTION_HOME: "1",
        },
      }),
    /may not use the production data layout/u,
  );
  assert.throws(
    () =>
      resolveElectronRunProfile({
        isPackaged: false,
        environment: { CATALYST_PRODUCT_ACCOUNT_AUTHORITY: "staging" },
      }),
    /invalid/u,
  );
});

test("keeps development and packaged vendor roots disjoint", () => {
  const development = runProfileVendorRoot(
    desktopRoot,
    "darwin-arm64",
    resolvePreparationRunProfile(RUN_PROFILE_MODES.DEVELOPMENT),
  );
  const packaged = runProfileVendorRoot(
    desktopRoot,
    "darwin-arm64",
    resolvePreparationRunProfile(RUN_PROFILE_MODES.ADHOC),
  );
  assert.equal(
    development,
    path.join(desktopRoot, "vendor/catalyst/development/darwin-arm64"),
  );
  assert.equal(
    packaged,
    path.join(desktopRoot, "vendor/catalyst/packaged/darwin-arm64"),
  );
  assert.notEqual(development, packaged);
});

test("keeps the mock authority feature out of every packaged Local Backend", () => {
  assert.deepEqual(
    localBackendCargoFeatures(resolvePreparationRunProfile("development")),
    ["mock-product-account"],
  );
  assert.deepEqual(
    localBackendCargoFeatures(resolvePreparationRunProfile("e2e")),
    ["mock-product-account"],
  );
  assert.deepEqual(
    localBackendCargoFeatures(resolvePreparationRunProfile("adhoc")),
    [],
  );
  assert.deepEqual(
    localBackendCargoFeatures(resolvePreparationRunProfile("formal-release")),
    [],
  );
});

test("rejects hybrid packaged and development identities", () => {
  assert.throws(
    () => resolveRunProfile("development", { isPackaged: true }),
    /cannot be used/u,
  );
  assert.throws(
    () => resolveRunProfile("adhoc", { isPackaged: false }),
    /requires a packaged/u,
  );
  assert.throws(
    () => resolveRunProfile("formal-release", { isPackaged: false }),
    /requires a packaged/u,
  );
  assert.throws(
    () => resolveRunProfile("unknown", { isPackaged: false }),
    /Unsupported/u,
  );
});

test("builder and Electron resolve through the same profile table", () => {
  assert.equal(resolveBuilderRunProfile({}).mode, RUN_PROFILE_MODES.ADHOC);
  assert.equal(
    resolveBuilderRunProfile({ CATALYST_MACOS_RELEASE: "1" }).mode,
    RUN_PROFILE_MODES.FORMAL_RELEASE,
  );
  assert.equal(
    resolveElectronRunProfile({ isPackaged: false, environment: {} }).mode,
    RUN_PROFILE_MODES.DEVELOPMENT,
  );
  assert.equal(
    resolveElectronRunProfile({
      isPackaged: true,
      environment: { CATALYST_RUN_PROFILE: "e2e" },
      packagedMode: "adhoc",
    }).mode,
    RUN_PROFILE_MODES.E2E,
  );
  assert.throws(
    () =>
      resolveElectronRunProfile({
        isPackaged: true,
        environment: { CATALYST_RUN_PROFILE: "development" },
        packagedMode: "adhoc",
      }),
    /Only the E2E/u,
  );
});

test("packaged metadata accepts only build-time packaged profiles", () => {
  assert.equal(
    embeddedRunProfileMode({ catalystRunProfile: "adhoc" }),
    "adhoc",
  );
  assert.equal(
    embeddedRunProfileMode({ catalystRunProfile: "formal-release" }),
    "formal-release",
  );
  assert.throws(
    () => embeddedRunProfileMode({ catalystRunProfile: "development" }),
    /invalid/u,
  );
});

test("E2E launches an explicit profile without account or Release credentials", async () => {
  const fixture = await readFile(
    new URL("../tests/support/desktop-fixture.ts", import.meta.url),
    "utf8",
  );
  assert.match(fixture, /CATALYST_RUN_PROFILE:\s*"e2e"/u);
  assert.match(fixture, /packagedExecutable \? "packaged" : "dev"/u);
  for (const name of [
    "CATALYST_TEST_ACCOUNT_EMAIL",
    "CATALYST_TEST_ACCOUNT_PASSWORD",
    "CATALYST_E2E_ACCOUNT_EMAIL",
    "CATALYST_E2E_ACCOUNT_PASSWORD",
    "CATALYST_PRODUCT_SESSION_FILE",
    "CATALYST_RELEASE_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ])
    assert.match(fixture, new RegExp(`delete childEnvironment\\.${name}`));
});
