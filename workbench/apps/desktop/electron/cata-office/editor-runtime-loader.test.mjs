import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { loadCataOfficeEditors } from "./editor-runtime-loader.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");

function embeddedModule(kind, closeExport, { includeCloseGuard = true } = {}) {
  const configuration = `configure${kind}Runtime`;
  const factory = `create${kind}View`;
  const extraExports =
    kind === "Docs"
      ? "export function registerProjectIpc() {}\nexport function registerDocsIpc() {}\n"
      : "";
  const closeGuard = includeCloseGuard
    ? `export async function ${closeExport}() { return true; }\n`
    : "";
  return `
export function ${configuration}() {}
export function ${factory}(...args) { return { kind: ${JSON.stringify(kind)}, args }; }
${extraExports}${closeGuard}`;
}

async function runtimeFixture(t, { includeSheetsCloseGuard = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "cata-office-editor-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const documentMain = path.join(root, "doc.mjs");
  const spreadsheetMain = path.join(root, "sheet.mjs");
  const presentationMain = path.join(root, "slide.mjs");
  await Promise.all([
    writeFile(documentMain, embeddedModule("Docs", "requestDocsClose")),
    writeFile(
      spreadsheetMain,
      embeddedModule("Sheets", "requestSheetsClose", {
        includeCloseGuard: includeSheetsCloseGuard,
      }),
    ),
    writeFile(presentationMain, embeddedModule("Slides", "requestSlidesClose")),
  ]);
  return {
    document: { main: documentMain, preload: "doc-preload.cjs", renderer: "doc.html" },
    spreadsheet: {
      main: spreadsheetMain,
      preload: "sheet-preload.cjs",
      renderer: "sheet.html",
      sidecar: "sheet-sidecar.exe",
    },
    presentation: { main: presentationMain, preload: "slide-preload.cjs", renderer: "slide.html" },
  };
}

test("embedded entry points export the three editor close guards", async () => {
  const exports = [
    ["office/engine/apps/docs/src/main/embedded.ts", "requestDocsClose"],
    ["office/engine/apps/sheets/src/main/embedded.ts", "requestSheetsClose"],
    ["office/engine/apps/slides/src/main/embedded.ts", "requestSlidesClose"],
  ];
  for (const [relativePath, closeGuard] of exports) {
    const source = await readFile(path.join(repositoryRoot, relativePath), "utf8");
    assert.match(source, new RegExp(`\\b${closeGuard}\\b`, "u"), relativePath);
  }
});

test("loads all editor factories and invokes their close guards", async (t) => {
  const layout = await runtimeFixture(t);
  const editors = await loadCataOfficeEditors(layout);

  assert.equal((await editors.requestClose("document", {}, {})), true);
  assert.equal((await editors.requestClose("spreadsheet", {}, {})), true);
  assert.equal((await editors.requestClose("presentation", {}, {})), true);
  assert.equal(editors.factories.document({}).kind, "Docs");
  assert.equal(editors.factories.spreadsheet({}).kind, "Sheets");
  assert.equal(editors.factories.presentation({}).kind, "Slides");
});

test("fails startup when an embedded editor does not expose its close guard", async (t) => {
  const layout = await runtimeFixture(t, { includeSheetsCloseGuard: false });
  await assert.rejects(
    loadCataOfficeEditors(layout),
    /Cata Office close guard is unavailable for spreadsheet/u,
  );
});
