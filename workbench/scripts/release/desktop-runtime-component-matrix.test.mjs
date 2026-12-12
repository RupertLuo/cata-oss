import assert from "node:assert/strict";
import test from "node:test";

import { createDesktopRuntimeComponentMatrix } from "./create-desktop-runtime-component-matrix.mjs";

test("joins deterministic plans to the exact desired source identities", () => {
  const matrix = createDesktopRuntimeComponentMatrix({
    plan: {
      schemaVersion: 2,
      platform: "windows-x64",
      components: [
        { name: "funasr", decision: "build", fingerprint: "2".repeat(64) },
      ],
    },
    desired: {
      schemaVersion: 2,
      platform: "windows-x64",
      components: [
        { name: "funasr", fingerprint: "2".repeat(64), sourceIdentity: "4".repeat(64) },
      ],
    },
  });
  assert.deepEqual(matrix, { include: [
    {
      component: "funasr", decision: "build", fingerprint: "2".repeat(64),
      sourceIdentity: "4".repeat(64),
      runner: ["self-hosted", "Windows", "X64", "catalyst-signing"],
    },
  ] });
});

test("rejects a missing or mismatched desired component", () => {
  assert.throws(() => createDesktopRuntimeComponentMatrix({
    plan: {
      schemaVersion: 2,
      platform: "darwin-arm64",
      components: [{ name: "python", decision: "build", fingerprint: "1".repeat(64) }],
    },
    desired: { schemaVersion: 2, platform: "darwin-arm64", components: [] },
  }), /identity differs/u);
});
