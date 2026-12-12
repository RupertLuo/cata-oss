import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), "utf8"));
}

function packageManifests() {
  const discovered = ["apps", "packages", "office/engine/apps", "office/engine/packages"]
    .flatMap((relativeDirectory) => {
      const directory = path.join(root, relativeDirectory);
      if (!fs.existsSync(directory)) return [];
      return fs.readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(directory, entry.name, "package.json"))
        .filter((manifest) => fs.existsSync(manifest));
    });
  return discovered;
}

function bareVersion(value) {
  const version = typeof value === "string" ? value : value?.version;
  return version?.split("(", 1)[0];
}

test("the root pnpm workspace owns every editor package without a retired Gateway runtime", () => {
  const workspace = parseYaml(fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  for (const editor of ["docs", "pdf", "sheets", "slides"]) {
    assert.ok(workspace.packages.includes(`office/engine/apps/${editor}`));
  }
  assert.ok(workspace.packages.includes("office/engine/packages/*"));
  assert.equal(workspace.packages.includes("office/runtime"), false);
  assert.equal(fs.existsSync(path.join(root, "office", "runtime", "package.json")), false);
  assert.equal(workspace.linkWorkspacePackages, true);
  assert.equal(fs.existsSync(path.join(root, "office/engine/package-lock.json")), false);

  const manifests = packageManifests().map((manifest) => ({
    manifest,
    packageJson: JSON.parse(fs.readFileSync(manifest, "utf8")),
  }));
  const packageNames = new Set(manifests.map(({ packageJson }) => packageJson.name));
  for (const { manifest, packageJson } of manifests) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const dependency of Object.keys(packageJson[field] ?? {})) {
        if (dependency.startsWith("@genoffice/")) {
          assert.ok(packageNames.has(dependency), `${path.relative(root, manifest)} cannot resolve ${dependency}`);
        }
      }
    }
  }
});

test("root scripts expose editor-engine gates without retired Gateway commands", () => {
  const rootPackage = readJson("package.json");
  assert.equal(rootPackage.scripts["office:build:engine"], "pnpm --dir office/engine build:all");
  assert.equal(rootPackage.scripts["office:test:engine"], "pnpm --dir office/engine test");
  assert.equal(rootPackage.scripts["office:typecheck:engine"], "pnpm --dir office/engine typecheck");
  assert.equal(rootPackage.scripts["office:test:gateway"], undefined);
  assert.equal(rootPackage.scripts["office:typecheck:gateway"], undefined);
  assert.equal(rootPackage.scripts["office:build"], undefined);
  assert.equal(rootPackage.scripts["office:start"], undefined);
});

test("Office dependency overrides are scoped and reflected in the root lock", () => {
  const workspace = parseYaml(fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const officeOverrides = Object.entries(workspace.overrides ?? {})
    .filter(([selector]) => selector.startsWith("@genoffice/"));
  assert.ok(officeOverrides.length >= 35, "expected the frozen Office direct-edge override set");
  for (const [selector] of officeOverrides) {
    assert.match(selector, /^@genoffice\/[^>]+>[^>]+$/u, `${selector} must be parent-scoped`);
  }

  const lock = parseYaml(fs.readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8"));
  const packagePathByName = new Map(packageManifests().map((manifest) => [
    JSON.parse(fs.readFileSync(manifest, "utf8")).name,
    path.relative(root, path.dirname(manifest)).split(path.sep).join("/"),
  ]));
  for (const [selector, expectedVersion] of officeOverrides) {
    const boundary = selector.indexOf(">");
    const importer = lock.importers[packagePathByName.get(selector.slice(0, boundary))];
    const dependency = selector.slice(boundary + 1);
    const resolved = importer?.dependencies?.[dependency]
      ?? importer?.devDependencies?.[dependency]
      ?? importer?.optionalDependencies?.[dependency];
    assert.equal(bareVersion(resolved), expectedVersion, `${selector} must retain its imported resolution`);
  }
});

test("engine-root tool dependencies are pinned at the Workbench root", () => {
  const rootPackage = readJson("package.json");
  const expected = {
    "@playwright/test": "1.62.1",
    eslint: "10.8.0",
    globals: "17.8.0",
    "playwright-core": "1.62.1",
    "typescript-eslint": "8.65.0",
    ws: "8.21.1",
  };
  for (const [dependency, version] of Object.entries(expected)) {
    assert.equal(
      rootPackage.dependencies?.[dependency] ?? rootPackage.devDependencies?.[dependency],
      version,
      dependency,
    );
  }
});
