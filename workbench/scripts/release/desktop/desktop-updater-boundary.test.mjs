import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../../..");
const runtimeRoots = [
  "apps/desktop/electron",
  "apps/desktop/src",
  "crates/codex-runtime-client",
  "crates/core-service",
  "crates/local-api",
  "config",
];
const sourceExtensions = new Set([
  ".cjs",
  ".json",
  ".mjs",
  ".rs",
  ".ts",
  ".tsx",
]);
const forbidden = [
  "/v1/desktop-update",
  "desktop-update-outbox.json",
  "update:install-prepared",
  "desktop-update-trust.json",
];

test("the live application has no custom desktop updater boundary", async () => {
  const violations = [];
  for (const runtimeRoot of runtimeRoots) {
    for (const file of await walk(join(root, runtimeRoot))) {
      if (!sourceExtensions.has(extname(file))) continue;
      const contents = await readFile(file, "utf8");
      for (const marker of forbidden) {
        if (contents.includes(marker)) {
          violations.push(`${relative(root, file)} contains ${marker}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

async function walk(directory) {
  const files = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else files.push(path);
  }
  return files;
}
