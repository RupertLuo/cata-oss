import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import * as windowOptions from "./window-options.mjs";

const { titleBarOptions, titleBarOverlayForTheme } = windowOptions;

test("uses inset native traffic lights on macOS", () => {
  assert.deepEqual(titleBarOptions("darwin"), {
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 18 },
  });
});

test("uses a transparent Windows overlay without a second menu row", () => {
  assert.deepEqual(titleBarOptions("win32"), {
    autoHideMenuBar: true,
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: "#00000000",
      symbolColor: "#101923",
      height: 52,
    },
  });
});

test("keeps Windows caption controls visible in both color schemes", () => {
  assert.deepEqual(titleBarOverlayForTheme("light"), {
    color: "#00000000",
    symbolColor: "#101923",
    height: 52,
  });
  assert.deepEqual(titleBarOverlayForTheme("dark"), {
    color: "#00000000",
    symbolColor: "#e6e5e3",
    height: 52,
  });
});

test("reserves the native Windows caption-button width beside app tools", async () => {
  const css = await readFile(
    new URL("../src/features/shell/WorkbenchShell.css", import.meta.url),
    "utf8",
  );
  assert.match(
    css,
    /:root\[data-desktop-platform="win32"\] \.window-titlebar-drag-region\s*\{[^}]*margin-right:\s*max\(138px,\s*calc\(100vw - env\(titlebar-area-x, 0px\) - env\(titlebar-area-width, 100vw\)\)\)[^}]*width:\s*auto/su,
  );
});

test("keeps the default Linux title bar", () => {
  assert.deepEqual(titleBarOptions("linux"), {});
});

test("projects the workbench scheme into Chromium on every platform", () => {
  const applyTheme = windowOptions.applyWorkbenchNativeTheme;
  assert.equal(typeof applyTheme, "function");
  const nativeTheme = { themeSource: "system" };
  const window = { setTitleBarOverlay() { throw new Error("unexpected"); } };

  applyTheme({ nativeTheme, platform: "darwin", window }, "light");

  assert.equal(nativeTheme.themeSource, "light");
});

test("updates the native Windows title bar and Chromium theme together", () => {
  const applyTheme = windowOptions.applyWorkbenchNativeTheme;
  assert.equal(typeof applyTheme, "function");
  const overlays = [];
  const nativeTheme = { themeSource: "system" };
  const window = { setTitleBarOverlay: (overlay) => overlays.push(overlay) };

  applyTheme({ nativeTheme, platform: "win32", window }, "dark");

  assert.equal(nativeTheme.themeSource, "dark");
  assert.deepEqual(overlays, [titleBarOverlayForTheme("dark")]);
});

test("rejects an invalid native scheme before mutation", () => {
  const applyTheme = windowOptions.applyWorkbenchNativeTheme;
  assert.equal(typeof applyTheme, "function");
  const nativeTheme = { themeSource: "system" };

  assert.throws(
    () => applyTheme({ nativeTheme, platform: "darwin", window: {} }, "system"),
    /invalid/i,
  );
  assert.equal(nativeTheme.themeSource, "system");
});
