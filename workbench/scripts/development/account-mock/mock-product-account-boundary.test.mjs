import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const electronRoot = new URL("../../../apps/desktop/electron/", import.meta.url);

test("mock Product Account control stays outside Renderer and packaged vendor capabilities", async () => {
  const [
    preload,
    main,
    localBackendProcess,
    vendorPreparer,
    macosLauncher,
    controlCli,
    stableFacade,
  ] = await Promise.all([
    readFile(new URL("preload.cjs", electronRoot), "utf8"),
    readFile(new URL("main.mjs", electronRoot), "utf8"),
    readFile(new URL("local-backend-process.mjs", electronRoot), "utf8"),
    readFile(new URL("../../prepare-electron-vendor.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../macos-dev.sh", import.meta.url), "utf8"),
    readFile(new URL("./mock-product-account-control.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../mock-product-account-control.mjs", import.meta.url), "utf8"),
  ]);

  assert.doesNotMatch(
    preload,
    /mockProductAccount|mock-product-account|CATALYST_PRODUCT_ACCOUNT_AUTHORITY/u,
  );
  assert.doesNotMatch(main, /ipcMain\.(?:handle|on)\([^\n]*(?:mock|product-account-authority)/iu);
  const preflightIndex = main.indexOf("preflightRunProfileDataRoot({");
  const resolveIndex = main.indexOf("await resolveDataRootInWorker({");
  assert.ok(
    preflightIndex >= 0 && resolveIndex > preflightIndex,
    "isolated E2E/mock roots must be verified before the generic resolver can write a marker",
  );
  assert.match(
    main,
    /transition:\s*localBackendMockProductAccountControl/u,
  );
  assert.match(
    main,
    /if \(runProfile\.productAccountAuthority !== "mock" && !agentBrowserHost\) \{/u,
  );
  assert.match(
    localBackendProcess,
    /ownedLocalBackend\?\.productAccountAuthority !== "mock"/u,
  );
  assert.doesNotMatch(vendorPreparer, /["']mock-product-account["']/u);
  assert.match(controlCli, /mockProductAccountControlDescriptorPath/u);
  assert.match(
    stableFacade,
    /development\/account-mock\/mock-product-account-control\.mjs/u,
  );
  for (const name of [
    "CATALYST_TEST_ACCOUNT_EMAIL",
    "CATALYST_TEST_ACCOUNT_PASSWORD",
    "CATALYST_E2E_ACCOUNT_EMAIL",
    "CATALYST_E2E_ACCOUNT_PASSWORD",
    "CATALYST_PRODUCT_SESSION_FILE",
  ]) {
    assert.match(main, new RegExp(`delete process\\.env\\.${name}`));
    assert.match(localBackendProcess, new RegExp(`["']${name}["']`));
    assert.match(macosLauncher, new RegExp(`unset [^\\n]*${name}`));
  }
});
