import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import builderConfig from "../../../apps/desktop/electron-builder.config.mjs";
import { verifyPackagedMcpEntrypoints } from "./verify-packaged-mcp.mjs";

const desktopRoot = fileURLToPath(new URL("../../../apps/desktop/", import.meta.url));
const desktopRequire = createRequire(path.join(desktopRoot, "package.json"));
const builderRequire = createRequire(desktopRequire.resolve("electron-builder"));
const packagerRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const asar = packagerRequire("@electron/asar");

test("packaged stdio MCP modes initialize and list tools without source-tree modules", async (t) => {
  // Outside the checkout: missing unpacked packages cannot resolve via its node_modules.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "catalyst-mcp-package-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await cp(path.join(desktopRoot, "electron"), path.join(source, "electron"), { recursive: true });
  const packages = new Set();
  async function stagePackage(name, requireFrom) {
    if (packages.has(name)) return;
    packages.add(name);
    const manifestPath = requireFrom.resolve(`${name}/package.json`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await cp(path.dirname(manifestPath), path.join(source, "node_modules", name), { recursive: true, dereference: true });
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      await stagePackage(dependency, createRequire(manifestPath));
    }
  }
  await stagePackage("proper-lockfile", desktopRequire);

  const broken = path.join(root, "old-resources");
  await mkdir(broken);
  await asar.createPackageWithOptions(source, path.join(broken, "app.asar"), {
    unpack: "{**/electron/browser/browser-use-mcp.mjs,**/electron/news-mcp.mjs}",
  });
  assert.throws(() => verifyPackagedMcpEntrypoints(broken), /ERR_MODULE_NOT_FOUND/);

  const fixed = path.join(root, "resources");
  await mkdir(fixed);
  await asar.createPackageWithOptions(source, path.join(fixed, "app.asar"), {
    unpack: `{${builderConfig.asarUnpack.map((pattern) => `**/${pattern}`).join(",")}}`,
  });
  assert.deepEqual(verifyPackagedMcpEntrypoints(fixed), [
    "cata-browser", "cata-visualizations", "cata-ppt-pro", "cata-news", "cata-private-markets",
  ]);
  // A transitive module omission must also fail the package gate.
  await rm(path.join(fixed, "app.asar.unpacked", "electron", "calculation-evidence-contract.mjs"));
  assert.throws(() => verifyPackagedMcpEntrypoints(fixed), /ERR_MODULE_NOT_FOUND/);
});
