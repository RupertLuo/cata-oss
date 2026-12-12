import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  selectDesktopRuntimeLock,
  validateProductionRuntimeStageManifest,
} from "./electron-vendor-contracts.mjs";
import {
  DESKTOP_RUNTIME_PUBLIC_BASE_URL,
  desktopRuntimeComponentSetId,
} from "../../release/desktop-runtime-oss.mjs";

const sha = "a".repeat(64);

test("desktop Runtime selection requires a complete published FunASR component", () => {
  const component = {
    name: "funasr",
    contentId: sha,
    manifestSha256: sha,
    sha256: "b".repeat(64),
    url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/desktop-runtime/v1/darwin-arm64/funasr/${sha}/${sha}.zip`,
    length: 1,
    fileCount: 1,
    unpackedLength: 1,
  };
  const lock = {
    schemaVersion: 2,
    published: true,
    signingKeyId: "fixture",
    signingPublicKeyPem: "public key",
    platforms: {
      "darwin-arm64": {
        componentSetId: desktopRuntimeComponentSetId({
          platform: "darwin-arm64", components: [component],
        }),
        manifestDigest: "c".repeat(64),
        components: [component],
      },
    },
  };

  assert.equal(selectDesktopRuntimeLock(lock, "darwin-arm64").components[0], component);
  const v3Component = {
    ...component,
    url: `${DESKTOP_RUNTIME_PUBLIC_BASE_URL}/desktop-runtime/v3/darwin-arm64/funasr/${sha}/${component.sha256}.zip`,
  };
  const v3 = {
    ...lock,
    schemaVersion: 3,
    platforms: { "darwin-arm64": {
      componentSetId: desktopRuntimeComponentSetId({
        platform: "darwin-arm64", components: [v3Component], identityVersion: 2,
      }),
      components: [v3Component],
    } },
  };
  assert.equal(selectDesktopRuntimeLock(v3, "darwin-arm64").components[0], v3Component);
  assert.throws(() => selectDesktopRuntimeLock({
    ...v3,
    platforms: { "darwin-arm64": {
      ...v3.platforms["darwin-arm64"], manifestDigest: "c".repeat(64),
    } },
  }, "darwin-arm64"), /does not match/u);
  assert.throws(
    () => selectDesktopRuntimeLock({ ...lock, published: false }, "darwin-arm64"),
    /does not match/u,
  );
  assert.throws(
    () => selectDesktopRuntimeLock({
      ...lock,
      platforms: { "darwin-arm64": {
        ...lock.platforms["darwin-arm64"], components: [],
      } },
    }, "darwin-arm64"),
    /does not match/u,
  );
});

test("production stage manifest binds the Runtime and Skill identities", async () => {
  const runtime = JSON.parse(await readFile(
    new URL("../../../runtime/runtime-release.lock.json", import.meta.url),
    "utf8",
  ));
  const skills = JSON.parse(await readFile(
    new URL("../../../runtime/skill-release.lock.json", import.meta.url),
    "utf8",
  ));
  const identity = runtime.platforms["darwin-arm64"];
  const manifest = {
    schemaVersion: 1,
    platform: "darwin-arm64",
    runtimeVersion: identity.runtimeVersion,
    skillReleaseId: skills.releaseId,
    privateProtocolVersion: identity.privateProtocolVersion,
    protocolSchemaDigest: identity.protocolSchemaDigest,
    runtimeContentId: "d".repeat(64),
    skillContentId: "e".repeat(64),
  };

  assert.doesNotThrow(() => validateProductionRuntimeStageManifest(
    manifest,
    runtime,
    skills,
    "darwin-arm64",
  ));
  assert.throws(
    () => validateProductionRuntimeStageManifest(
      { ...manifest, protocolSchemaDigest: "f".repeat(64) },
      runtime,
      skills,
      "darwin-arm64",
    ),
    /does not match/u,
  );
});
