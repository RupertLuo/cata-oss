import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { test } from "node:test";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DOCUMENT_MAP_BEGIN,
  checkDocumentMap,
  collectDocumentGraph,
  documentKind,
  githubHeadingSlug,
  parseMarkdown,
  renderDocumentMap,
} from "./handbook-document-graph.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

test("parseMarkdown collects headings, anchors, and local links", () => {
  const parsed = parseMarkdown(`
# 边界 B：Electron Main ↔ Local Backend（stdio JSONL）
## Repeated
## Repeated
<a id="stable-anchor"></a>
[inline](docs/README.md#使用原则)
\`\`\`md
[ignored](missing.md)
\`\`\`
`);
  assert.ok(parsed.anchors.has("边界-belectron-main--local-backendstdio-jsonl"));
  assert.ok(parsed.anchors.has("repeated-1"));
  assert.ok(parsed.anchors.has("stable-anchor"));
  assert.deepEqual(parsed.links.map(({ destination }) => destination), ["docs/README.md#使用原则"]);
  assert.equal(githubHeadingSlug("3.1 产品域纵向 ownership"), "31-产品域纵向-ownership");
});

test("documentKind accepts only the final maintained hierarchy", () => {
  assert.equal(documentKind("docs/100-foundations/100-system-overview.md"), "foundation");
  assert.equal(documentKind("docs/200-concepts/230-local-backend.md"), "concept");
  assert.equal(documentKind("docs/300-operations/340-packaging.md"), "operation");
  assert.equal(documentKind("docs/400-contracts/440-chat-events.md"), "contract");
  assert.equal(documentKind("docs/changelog/0.2.1/README.md"), "release-evidence");
  assert.equal(documentKind("scripts/README.md"), "navigation");
  assert.equal(documentKind("docs/unknown/page.md"), "unknown");
});

test("the maintained handbook graph has 28 canonical bodies, valid links, and no unreachable document", () => {
  const graph = collectDocumentGraph(root);
  assert.deepEqual(graph.errors, []);
  assert.deepEqual(graph.documents.filter((document) => !document.reachable), []);
  const bodies = graph.documents.filter((document) => ["foundation", "concept", "operation", "contract"].includes(document.kind));
  assert.equal(bodies.length, 28);
  assert.ok(graph.documents.find((document) => document.file === "docs/README.md").outbound.includes("docs/400-contracts/400-system-boundaries.md"));
});

test("collectDocumentGraph rejects missing targets, fragments, and unknown maintained paths", (context) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-handbook-"));
  context.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", fixture]);
  fs.mkdirSync(path.join(fixture, "docs"));
  fs.writeFileSync(path.join(fixture, "README.md"), "[missing](docs/target.md)\n");
  execFileSync("git", ["-C", fixture, "add", "README.md"]);
  assert.match(collectDocumentGraph(fixture).errors.join("\n"), /missing local target/u);
  fs.writeFileSync(path.join(fixture, "docs/target.md"), "# Existing\n");
  execFileSync("git", ["-C", fixture, "add", "docs/target.md"]);
  assert.match(collectDocumentGraph(fixture).errors.join("\n"), /unsupported maintained-document path/u);
  fs.writeFileSync(path.join(fixture, "README.md"), "[missing](docs/target.md#missing)\n");
  execFileSync("git", ["-C", fixture, "add", "README.md"]);
  assert.match(collectDocumentGraph(fixture).errors.join("\n"), /missing anchor/u);
});

test("collectDocumentGraph ignores untracked local documents", (context) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "catalyst-handbook-untracked-"));
  context.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", fixture]);
  fs.writeFileSync(path.join(fixture, "README.md"), "# Entry\n");
  execFileSync("git", ["-C", fixture, "add", "README.md"]);
  fs.mkdirSync(path.join(fixture, "docs"));
  fs.writeFileSync(path.join(fixture, "docs/local-only.md"), "# Local only\n");

  assert.deepEqual(collectDocumentGraph(fixture).errors, []);
});

test("renderDocumentMap is deterministic and stale maps fail closed", () => {
  const graph = { documents: [{ file: "README.md", kind: "entry", inbound: [], outbound: [], reachable: true }], errors: [] };
  const rendered = renderDocumentMap(graph);
  assert.match(rendered, new RegExp(DOCUMENT_MAP_BEGIN));
  assert.deepEqual(checkDocumentMap(`# Map\n\n${rendered}\n`, graph), []);
  assert.match(checkDocumentMap("# Map\n", graph).join("\n"), /missing/iu);
});

test("the tracked document reference map matches the current graph", () => {
  const graph = collectDocumentGraph(root);
  const fileMap = fs.readFileSync(path.join(root, "docs/generated/document-reference-map.md"), "utf8");
  assert.deepEqual(checkDocumentMap(fileMap, graph), []);
});
