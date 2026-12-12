import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CATA_OFFICE_EDITOR_MANIFEST,
  refreshCataOfficeSidecarManifest,
  resolveCataOfficeSidecarArtifact,
  stageCataOfficeEditors,
} from "../../../../scripts/build-cata-office-editors.mjs";
import { resolveCataOfficeEditorLayout } from "./editor-layout.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const fakeEditorEntries = [
  "editors/main/doc.mjs",
  "editors/main/sheet.mjs",
  "editors/main/slide.mjs",
  "editors/main/harfbuzz.wasm",
  "editors/preload/doc.cjs",
  "editors/preload/sheet.cjs",
  "editors/preload/slide.cjs",
  "editors/renderer/doc/index.html",
  "editors/renderer/sheet/index.html",
  "editors/renderer/slide/index.html",
  "native/xlsx-sidecar.exe",
].map((entry) => ({ path: entry, bytes: Buffer.from(`asset:${entry}\n`) }));
const fakeDarwinEditorEntries = fakeEditorEntries.map((entry) =>
  entry.path === "native/xlsx-sidecar.exe"
    ? { path: "native/xlsx-sidecar", bytes: Buffer.from("asset:native/xlsx-sidecar\n") }
    : entry,
);

async function fixture(t, editorEntries = fakeEditorEntries, platform = "windows-x64") {
  const desktopRoot = path.join(tmpdir(), `cata-office-editors-${randomUUID()}`);
  await mkdir(desktopRoot, { recursive: true });
  t.after(() => rm(desktopRoot, { recursive: true, force: true }));
  await stageCataOfficeEditors({
    workbenchRoot: repositoryRoot,
    outputDirectory: path.join(desktopRoot, "build", "cata-office"),
    platform,
    editorEntries,
  });
  return desktopRoot;
}

test("resolves the XLSX sidecar from the configured Cargo target", () => {
  const workbenchRoot = path.join(tmpdir(), "workbench");
  const cargoTargetDirectory = path.join(tmpdir(), "shared-cargo-target");

  assert.equal(
    resolveCataOfficeSidecarArtifact({
      workbenchRoot,
      cargoTargetDirectory,
      platform: "darwin-arm64",
    }),
    path.join(cargoTargetDirectory, "release", "xlsx-sidecar"),
  );
  assert.equal(
    resolveCataOfficeSidecarArtifact({
      workbenchRoot,
      cargoTargetDirectory,
      platform: "windows-x64",
    }),
    path.join(cargoTargetDirectory, "release", "xlsx-sidecar.exe"),
  );
});

test("stages the macOS XLSX sidecar as an executable", {
  skip: process.platform === "win32",
}, async (t) => {
  const desktopRoot = await fixture(t, fakeDarwinEditorEntries, "darwin-arm64");
  const sidecar = path.join(desktopRoot, "build", "cata-office", "native", "xlsx-sidecar");
  assert.equal((await stat(sidecar)).mode & 0o111, 0o111);
});

test("rejects a non-executable macOS XLSX sidecar", {
  skip: process.platform === "win32",
}, async (t) => {
  const desktopRoot = await fixture(t, fakeDarwinEditorEntries, "darwin-arm64");
  await chmod(path.join(desktopRoot, "build", "cata-office", "native", "xlsx-sidecar"), 0o644);
  await assert.rejects(
    resolveCataOfficeEditorLayout({ desktopRoot, platform: "darwin", arch: "arm64" }),
    /executable/iu,
  );
});

test("resolves a verified editor-only staged layout", async (t) => {
  const desktopRoot = await fixture(t);
  const layout = await resolveCataOfficeEditorLayout({
    desktopRoot,
    platform: "win32",
    arch: "x64",
  });
  assert.match(layout.editors.document.main, /editors[\\/]main[\\/]doc\.mjs$/u);
  assert.match(layout.editors.spreadsheet.sidecar, /native[\\/]xlsx-sidecar\.exe$/u);
  assert.match(layout.editors.presentation.renderer, /renderer[\\/]slide[\\/]index\.html$/u);
  assert.match(layout.manifestDigest, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(layout.fileTools, null);

  const manifest = JSON.parse(
    await readFile(path.join(desktopRoot, "build", "cata-office", CATA_OFFICE_EDITOR_MANIFEST), "utf8"),
  );
  const paths = manifest.files.map((entry) => entry.path);
  assert.equal(paths.some((entry) => /gateway|kernel-host|plugin|schema|template/u.test(entry)), false);
});

test("discovers file tools only from verified packaged entries", async (t) => {
  const desktopRoot = await fixture(t, [...fakeEditorEntries, { path: "tools/xlsx-runner.cjs", bytes: Buffer.from("file runner") }]);
  const layout = await resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" });
  assert.equal(layout.fileTools.xlsxRunner, path.join(layout.root, "tools", "xlsx-runner.cjs"));
  assert.equal(layout.fileTools.xlsxSidecar, layout.editors.spreadsheet.sidecar);
  await appendFile(layout.fileTools.xlsxRunner, "tampered");
  await assert.rejects(resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" }), /invalid|digest/u);
});

test("refreshes the XLSX sidecar manifest entry after release signing", async (t) => {
  const desktopRoot = await fixture(t);
  const editorRoot = path.join(desktopRoot, "build", "cata-office");
  await appendFile(path.join(editorRoot, "native", "xlsx-sidecar.exe"), "signed\n");

  await assert.rejects(
    resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" }),
    /digest|invalid/iu,
  );
  await refreshCataOfficeSidecarManifest({ editorRoot, platform: "windows-x64" });
  await resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" });
});

test("fails closed when an editor asset is modified", async (t) => {
  const desktopRoot = await fixture(t);
  await writeFile(
    path.join(desktopRoot, "build", "cata-office", "editors", "main", "doc.mjs"),
    "tampered\n",
  );
  await assert.rejects(
    resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" }),
    /digest|invalid/iu,
  );
});

test("rejects a manifest built for another platform", async (t) => {
  const desktopRoot = await fixture(t);
  const manifestPath = path.join(desktopRoot, "build", "cata-office", CATA_OFFICE_EDITOR_MANIFEST);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.platform = "darwin-arm64";
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);
  await assert.rejects(
    resolveCataOfficeEditorLayout({ desktopRoot, platform: "win32", arch: "x64" }),
    /identity/iu,
  );
});

test("rejects a retired gateway payload before it can be staged", async (t) => {
  await assert.rejects(
    fixture(t, [
      ...fakeEditorEntries,
      { path: "gateway/server.mjs", bytes: Buffer.from("retired\n") },
    ]),
    /retired Cata Office payload path/iu,
  );
});

test("rejects a standalone updater marker before it can be staged", async (t) => {
  await assert.rejects(
    fixture(t, fakeEditorEntries.map((entry) =>
      entry.path === "editors/main/doc.mjs"
        ? { ...entry, bytes: Buffer.from("import 'electron-updater'\n") }
        : entry,
    )),
    /retired standalone payload marker: electron-updater/iu,
  );
});
