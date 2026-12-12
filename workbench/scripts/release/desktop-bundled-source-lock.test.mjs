import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  assertCoreBinaryProtocolIdentity,
  createDesktopBundledSourceLock,
  createProtocolBuildIdentity,
  validateDesktopBundledSourceLock,
} from "./desktop-bundled-source-lock.mjs";
import { desktopRuntimeComponentSetId } from "./desktop-runtime-oss.mjs";

const SHA = {
  source: "1fa8183f1742c4dd8be3a907d30527909aabfcb7",
  codex: "e30f508d8b353ab5a5760e47ad42570597ce2507",
  schema: "eba405fa5cdb69e254f09187d33275f57670bc69b10ff6d3b9b92cd1e3608a7a",
};

function fixture(overrides = {}) {
  return {
    schemaVersion: 1,
    repository: "RupertLuo/catalyst-codex-private",
    sourceCommit: SHA.source,
    codexRepository: "RupertLuo/codex",
    codexRevision: SHA.codex,
    catalystPackageVersion: "0.1.0",
    privateSkillBundleFormat: 5,
    privateProtocolVersion: 41,
    protocolSchemaDigest: SHA.schema,
    ...overrides,
  };
}

test("bundled source lock has one strict deterministic identity", () => {
  const created = createDesktopBundledSourceLock({
    sourceCommit: SHA.source,
    codexRevision: SHA.codex,
    packageVersion: "0.1.0",
    compatibility: {
      privateSkillBundleFormat: 5,
      privateProtocolVersion: 41,
      protocolSchemaDigest: SHA.schema,
    },
  });
  assert.deepEqual(created, fixture());
  assert.deepEqual(validateDesktopBundledSourceLock(created), created);
  assert.equal(Object.hasOwn(created, "createdAt"), false);
});

test("derives the exact Rust protocol build identity from the bundled source lock", () => {
  assert.deepEqual(createProtocolBuildIdentity(fixture()), {
    catalystPackageVersion: "0.1.0",
    codexRevision: SHA.codex,
    privateProtocolVersion: 41,
    protocolSchemaDigest: SHA.schema,
  });
});

test("rejects a Core binary that does not embed the bundled protocol identity", () => {
  const lock = fixture();
  assert.doesNotThrow(() => assertCoreBinaryProtocolIdentity(
    Buffer.from(`binary:${lock.codexRevision}:${lock.protocolSchemaDigest}`),
    lock,
  ));
  assert.throws(
    () => assertCoreBinaryProtocolIdentity(Buffer.from(`binary:${lock.protocolSchemaDigest}`), lock),
    /codex revision/i,
  );
  assert.throws(
    () => assertCoreBinaryProtocolIdentity(Buffer.from(`binary:${lock.codexRevision}`), lock),
    /schema digest/i,
  );
});

test("bundled source lock rejects missing, extra, and malformed identity", () => {
  const missing = fixture();
  delete missing.sourceCommit;
  for (const invalid of [
    missing,
    fixture({ extra: true }),
    fixture({ sourceCommit: "A".repeat(40) }),
    fixture({ codexRevision: "f".repeat(39) }),
    fixture({ catalystPackageVersion: "latest" }),
    fixture({ privateSkillBundleFormat: 0 }),
    fixture({ privateProtocolVersion: 0 }),
    fixture({ protocolSchemaDigest: "0".repeat(63) }),
  ]) {
    assert.throws(() => validateDesktopBundledSourceLock(invalid), /bundled source lock/u);
  }
});

test("component-set identity is order-independent and excludes bundled identity", () => {
  const components = [{ name: "funasr", contentId: "1".repeat(64) }];
  const first = desktopRuntimeComponentSetId({ platform: "windows-x64", components });
  const reordered = desktopRuntimeComponentSetId({
    platform: "windows-x64",
    components: components.toReversed(),
  });
  assert.match(first, /^[0-9a-f]{64}$/u);
  assert.equal(reordered, first);
  assert.notEqual(
    desktopRuntimeComponentSetId({ platform: "darwin-arm64", components }),
    first,
  );
  assert.equal(
    desktopRuntimeComponentSetId({ platform: "windows-x64", components, bundled: fixture() }),
    desktopRuntimeComponentSetId({
      platform: "windows-x64",
      components,
      bundled: fixture({ sourceCommit: "9".repeat(40) }),
    }),
  );
});

test("checked-in locks separate bundled source from external component sets", async () => {
  const root = new URL("../../", import.meta.url);
  const [bundled, external] = await Promise.all([
    readFile(new URL("runtime/desktop-bundled-source.lock.json", root), "utf8").then(JSON.parse),
    readFile(new URL("runtime/desktop-runtime.lock.json", root), "utf8").then(JSON.parse),
  ]);
  validateDesktopBundledSourceLock(bundled);
  assert.equal(external.schemaVersion, 2);
  for (const [platform, selected] of Object.entries(external.platforms)) {
    assert.equal(Object.hasOwn(selected, "runtimeIdentity"), false);
    assert.equal(
      selected.componentSetId,
      desktopRuntimeComponentSetId({ platform, components: selected.components }),
    );
  }
});
