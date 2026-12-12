import assert from "node:assert/strict";
import test from "node:test";

import { resolveDesktopPackageVersion } from "./desktop-package-version.mjs";

test("normal packages keep the committed desktop version", () => {
  assert.equal(resolveDesktopPackageVersion("0.2.12", {}), "0.2.12");
});

test("isolated Beta packages may override the artifact version", () => {
  assert.equal(resolveDesktopPackageVersion("0.2.12", {
    CATALYST_BETA_PACKAGE: "1",
    CATALYST_DESKTOP_VERSION_OVERRIDE: "0.2.13-beta.1",
  }), "0.2.13-beta.1");
  assert.equal(resolveDesktopPackageVersion("0.2.23", {
    CATALYST_BETA_PACKAGE: "1",
    CATALYST_DESKTOP_VERSION_OVERRIDE: "0.2.23-oss",
  }), "0.2.23-oss");
});

test("version overrides fail closed outside Beta packaging", () => {
  assert.throws(() => resolveDesktopPackageVersion("0.2.12", {
    CATALYST_DESKTOP_VERSION_OVERRIDE: "0.2.13-beta.1",
  }), /reserved for isolated Beta/u);
  assert.throws(() => resolveDesktopPackageVersion("0.2.12", {
    CATALYST_BETA_PACKAGE: "1",
    CATALYST_DESKTOP_VERSION_OVERRIDE: "0.2.13",
  }), /X\.Y\.Z-beta\.N/u);
});
