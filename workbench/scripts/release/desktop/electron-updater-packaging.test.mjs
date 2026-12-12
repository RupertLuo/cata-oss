import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import builderConfig, {
  MAC_UPDATE_ARCHIVE_LIMIT_BYTES,
} from "../../../apps/desktop/electron-builder.config.mjs";

const packageJsonUrl = new URL("../../../apps/desktop/package.json", import.meta.url);

test("desktop pins the official Fayno SDK and electron-updater at runtime", async () => {
  const packageJson = JSON.parse(await readFile(packageJsonUrl, "utf8"));
  assert.equal(packageJson.dependencies["@faynosync/sdk-js"], "0.6.0");
  assert.equal(packageJson.dependencies["electron-updater"], "6.8.9");
  assert.equal(packageJson.devDependencies["electron-builder"], "^26.8.1");
});

test("electron-builder emits generic update metadata without changing application identity", () => {
  assert.equal(builderConfig.appId, "com.ruipul.catalyst");
  assert.equal(builderConfig.productName, "Cata");
  assert.equal(builderConfig.mac.extendInfo.CFBundleDisplayName, "Cata");
  assert.deepEqual(builderConfig.publish, [{
    provider: "generic",
    url: "https://updates-api.wisetokenai.com",
  }]);
  assert.deepEqual(builderConfig.win.target, ["nsis"]);
  assert.deepEqual(builderConfig.mac.target, ["dmg", "zip"]);
  assert.equal(builderConfig.nsis.perMachine, true);
  assert.equal(builderConfig.nsis.oneClick, false);
  assert.match(builderConfig.win.artifactName, /-setup\.\$\{ext\}$/u);
  assert.match(builderConfig.mac.artifactName, /\.\$\{ext\}$/u);
  assert.equal(MAC_UPDATE_ARCHIVE_LIMIT_BYTES, 1024 * 1024 * 1024);
});
