import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import builderConfig from "../electron-builder.config.mjs";

const appIconModule = await import("./app-icon.mjs").catch(() => null);

test("uses the Cata logo for runtime window and macOS Dock icons", () => {
  assert.ok(appIconModule, "expected a runtime app icon module");

  const dockCalls = [];
  const iconPath = appIconModule.configureRuntimeAppIcon({
    app: { dock: { setIcon: (value) => dockCalls.push(value) } },
    desktopRoot: "/workspace/apps/desktop",
    platform: "darwin",
  });

  assert.equal(iconPath, path.join("/workspace/apps/desktop", "build", "icon.png"));
  assert.deepEqual(dockCalls, [iconPath]);
});

test("returns the Cata logo without using Dock APIs on Windows", () => {
  assert.ok(appIconModule, "expected a runtime app icon module");

  const iconPath = appIconModule.configureRuntimeAppIcon({
    app: {},
    desktopRoot: "C:\\workspace\\apps\\desktop",
    platform: "win32",
  });

  assert.equal(iconPath, path.join("C:\\workspace\\apps\\desktop", "build", "icon.png"));
});

test("selects the contrasting graphite-on-silver logo for the native dark appearance", () => {
  const dockCalls = [];
  const app = { dock: { setIcon: (value) => dockCalls.push(value) } };
  const nativeTheme = { shouldUseDarkColors: true };
  const options = { app, desktopRoot: "/workspace/apps/desktop", nativeTheme, platform: "darwin" };
  appIconModule.configureRuntimeAppIcon(options);
  nativeTheme.shouldUseDarkColors = false;
  appIconModule.configureRuntimeAppIcon(options);
  assert.deepEqual(dockCalls, [
    "/workspace/apps/desktop/build/icon-dark.png",
    "/workspace/apps/desktop/build/icon.png",
  ]);
});

test("packages and wires the runtime Cata logo", async () => {
  assert.ok(builderConfig.files.includes("build/icon.png"));
  assert.ok(builderConfig.files.includes("build/icon-dark.png"));

  const mainSource = await readFile(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(mainSource, /configureRuntimeAppIcon/);
  assert.match(mainSource, /app\.on\("will-finish-launching"/);
  assert.match(mainSource, /iconPath:\s*appIconPath/);
  const shellSource = await readFile(new URL("./startup-shell-window.mjs", import.meta.url), "utf8");
  assert.match(shellSource, /icon:\s*iconPath/);
});
