import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const ROOT = new URL("../", import.meta.url);
const LEAVES = [
  "local-backend-process.mjs",
  "desktop-runtime-coordinator.mjs",
];

test("platform adapters depend on neither each other nor the common facade", async () => {
  const [windowsSource, posixSource] = await Promise.all([
    source("process-ownership/windows-job-adapter.mjs"),
    source("process-ownership/posix-process-group-adapter.mjs"),
  ]);
  for (const platformSource of [windowsSource, posixSource]) {
    assert.doesNotMatch(platformSource, /from\s+["'][^"']*process-tree-owner\.mjs["']/u);
  }
  assert.doesNotMatch(windowsSource, /posix-process-group-adapter/u);
  assert.doesNotMatch(posixSource, /windows-job-adapter/u);
});

test("business leaves use only the common process-ownership facade", async () => {
  for (const leaf of LEAVES) {
    const leafSource = await source(leaf);
    assert.doesNotMatch(
      leafSource,
      /from\s+["'][^"']*process-ownership\/(?:windows-job-adapter|posix-process-group-adapter)\.mjs["']/u,
      `${leaf} must not import a platform adapter directly`,
    );

    // The leaf migrations are performed by separate single owners. Once a leaf adopts the common
    // facade, this ratchet forbids reintroducing platform process-tree primitives there.
    if (leafSource.includes("./process-ownership/process-tree-owner.mjs")) {
      assert.doesNotMatch(leafSource, /process\.kill\(\s*-/u, `${leaf} must not signal a POSIX PGID`);
      assert.doesNotMatch(leafSource, /\btaskkill\b/iu, `${leaf} must not invoke taskkill`);
      assert.doesNotMatch(leafSource, /\.stopTree\s*\(/u, `${leaf} must use stopOwnedTree`);
    }
  }
});

async function source(relativePath) {
  return await readFile(new URL(relativePath, ROOT), "utf8");
}
