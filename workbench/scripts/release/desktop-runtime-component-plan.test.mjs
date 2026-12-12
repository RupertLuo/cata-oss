import assert from "node:assert/strict";
import test from "node:test";

import { planDesktopRuntimeComponents } from "./desktop-runtime-component-plan.mjs";

const HASHES = "123456789abcdef";

function names(platform) {
  assert.ok(["windows-x64", "darwin-arm64"].includes(platform));
  return ["funasr"];
}

function desired(platform) {
  return {
    schemaVersion: 2,
    platform,
    components: names(platform).map((name, index) => ({
      name,
      fingerprint: HASHES[index].repeat(64),
      sourceIdentity: HASHES[index + 1].repeat(64),
    })).reverse(),
  };
}

function activeLock(platform, wanted = desired(platform)) {
  return {
    schemaVersion: 2,
    platform,
    components: wanted.components.map((component, index) => ({
      name: component.name,
      contentId: HASHES[index + 8].repeat(64),
      inputFingerprint: component.fingerprint,
      sourceIdentity: component.sourceIdentity,
    })),
  };
}

for (const platform of ["darwin-arm64", "windows-x64"]) {
  test(`plans stable complete ${platform} reuse before materialization`, () => {
    const input = desired(platform);
    const result = planDesktopRuntimeComponents({
      platform,
      desired: input,
      activeLock: activeLock(platform, input),
    });
    assert.equal(result.schemaVersion, 2);
    assert.deepEqual(result.components.map(({ name }) => name), [...names(platform)].sort());
    assert.ok(result.components.every(({ decision }) => decision === "reuse"));
    assert.ok(result.components.every(({ activeContentId }) => /^[0-9a-f]{64}$/u.test(activeContentId)));
  });
}

test("builds only absent or fingerprint-mismatched components", () => {
  const platform = "darwin-arm64";
  const input = desired(platform);
  const active = activeLock(platform, input);
  active.components.find(({ name }) => name === "funasr").inputFingerprint = "f".repeat(64);
  const result = planDesktopRuntimeComponents({ platform, desired: input, activeLock: active });
  assert.equal(result.components.find(({ name }) => name === "funasr").decision, "build");
  assert.equal(result.components.find(({ name }) => name === "funasr").activeContentId, null);
});

test("schema v1 active provenance is an intentional one-time v2 rebuild", () => {
  const platform = "darwin-arm64";
  const input = desired(platform);
  const active = activeLock(platform, input);
  active.schemaVersion = 1;
  const result = planDesktopRuntimeComponents({ platform, desired: input, activeLock: active });
  assert.deepEqual(result.components.map(({ decision }) => decision), ["build"]);
});

test("malformed provenance is a cache miss and never a reuse decision", () => {
  const platform = "darwin-arm64";
  const input = desired(platform);
  for (const mutate of [
    (active) => { active.schemaVersion = 0; },
    (active) => { active.components[0].contentId = "bad"; },
    (active) => { active.components[0].inputFingerprint = "bad"; },
    (active) => { active.components.push(structuredClone(active.components[0])); },
  ]) {
    const active = activeLock(platform, input);
    mutate(active);
    const result = planDesktopRuntimeComponents({ platform, desired: input, activeLock: active });
    assert.ok(result.components.some(({ decision }) => decision === "build"));
  }
});

test("rejects incomplete or unexpected desired component sets", () => {
  const platform = "windows-x64";
  const input = desired(platform);
  assert.throws(() => planDesktopRuntimeComponents({
    platform,
    desired: { ...input, components: input.components.slice(1) },
    activeLock: null,
  }), /desired component set/u);
  assert.throws(() => planDesktopRuntimeComponents({
    platform,
    desired: {
      ...input,
      components: [...input.components, {
        name: "surprise", fingerprint: "a".repeat(64), sourceIdentity: "b".repeat(64),
      }],
    },
    activeLock: null,
  }), /desired component set/u);
});
