import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { prepareElectronNativeHelpers } from "./prepare-electron-native-helpers.mjs";

test("Windows x64 vendor preparation builds the complete native helper set once", async () => {
  const calls = [];
  const outputs = ["Cata Launcher.exe", "Cata Process Supervisor.exe"];
  assert.deepEqual(
    await prepareElectronNativeHelpers({
      platform: "windows-x64",
      buildNativeHelpers: async (...args) => {
        calls.push(args);
        return outputs;
      },
    }),
    outputs,
  );
  assert.deepEqual(calls, [[]]);
});

test("non-Windows vendor preparation does not build Windows native helpers", async () => {
  let called = false;
  assert.deepEqual(
    await prepareElectronNativeHelpers({
      platform: "darwin-arm64",
      buildNativeHelpers: async () => {
        called = true;
      },
    }),
    [],
  );
  assert.equal(called, false);
});

test("native helper build failure blocks Windows vendor preparation", async () => {
  await assert.rejects(
    prepareElectronNativeHelpers({
      platform: "windows-x64",
      buildNativeHelpers: async () => {
        throw new Error("native helper build failed");
      },
    }),
    /native helper build failed/u,
  );
});

test("incomplete native helper output blocks Windows vendor preparation", async () => {
  await assert.rejects(
    prepareElectronNativeHelpers({
      platform: "windows-x64",
      buildNativeHelpers: async () => ["Cata Launcher.exe"],
    }),
    /complete helper set/u,
  );
});

test("Electron preparation owns helper construction before vendor resolution", async () => {
  const preparation = await readFile(
    new URL("../../prepare-electron-vendor.mjs", import.meta.url),
    "utf8",
  );
  const windowsRelease = await readFile(
    new URL("../../release/desktop/build-windows-desktop.mjs", import.meta.url),
    "utf8",
  );
  const helperPreparation = preparation.indexOf(
    "await prepareElectronNativeHelpers({ platform })",
  );
  const vendorResolution = preparation.indexOf(
    "const vendorRoot = runProfileVendorRoot(desktopRoot, platform, runProfile)",
  );
  assert.ok(helperPreparation >= 0 && helperPreparation < vendorResolution);
  assert.match(preparation, /process\.env\.CARGO_TARGET_DIR/u);
  assert.match(
    preparation,
    /path\.resolve\(repoRoot, process\.env\.CARGO_TARGET_DIR\.trim\(\)\)/u,
  );
  assert.doesNotMatch(windowsRelease, /build-windows-doctor\.mjs/u);
  assert.equal(
    windowsRelease.match(/prepare-electron-vendor\.mjs/gu)?.length,
    1,
  );
});
