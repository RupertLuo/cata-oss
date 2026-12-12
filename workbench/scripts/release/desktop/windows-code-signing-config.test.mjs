import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const configUrl = new URL(
  "../../../apps/desktop/electron-builder.config.mjs",
  import.meta.url,
).href;

function loadConfig(environment) {
  return spawnSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `import(${JSON.stringify(configUrl)}).then(({ default: config }) => process.stdout.write(JSON.stringify({ forceCodeSigning: config.forceCodeSigning, sign: config.win.signtoolOptions })))`,
  ], {
    encoding: "utf8",
    env: { ...process.env, ...environment },
  });
}

test("formal Windows packaging requires every signing value", () => {
  const result = loadConfig({
    CATALYST_ELECTRON_PLATFORM: "windows-x64",
    CATALYST_WINDOWS_RELEASE: "1",
    CATALYST_WORKBENCH_COMMIT: "a".repeat(40),
    CATALYST_WINDOWS_CERT_SHA1: "",
    CATALYST_WINDOWS_PUBLISHER: "",
    CATALYST_WINDOWS_TIMESTAMP_URL: "",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CATALYST_WINDOWS_CERT_SHA1 is required/u);
});

test("formal Windows packaging selects the SimplySign certificate by thumbprint", () => {
  const result = loadConfig({
    CATALYST_ELECTRON_PLATFORM: "windows-x64",
    CATALYST_WINDOWS_RELEASE: "1",
    CATALYST_WORKBENCH_COMMIT: "a".repeat(40),
    CATALYST_WINDOWS_CERT_SHA1: "DC07 5A15 78C9 06AA 1AA8 B8D2 9464 FECC 7685 9727",
    CATALYST_WINDOWS_PUBLISHER: "Shanghai WiseToken Technology Co., Ltd.",
    CATALYST_WINDOWS_TIMESTAMP_URL: "http://timestamp.sectigo.com",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    forceCodeSigning: true,
    sign: {
      certificateSha1: "DC075A1578C906AA1AA8B8D29464FECC76859727",
      publisherName: "Shanghai WiseToken Technology Co., Ltd.",
      rfc3161TimeStampServer: "http://timestamp.sectigo.com",
      signingHashAlgorithms: ["sha256"],
    },
  });
});
