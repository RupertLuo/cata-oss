import { bundleCataOfficeEditor } from "../build-cata-office-editors.mjs";
import { mkdir, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
const root = path.resolve(".");
const output = path.resolve(process.argv[2] || "target/finance-office-gui");
await mkdir(output, { recursive: true });
const layout = {};
for (const [app, kind] of [
  ["docs", "document"],
  ["sheets", "spreadsheet"],
  ["slides", "presentation"],
]) {
  const base = path.join(root, "office/engine/apps", app);
  const main = path.join(output, app + ".mjs");
  await writeFile(
    main,
    await bundleCataOfficeEditor(path.join(base, "src/main/embedded.ts"), {
      external: ["electron"],
    }),
  );
  layout[kind] = {
    main,
    preload: path.join(base, "out/preload/index.js"),
    renderer: path.join(base, "out/renderer/index.html"),
    ...(app === "sheets"
      ? { sidecar: path.join(root, "target/debug/xlsx-sidecar") }
      : {}),
  };
}
await copyFile(
  path.join(
    root,
    "office/engine/apps/slides/node_modules/harfbuzzjs/dist/harfbuzz.wasm",
  ),
  path.join(output, "harfbuzz.wasm"),
);
await writeFile(
  path.join(output, "layout.json"),
  JSON.stringify(layout, null, 2),
);
