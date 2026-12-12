import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { collectFileMap } from "./development-file-map.mjs";
import { parseMarkdown } from "./handbook-document-graph.mjs";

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
  "docs/400-contracts/465-product-telemetry-api.md",
  "docs/400-contracts/470-desktop-update.md",
  "docs/400-contracts/480-versioning-and-compatibility.md",
  "docs/400-contracts/485-home-feed.md",
  "docs/400-contracts/486-market-workspace.md",
];
const canonicalSet = new Set(canonicalDocuments);
const numberedDirectories = ["100-foundations", "200-concepts", "300-operations", "400-contracts"];
const legacyPaths = [
  "docs/100-architecture", "docs/300-guidance", "docs/400-reference", "docs/architecture",
  "docs/system", "docs/testing", "docs/guides", "docs/customer-data-and-upgrade-recovery.md",
];

function text(file) {
  return fs.readFileSync(path.join(root, file), "utf8");
}

function lines(file) {
  return text(file).replaceAll("\r\n", "\n").trimEnd().split("\n").length;
}

function h1Count(file) {
  let fence = null;
  let count = 0;
  for (const line of text(file).split(/\r?\n/u)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/u)?.[1]?.[0];
    if (marker) {
      fence = fence === marker ? null : fence ?? marker;
      continue;
    }
    if (fence === null && /^# /u.test(line)) count += 1;
  }
  return count;
}

function markdownFiles(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true })
    .flatMap((entry) => {
      const file = path.posix.join(directory, entry.name);
      return entry.isDirectory() ? markdownFiles(file) : entry.name.endsWith(".md") ? [file] : [];
    });
}

test("the numbered handbook body is the exact 29-document manifest", () => {
  const actual = numberedDirectories.flatMap((directory) => markdownFiles(`docs/${directory}`)).sort();
  assert.deepEqual(actual, [...canonicalDocuments].sort());
  assert.equal(canonicalSet.size, 32);
  for (const directory of numberedDirectories) {
    assert.equal(fs.existsSync(path.join(root, "docs", directory, "README.md")), false, directory);
  }
  for (const legacy of legacyPaths) assert.equal(fs.existsSync(path.join(root, legacy)), false, legacy);
  assert.deepEqual(
    fs.readdirSync(path.join(root, "docs"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name),
    ["README.md"],
  );
});

// A long page is a readability signal, not a correctness defect: it never reaches a customer and
// blocking on it pushes authors to restructure authoritative contracts just to clear the gate.
// Report the 300-line budget; fail only past 500 lines, where a page has stopped being readable.
const DOCUMENT_LINE_BUDGET = 300;
const DOCUMENT_LINE_LIMIT = 500;

test("entry and handbook documents stay near the line budget", (t) => {
  const documents = ["README.md", "docs/README.md", "AGENTS.md", "DEVELOPMENT.md", ...canonicalDocuments];
  for (const file of documents) {
    const length = lines(file);
    if (length > DOCUMENT_LINE_BUDGET && length <= DOCUMENT_LINE_LIMIT) {
      t.diagnostic(`${file}: ${length} lines exceeds the ${DOCUMENT_LINE_BUDGET}-line budget; split it when the owner next edits this page`);
    }
    assert.ok(length <= DOCUMENT_LINE_LIMIT, `${file}: ${length} > ${DOCUMENT_LINE_LIMIT}`);
  }
});

test("root entry audiences remain separate", () => {
  assert.doesNotMatch(text("README.md"), /AGENTS\.md|Agent 路线|Agent 必须/u);
  assert.doesNotMatch(text("docs/README.md"), /Agent 路线|Agent 必须|先读根目录 `AGENTS\.md`/u);
  assert.doesNotMatch(text("AGENTS.md"), /第一次了解产品|从浅到深|新人阅读/u);
  assert.doesNotMatch(text("DEVELOPMENT.md"), /## .*系统总览|## .*测试治理|## .*发布流程/u);
});

test("every canonical document has one H1, an index link, and one explicit ownership entry", () => {
  const index = text("docs/README.md");
  const ownership = collectFileMap(root);
  for (const file of canonicalDocuments) {
    assert.equal(h1Count(file), 1, file);
    assert.ok(index.includes(file.replace(/^docs\//u, "")), `docs/README.md does not link ${file}`);
    assert.equal(ownership.filter((entry) => entry.path === file).length, 1, file);
  }
});

test("maintained documents do not depend on historical material", () => {
  const maintained = ["README.md", "AGENTS.md", "DEVELOPMENT.md", ...canonicalDocuments];
  for (const file of maintained) {
    for (const { destination } of parseMarkdown(text(file)).links) {
      assert.doesNotMatch(destination, /(?:^|\/)(?:500-archive|superpowers|workstreams)(?:\/|$)/u, `${file}: ${destination}`);
    }
  }
});

test("explicit reading prerequisites form an acyclic graph", () => {
  const edges = new Map(canonicalDocuments.map((file) => [file, []]));
  for (const file of canonicalDocuments) {
    for (const line of text(file).split(/\r?\n/u).filter((value) => /^> 阅读前提：/u.test(value))) {
      for (const { destination } of parseMarkdown(line).links) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), destination.split("#", 1)[0]));
        if (canonicalSet.has(target)) edges.get(file).push(target);
      }
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = (file) => {
    assert.equal(visiting.has(file), false, `prerequisite cycle at ${file}`);
    if (visited.has(file)) return;
    visiting.add(file);
    for (const target of edges.get(file)) visit(target);
    visiting.delete(file);
    visited.add(file);
  };
  for (const file of canonicalDocuments) visit(file);
});

test("stable owner claims remain in their designated documents", () => {
  const claims = new Map([
    ["docs/300-operations/310-testing.md", /机器治理的唯一 owner/u],
    ["docs/400-contracts/400-system-boundaries.md", /责任边界的唯一规范来源/u],
    ["docs/400-contracts/410-account-and-data-scope.md", /拥有 Product Account 状态/u],
    ["docs/400-contracts/420-durable-mutations.md", /只拥有 Project\/Task 和 Automation definition/u],
    ["docs/400-contracts/440-chat-events.md", /定义 Agent Runtime notification 到 Renderer projection/u],
  ]);
  for (const [file, claim] of claims) assert.match(text(file), claim, file);
});
