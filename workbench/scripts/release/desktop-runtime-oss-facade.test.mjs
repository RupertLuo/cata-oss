import assert from "node:assert/strict";
import test from "node:test";

import * as facade from "./desktop-runtime-oss.mjs";
import * as implementation from "./desktop-runtime-oss-implementation.mjs";

const EXPORTS = [
  "DESKTOP_RUNTIME_CACHE_CONTROL",
  "DESKTOP_RUNTIME_ARCHIVE_MAX_BYTES",
  "DESKTOP_RUNTIME_FILE_COUNT_MAX",
  "DESKTOP_RUNTIME_UNPACKED_MAX_BYTES",
  "DESKTOP_RUNTIME_OSS_BUCKET",
  "DESKTOP_RUNTIME_OSS_ENDPOINT",
  "DESKTOP_RUNTIME_LEGACY_OSS_PREFIX",
  "DESKTOP_RUNTIME_OSS_PREFIX",
  "DESKTOP_RUNTIME_OSS_REGION",
  "DESKTOP_RUNTIME_PREFLIGHT_CANARY_BODY",
  "DESKTOP_RUNTIME_PREFLIGHT_CANARY_KEY",
  "DESKTOP_RUNTIME_PUBLIC_BASE_URL",
  "DESKTOP_RUNTIME_WORM_MINIMUM_DAYS",
  "assertDesktopRuntimeBucketSupportsImmutableWrites",
  "bootstrapDesktopRuntimePreflightCanary",
  "buildDesktopRuntimePublicationAudit",
  "buildPublishedDesktopRuntimePlatform",
  "desktopRuntimeComponentSetId",
  "desktopRuntimeCoordinationFragmentKey",
  "desktopRuntimeObjectKey",
  "fetchDesktopRuntimeCoordinationFragments",
  "planDesktopRuntimeObjects",
  "publishDesktopRuntimeCoordinationFragment",
  "publishDesktopRuntimeObject",
  "redactDesktopRuntimeSecrets",
  "validateDesktopRuntimeOssEnvironment",
  "validatePublishedDesktopRuntimeLock",
  "verifyDesktopRuntimePublisherEnvironment",
  "verifyPackagedDesktopRuntimeLock",
  "verifyPublicDesktopRuntimeObject",
  "verifyPublishedDesktopRuntimeLock",
].sort();

test("desktop Runtime OSS facade preserves the exact compatibility surface", () => {
  assert.deepEqual(Object.keys(facade).sort(), EXPORTS);
  assert.deepEqual(Object.keys(implementation).sort(), EXPORTS);
  for (const name of EXPORTS) assert.equal(facade[name], implementation[name], name);
});
