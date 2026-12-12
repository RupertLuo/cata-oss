import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { test } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FILE_MAP_BEGIN,
  FILE_MAP_END,
  checkFileMap,
  collectFileMap,
  renderFileMap,
} from "./development-file-map.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const canonicalDocuments = [
  "docs/100-foundations/100-system-overview.md",
  "docs/100-foundations/110-request-flow.md",
  "docs/200-concepts/210-renderer.md",
  "docs/200-concepts/215-preload.md",
  "docs/200-concepts/220-electron-main.md",
  "docs/200-concepts/230-local-backend.md",
  "docs/200-concepts/240-agent-runtime.md",
  "docs/200-concepts/250-resource-catalog.md",
  "docs/200-concepts/260-trust-and-naming.md",
  "docs/200-concepts/270-state-sync.md",
  "docs/200-concepts/280-cata-office.md",
  "docs/300-operations/300-development.md",
  "docs/300-operations/310-testing.md",
  "docs/300-operations/315-daily-maintenance.md",
  "docs/300-operations/320-test-commands.md",
  "docs/300-operations/325-source-performance-validation.md",
  "docs/300-operations/330-macos-validation.md",
  "docs/300-operations/340-packaging.md",
  "docs/300-operations/350-desktop-release.md",
  "docs/300-operations/360-runtime-components.md",
  "docs/400-contracts/400-system-boundaries.md",
  "docs/400-contracts/410-account-and-data-scope.md",
  "docs/400-contracts/420-durable-mutations.md",
  "docs/400-contracts/430-customer-data-and-upgrades.md",
  "docs/400-contracts/440-chat-events.md",
  "docs/400-contracts/450-observability.md",
  "docs/400-contracts/460-model-usage.md",
  "docs/400-contracts/470-desktop-update.md",
  "docs/400-contracts/480-versioning-and-compatibility.md",
];

test("collectFileMap keeps stable product ownership groups", () => {
  const entries = collectFileMap(root);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get("apps/desktop/src/features/composer/**").subsystem, "Composer UI");
  assert.equal(byPath.get("crates/meeting/**").verification, "cargo test --locked -p catalyst-meeting, then reviewed T2 module plan");
  assert.equal(byPath.get("apps/windows-doctor/**").subsystem, "Windows launch and process supervision");
});

test("collectFileMap ignores untracked local files", (t) => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-file-map-"));
  t.after(() => fs.rmSync(repository, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: repository });
  fs.writeFileSync(path.join(repository, "README.md"), "# Tracked\n");
  execFileSync("git", ["add", "README.md"], { cwd: repository });
  fs.mkdirSync(path.join(repository, "notes"));
  fs.writeFileSync(path.join(repository, "notes/scratch.md"), "# Local\n");

  const paths = collectFileMap(repository).map((entry) => entry.path);
  assert.ok(paths.includes("README.md"));
  assert.equal(paths.includes("notes/scratch.md"), false);
});

test("every canonical handbook document has one explicit technical owner", () => {
  const entries = collectFileMap(root);
  const paths = entries.map((entry) => entry.path);
  assert.deepEqual(
    paths.filter((file) => /^docs\/(?:100-foundations|200-concepts|300-operations|400-contracts)\/.+\.md$/u.test(file)).sort(),
    [...canonicalDocuments].sort(),
  );
  assert.equal(new Set(canonicalDocuments).size, 29);
  for (const file of canonicalDocuments) {
    assert.equal(paths.filter((path) => path === file).length, 1, file);
  }
  for (const legacy of [
    "docs/100-architecture/",
    "docs/300-guidance/",
    "docs/400-reference/",
    "docs/architecture/",
    "docs/system/",
    "docs/testing/",
    "docs/guides/",
    "docs/customer-data-and-upgrade-recovery.md",
  ]) assert.equal(paths.some((path) => path.startsWith(legacy)), false, legacy);
});

test("the entry documents preserve separate human and agent routes", () => {
  const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  const docs = fs.readFileSync(path.join(root, "docs/README.md"), "utf8");
  assert.match(agents, /docs\/400-contracts\/400-system-boundaries\.md/u);
  assert.doesNotMatch(readme, /AGENTS\.md|Agent 路线/u);
  assert.doesNotMatch(docs, /Agent 路线|Agent 必须/u);
  assert.match(docs, /100-foundations/u);
  assert.match(docs, /400-contracts/u);
});

test("collectFileMap groups generated, verification, and historical paths", () => {
  const entries = collectFileMap(root);
  assert.ok(entries.some((entry) => entry.path === "apps/desktop/src/**/*.test.*"));
  assert.ok(entries.some((entry) => entry.path === "runtime/protocol/**"));
  assert.deepEqual(
    entries.filter((entry) => entry.subsystem === "Historical archive").map((entry) => entry.path).sort(),
    [".superpowers/**", "docs/500-archive/**", "docs/superpowers/**", "docs/workstreams/**", "office/engine/docs/superpowers/**"],
  );
  assert.equal(entries.some((entry) => entry.path.startsWith(".codex/")), false);
  assert.equal(entries.some((entry) => entry.path.startsWith(".qoder/")), false);
  assert.equal(
    entries.find((entry) => entry.path === "crates/migration-support/**")?.subsystem,
    "Customer data migration",
  );
  assert.equal(
    entries.find((entry) => entry.path === "office/engine/apps/sheets/native/xlsx-engine/**")?.subsystem,
    "Office Sheets",
  );
});

test("renderFileMap and checkFileMap fail closed on drift", () => {
  const entries = collectFileMap(root);
  const rendered = renderFileMap(entries);
  assert.match(rendered, new RegExp(FILE_MAP_BEGIN));
  assert.match(rendered, new RegExp(FILE_MAP_END));
  assert.deepEqual(checkFileMap(`# Map\n\n${rendered}\n`, entries), []);
  assert.match(checkFileMap("# Map\n", entries).join("\n"), /missing/iu);
});

test("the generated responsibility map matches the current file set", () => {
  const fileMap = fs.readFileSync(path.join(root, "docs/generated/file-responsibility-map.md"), "utf8");
  assert.deepEqual(checkFileMap(fileMap, collectFileMap(root)), []);
  assert.match(fileMap, /400-contracts\/400-system-boundaries\.md/u);
  assert.doesNotMatch(fileMap, /docs\/(?:architecture|system|testing|guides)\//u);
});

test("development and release operations retain compatibility and recovery boundaries", () => {
  const sources = [
    "DEVELOPMENT.md",
    "docs/300-operations/300-development.md",
    "docs/300-operations/340-packaging.md",
    "docs/300-operations/350-desktop-release.md",
    "runtime/README.md",
    "packaging/README.md",
  ].map((file) => fs.readFileSync(path.join(root, file), "utf8")).join("\n");
  for (const required of [
    "catalyst-core-service", "catalyst-app-server", "runtime-release.lock.json",
    "skill-release.lock.json", "24.14.0", "1.95.0", "WebView2", "darwin-arm64",
    "release-desktop.ps1", "live signing probe", "FaynoSync", "internal", "stable",
  ]) assert.ok(sources.includes(required), required);
});
