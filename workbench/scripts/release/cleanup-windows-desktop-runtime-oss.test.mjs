import assert from "node:assert/strict";
import test from "node:test";

import {
  applyWindowsDesktopRuntimeCleanup,
  createWindowsDesktopRuntimeCleanupAudit,
  windowsDesktopRuntimeCleanupDigest,
} from "./cleanup-windows-desktop-runtime-oss.mjs";

const contentId = (character) => character.repeat(64);
const key = (component, character) => (
  `desktop-runtime/v1/windows-x64/${component}/${contentId(character)}/${contentId(character)}.zip`
);
const object = (name, index) => ({
  name,
  size: 100 + index,
  etag: `etag-${index}`,
  lastModified: `2026-08-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
});

test("audit selects only unreachable legacy Windows component archives", () => {
  const referenced = key("python", "1");
  const orphan = key("node", "2");
  const model = key("funasr", "3");
  const coordination = "desktop-runtime/v1/.coordination/" + "a".repeat(40)
    + "/windows-x64/funasr.json";
  const report = createWindowsDesktopRuntimeCleanupAudit({
    objects: [object(orphan, 2), object(model, 3), object(referenced, 1), object(coordination, 4)],
    referencedKeys: new Set([referenced]),
    generatedAt: "2026-08-15T00:00:00.000Z",
  });

  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(report.candidates.map(({ name }) => name), [orphan]);
  assert.equal(report.preserved.find(({ name }) => name === referenced).reason, "referenced-by-repository-history");
  assert.equal(report.preserved.find(({ name }) => name === model).reason, "active-model-component");
  assert.equal(report.preserved.find(({ name }) => name === coordination).reason, "outside-legacy-windows-archive-contract");
  assert.equal(report.reportDigest, windowsDesktopRuntimeCleanupDigest(report));
});

test("apply requires the reviewed digest and exact candidate keys", async () => {
  const orphan = key("powershell", "4");
  const report = createWindowsDesktopRuntimeCleanupAudit({
    objects: [object(orphan, 1)],
    referencedKeys: new Set(),
    generatedAt: "2026-08-15T00:00:00.000Z",
  });
  const deleted = [];
  const client = { delete: async (name) => deleted.push(name) };

  await assert.rejects(() => applyWindowsDesktopRuntimeCleanup({
    client,
    report,
    confirmDigest: "0".repeat(64),
    expectedKeys: [orphan],
    currentObjects: [object(orphan, 1)],
    referencedKeys: new Set(),
  }), /digest/u);
  await assert.rejects(() => applyWindowsDesktopRuntimeCleanup({
    client,
    report,
    confirmDigest: report.reportDigest,
    expectedKeys: [],
    currentObjects: [object(orphan, 1)],
    referencedKeys: new Set(),
  }), /exact candidate/u);
  assert.deepEqual(deleted, []);
});

test("apply fails closed on new references or changed remote identity", async () => {
  const orphan = key("officecli", "5");
  const original = object(orphan, 1);
  const report = createWindowsDesktopRuntimeCleanupAudit({
    objects: [original], referencedKeys: new Set(), generatedAt: "2026-08-15T00:00:00.000Z",
  });
  const client = { delete: async () => { throw new Error("must not delete"); } };
  const common = {
    client, report, confirmDigest: report.reportDigest, expectedKeys: [orphan],
  };
  await assert.rejects(() => applyWindowsDesktopRuntimeCleanup({
    ...common, currentObjects: [original], referencedKeys: new Set([orphan]),
  }), /newly referenced/u);
  await assert.rejects(() => applyWindowsDesktopRuntimeCleanup({
    ...common, currentObjects: [{ ...original, etag: "changed" }], referencedKeys: new Set(),
  }), /remote identity changed/u);
});

test("apply deletes candidates one-by-one only after every precondition passes", async () => {
  const candidates = [key("pandoc", "6"), key("node", "7")];
  const objects = candidates.map(object);
  const report = createWindowsDesktopRuntimeCleanupAudit({
    objects, referencedKeys: new Set(), generatedAt: "2026-08-15T00:00:00.000Z",
  });
  const deleted = [];
  const result = await applyWindowsDesktopRuntimeCleanup({
    client: { delete: async (name) => deleted.push(name) },
    report,
    confirmDigest: report.reportDigest,
    expectedKeys: candidates,
    currentObjects: objects,
    referencedKeys: new Set(),
  });
  assert.deepEqual(deleted, [...candidates].sort());
  assert.deepEqual(result.deleted, [...candidates].sort());
});
