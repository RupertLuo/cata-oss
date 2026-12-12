import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CHROMIUM_PROFILE_ENTRIES,
  inspectLegacyRoot,
  isRegenerableRootEntry,
  migrationInventory,
  NEW_FORMAT_ENTRIES,
  RETIRED_IB_TOOLS_ENTRIES,
} from "./detect.mjs";

test("separates live legacy import from next-start Chromium inventory", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-mode-inventory-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, "Local Storage"), { recursive: true });
  await mkdir(path.join(root, "Partitions"), { recursive: true });
  await mkdir(path.join(root, "transfer-station-v1"), { recursive: true });

  assert.ok(migrationInventory("relocation").includes("Local Storage"));
  assert.equal(migrationInventory("legacy-import").includes("Local Storage"), false);
  assert.ok(CHROMIUM_PROFILE_ENTRIES.includes("Partitions"));
  assert.deepEqual(inspectLegacyRoot(root, { mode: "legacy-import" }).newFormatPresent, [
    "transfer-station-v1",
  ]);
  assert.deepEqual(inspectLegacyRoot(root, { mode: "legacy-import" }).preservedNewFormatPresent, [
    "Local Storage",
    "Partitions",
  ]);
  assert.equal(inspectLegacyRoot(root, { mode: "legacy-import" }).hasNewFormat, true);
  assert.deepEqual(inspectLegacyRoot(root, { mode: "relocation" }).preservedNewFormatPresent, []);
});

test("recognizes PPT Pro and transfer station data as current-format user data", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-ppt-pro-migration-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, "ppt-pro-v1"), { recursive: true });
  await mkdir(path.join(root, "transfer-station-v1"), { recursive: true });

  assert.ok(NEW_FORMAT_ENTRIES.includes("ppt-pro-v1"));
  assert.ok(NEW_FORMAT_ENTRIES.includes("transfer-station-v1"));
  assert.deepEqual(inspectLegacyRoot(root).newFormatPresent, [
    "ppt-pro-v1",
    "transfer-station-v1",
  ]);
  assert.equal(inspectLegacyRoot(root).hasNewFormat, true);
});

test("recognizes Product Account authority generations and owner registry sidecars", () => {
  for (const relative of [
    "product-account-authority-v1.json",
    "product-account-authority-v1.json.previous",
    "account-owner-registry-v1.sqlite3",
    "account-owner-registry-v1.sqlite3-wal",
    "account-owner-registry-v1.sqlite3-shm",
  ]) {
    assert.ok(NEW_FORMAT_ENTRIES.includes(relative), `${relative} must be relocatable inventory`);
  }
});

test("relocates update preferences and ignores only their abandoned staging files", () => {
  assert.ok(NEW_FORMAT_ENTRIES.includes("update-preferences-v1.json"));
  assert.equal(
    isRegenerableRootEntry(".catalyst-update-preferences-123-11111111-1111-4111-8111-111111111111.tmp"),
    true,
  );
  assert.equal(isRegenerableRootEntry("update-preferences-v1.json"), false);
  assert.equal(isRegenerableRootEntry(".catalyst-update-preferences-customer.json"), false);
});

test("treats active and terminal relocation control records as internal inventory", () => {
  const transactionId = "11111111-1111-4111-8111-111111111111";
  assert.equal(isRegenerableRootEntry(".catalyst-data-root-relocation-v1.json"), true);
  assert.equal(isRegenerableRootEntry(
    `.catalyst-data-root-relocation-v1.json.${transactionId}.failed.json`,
  ), true);
  assert.equal(isRegenerableRootEntry(
    `.catalyst-data-root-relocation-v1.json.${transactionId}.succeeded.json`,
  ), true);
  assert.equal(isRegenerableRootEntry(
    `.catalyst-data-root-relocation-v1.json.${transactionId}.pending.json`,
  ), false);
});

test("classifies retired IB-Tools paths outside the N-1 migration boundary", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalyst-retired-ib-tools-"));
  context.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, "runtime", "evidencefs"), { recursive: true });
  await mkdir(path.join(root, "runtime", "feeds"), { recursive: true });
  await mkdir(path.join(root, "runtime", "catalyst-uploads"), { recursive: true });
  await mkdir(path.join(root, "runtime", "catalyst-workspaces"), { recursive: true });
  await mkdir(path.join(root, "runtime", "agent-workspace"), { recursive: true });
  await writeFile(path.join(root, "runtime", "curated_feeds.db"), "retired\n");
  await writeFile(path.join(root, "runtime", "market-data.sqlite"), "retired\n");
  await writeFile(path.join(root, "settings.json"), "{}\n");
  await writeFile(path.join(root, "runtime", "catalyst-state.json"), "{}\n");

  const report = inspectLegacyRoot(root);

  assert.equal(report.hasOldFormat, false);
  assert.equal(report.hasNewFormat, false);
  assert.deepEqual(RETIRED_IB_TOOLS_ENTRIES.filter((entry) => (
    !entry.endsWith("-wal") && !entry.endsWith("-shm") && !entry.endsWith("-journal")
  )), [
    "runtime/catalyst-uploads",
    "runtime/catalyst-workspaces",
    "runtime/agent-workspace",
    "runtime/evidencefs",
    "runtime/feeds",
    "runtime/curated_feeds.db",
    "runtime/market-data.sqlite",
    "settings.json",
    "runtime/catalyst-state.json",
  ]);
});
