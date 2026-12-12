import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  CHROMIUM_PARTITIONS_DIRECTORY,
  SEALED_LEGACY_BROWSER_PARTITION,
} from "./legacy-browser-partition-policy.mjs";

test("classifies the mixed legacy browser partition as preserve-only sealed data", () => {
  assert.deepEqual(SEALED_LEGACY_BROWSER_PARTITION, {
    activeMountAllowed: false,
    automaticMigrationAllowed: false,
    deletionAllowed: false,
    directory: "Partitions/opencli-default",
    partition: "persist:opencli-default",
    recovery: "explicit-receipt-bound-atomic-migration-only",
    state: "sealed-legacy-mixed-browser-state",
  });
  assert.equal(CHROMIUM_PARTITIONS_DIRECTORY, "Partitions");
});

test("keeps the sealed partition name out of active browser runtime modules", async () => {
  const sources = await Promise.all([
    "../main.mjs",
    "../qcc-browser-partitions.mjs",
    "../qcc-browser-surface.mjs",
    "../browser/browser-host.mjs",
    "../browser-host-ipc.mjs",
    "../browser-surface-ipc.mjs",
  ].map(async (relativePath) => [
    relativePath,
    await readFile(new URL(relativePath, import.meta.url), "utf8"),
  ]));

  for (const [relativePath, source] of sources) {
    assert.doesNotMatch(source, /persist:opencli-default|Partitions\/opencli-default/u, relativePath);
  }
  assert.match(
    sources.find(([relativePath]) => relativePath === "../main.mjs")[1],
    /session\.fromPartition\(BROWSER_MACHINE_PARTITION\)/u,
  );
});
