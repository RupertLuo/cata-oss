import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const source = async (path) => readFile(join(root, path), "utf8");

const rustSources = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return rustSources(path);
      return entry.isFile() && entry.name.endsWith(".rs") ? [path] : [];
    }),
  );
  return paths.flat();
};

test("authorization URLs use the public domain", async () => {
  const sourceRoots = ["catalyst-runtime", "catalyst-codex"].map((name) => join(root, "crates", name));
  const legacyAuthUrls = [];
  for (const path of (await Promise.all(sourceRoots.map(rustSources))).flat()) {
    if (/https:\/\/139\.224\.225\.50\/catalyst-skill-auth\//.test(await readFile(path, "utf8"))) {
      legacyAuthUrls.push(path.slice(root.length + 1));
    }
  }
  assert.deepEqual(
    legacyAuthUrls,
    [],
    `legacy authorization URL found in: ${legacyAuthUrls.join(", ")}`,
  );

  const runtime = await source("crates/catalyst-runtime/src/bootstrap/product_runtime.rs");
  assert.match(
    runtime,
    /const DEFAULT_AUTH_BASE_URL: &str = "https:\/\/auth\.wisetokenai\.com\/";/,
  );
});

test("Catalyst HTTP clients do not force direct routing", async () => {
  const sourceRoots = ["catalyst-runtime", "catalyst-codex"].map((name) => join(root, "crates", name, "src"));
  const violatingPaths = [];
  for (const path of (await Promise.all(sourceRoots.map(rustSources))).flat()) {
    if (/\.no_proxy\s*\(/.test(await readFile(path, "utf8"))) {
      violatingPaths.push(path.slice(root.length + 1));
    }
  }
  assert.deepEqual(
    violatingPaths,
    [],
    `forced direct routing found in: ${violatingPaths.join(", ")}`,
  );
});
