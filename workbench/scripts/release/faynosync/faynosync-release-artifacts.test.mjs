import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { windowsFaynoAssetNames } from "../github/publish-windows-release.mjs";
import {
  macosFaynoAssetNames,
  macosFirstInstallAssetName,
} from "../github/publish-macos-release.mjs";

const root = new URL("../../../", import.meta.url);
const windowsWorkflow = await readFile(
  new URL(".github/workflows/desktop-release-windows.yml", root),
  "utf8",
);
const windowsPublisher = await readFile(
  new URL("scripts/release/github/publish-windows-release.mjs", root),
  "utf8",
);
const recoveryWorkflow = await readFile(
  new URL(".github/workflows/windows-release-recovery.yml", root),
  "utf8",
);
const macosWorkflow = await readFile(
  new URL(".github/workflows/desktop-release-macos.yml", root),
  "utf8",
);
const operatorGuide = await readFile(
  new URL("docs/300-operations/350-desktop-release.md", root),
  "utf8",
);
const updateContract = await readFile(
  new URL("docs/400-contracts/470-desktop-update.md", root),
  "utf8",
);
const exampleVersion = "1.2.3";

test("FaynoSync receives only Electron Builder differential update assets", () => {
  assert.deepEqual(windowsFaynoAssetNames(exampleVersion), [
    "Cata-1.2.3-x64-setup.exe",
    "Cata-1.2.3-x64-setup.exe.blockmap",
    "latest.yml",
  ]);
  assert.deepEqual(macosFaynoAssetNames(exampleVersion, "arm64"), [
    "Cata-1.2.3-arm64.zip",
    "Cata-1.2.3-arm64.zip.blockmap",
    "latest-mac.yml",
  ]);
  assert.equal(
    macosFirstInstallAssetName(exampleVersion, "arm64"),
    "Cata-1.2.3-arm64.dmg",
  );
});

test("release workflows contain no Catalyst custom updater publication", () => {
  const sources = `${windowsWorkflow}\n${recoveryWorkflow}\n${macosWorkflow}`;
  for (const forbidden of [
    "CATALYST_DESKTOP_UPDATE_PRIVATE_KEY_BASE64",
    "build-windows-release.mjs",
    "publish-windows-update-feed.mjs",
    "desktop-release-draft.json",
    "desktop-release-windows-x64.json",
    "desktop-release-windows-x64.sig.json",
    "desktop-update-outbox.json",
  ]) assert.doesNotMatch(sources, new RegExp(forbidden.replaceAll(".", "\\."), "u"));

  assert.match(windowsWorkflow, /verify-windows-authenticode\.ps1/u);
  assert.match(windowsPublisher, /\$\{setup\}\.blockmap/u);
  assert.match(windowsPublisher, /latest\.yml/u);
  assert.match(macosWorkflow, /publish-macos-release\.mjs/u);
});

test("obsolete custom updater publishers are deleted", () => {
  assert.equal(existsSync(new URL("scripts/release/publish-windows-update-feed.mjs", root)), false);
  assert.equal(existsSync(new URL("scripts/release/test-windows-auto-update.ps1", root)), false);
});

test("operator flow keeps identical candidate bytes internal without a stable entrypoint", () => {
  assert.match(operatorGuide, /候选先留在 FaynoSync `internal`/u);
  assert.match(
    operatorGuide,
    /没有 stable 晋级或通道回退的 operator\/script\/workflow 入口/u,
  );
  assert.match(operatorGuide, /`internal` 已公开回读[\s\S]*原字节/u);
  assert.match(operatorGuide, /同 digest 的 GitHub 字节会复用/u);
  assert.match(operatorGuide, /SHA-256/u);
  assert.match(operatorGuide, /HTTP Range 支持/u);
});

test("update architecture and operator guide own the production acceptance contract", () => {
  const releaseContract = `${updateContract}\n${operatorGuide}`;
  for (const required of [
    "未登录、账号快照无效",
    "`internal`",
    "isAdminRightsRequired: true",
    "single-instance routing",
    "N-1 -> N",
  ]) {
    assert.ok(
      releaseContract.includes(required),
      `update/release authority must retain invariant: ${required}`,
    );
  }
  assert.match(
    updateContract,
    /Updater 只接受 FaynoSync 提供的 Electron Builder 更新源/u,
  );
});
