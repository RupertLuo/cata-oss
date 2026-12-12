// Proves source test files have one usable T2 quick owner (or an explicit non-source lane).
// Category: core regression. Trigger: test files, catalog scopes or selector changes.
// Minimum entry: node --test scripts/project-tests/source-discovery.test.mjs
// Fixture: repository paths + catalog; no test bodies, Rust builds, GUI or real services execute.
// Does not prove test content completeness, platform qualification or runtime collection counts.
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import test from "node:test";
import { loadCatalog } from "./catalog.mjs";
import { selectSuites } from "./selector.mjs";

const catalog = await loadCatalog();

// These are intentionally outside T2 source execution, not missing source owners.
// Keep exact files so newly added tests cannot silently inherit an exemption.
const separateLanes = new Map([
  [
    "apps/desktop/src/test/performance/preview-performance.test.ts",
    "source performance carrier",
  ],
  [
    "apps/desktop/src/test/performance/source-performance.test.ts",
    "source performance carrier",
  ],
  [
    "apps/desktop/src/test/performance/spreadsheet-parser.test.ts",
    "source performance carrier",
  ],
  [
    "crates/core-service/tests/real_account_conversation_api.rs",
    "T4 real account and Runtime",
  ],
  ["crates/core-service/tests/real_app_server.rs", "T4 real Runtime"],
  ["crates/core-service/tests/real_conversation.rs", "T4 real Runtime"],
  ["crates/core-service/tests/real_service.rs", "T4 real Runtime"],
  [
    "crates/core-service/tests/real_skill_readiness.rs",
    "T4 real Runtime and Skill release",
  ],
  ["crates/selected-channel/tests/real_wechat.rs", "T4 real WeChat dependency"],
]);

test("Renderer, Main and Backend integration files have explicit source or separate-lane ownership", () => {
  const files = globSync([
    "apps/desktop/src/**/*.test.{ts,tsx}",
    "apps/desktop/electron/**/*.test.{mjs,cjs}",
    "crates/*/tests/*.rs",
  ])
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  assert.ok(files.length > 0);
  const discovered = new Set(files);
  for (const file of separateLanes.keys()) {
    assert.ok(discovered.has(file), `stale separate-lane declaration: ${file}`);
  }
  for (const file of files) {
    const select = () =>
      selectSuites(catalog, { profile: "quick", testPaths: [file] });
    if (separateLanes.has(file)) {
      assert.throws(
        select,
        /does not identify a catalog test/u,
        `${file}: ${separateLanes.get(file)}`,
      );
      continue;
    }
    const plan = select();
    assert.equal(plan.suites.length, 1, file);
    assert.deepEqual(plan.selection.testPaths, [file]);
    assert.ok(plan.suites[0].proves.length > 0, file);
    assert.ok(plan.suites[0].doesNotProve.length > 0, file);
  }
});
