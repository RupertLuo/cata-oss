import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("sandboxed preload is self-contained and does not require local modules", async () => {
  const source = await readFile(new URL("./preload.cjs", import.meta.url), "utf8");

  assert.doesNotMatch(source, /require\(["']\.\.?\//);
  assert.match(source, /desktopUpdate:\s*createDesktopUpdatePreloadBridge\(ipcRenderer\)/);
});
