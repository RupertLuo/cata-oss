// Boundary: Skill-owned deterministic tests for the HTML delivery contract; no product runtime implementation.
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildReport, validateReport } from "../scripts/build-html.mjs";

const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(SKILL_ROOT, "examples", "format-fixture.case-report.json");

test("default delivery is standalone HTML and carries no Word output contract", async () => {
  const files = await Promise.all([
    readFile(path.join(SKILL_ROOT, "SKILL.md"), "utf8"),
    readFile(path.join(SKILL_ROOT, "assets", "delivery-profile.yaml"), "utf8"),
    readFile(path.join(SKILL_ROOT, "catalyst-skill.toml"), "utf8"),
    readFile(path.join(SKILL_ROOT, "references", "output-schemas.md"), "utf8"),
  ]);
  const contract = files.join("\n");
  assert.match(contract, /format:\s*html/u);
  assert.doesNotMatch(contract, /docx-profile|render-evidence-docx|profiled-docx|officecli/iu);
  assert.match(contract, /DOCX\/Word 不受支持/u);
  await assert.rejects(access(path.join(SKILL_ROOT, "assets", "docx-profile.yaml")));
});

test("fixture builds a self-contained HTML report with every required section", async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "case-html-test-"));
  try {
    const output = path.join(temporary, "report.html");
    const result = await buildReport({ inputPath: FIXTURE, outputPath: output });
    const html = await readFile(output, "utf8");
    assert.equal(result.case_count, 4);
    assert.equal(result.source_count, 1);
    assert.match(result.sha256, /^[a-f0-9]{64}$/u);
    for (const section of ["report-header", "executive-summary", "research-scope", "case-overview", "case-details", "project-implications", "source-ledger", "completeness-boundary"]) {
      assert.match(html, new RegExp(`id="${section}"`, "u"));
    }
    assert.doesNotMatch(html, /<script\b/iu);
    assert.doesNotMatch(html, /(?:src|href)=["']file:\/\//iu);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("fixture keeps the evidence sidecar source identity aligned with report data", async () => {
  const report = JSON.parse(await readFile(FIXTURE, "utf8"));
  const registry = JSON.parse(await readFile(path.join(SKILL_ROOT, "examples", "format-fixture.evidence.sources.jsonl"), "utf8"));
  assert.equal(registry.id, report.sources[0].source_id);
  assert.equal(registry.resource, report.sources[0].url_or_file);
});

test("builder escapes supplied professional content instead of executing it", async () => {
  const raw = JSON.parse(await readFile(FIXTURE, "utf8"));
  raw.title = "<img src=x onerror=alert(1)>";
  const validated = validateReport(raw);
  const template = await readFile(path.join(SKILL_ROOT, "assets", "html-template.html"), "utf8");
  const { buildHtmlDocument } = await import("../scripts/build-html.mjs");
  const html = buildHtmlDocument(validated, template);
  assert.doesNotMatch(html, /<img src=x/iu);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/u);
});

test("unknown source references fail before output", async () => {
  const raw = JSON.parse(await readFile(FIXTURE, "utf8"));
  raw.cases[0].source_ids = ["src_missing"];
  assert.throws(() => validateReport(raw), /unknown source_id src_missing/u);
});

test("formal mode enforces the minimum verified case count", async () => {
  const raw = JSON.parse(await readFile(FIXTURE, "utf8"));
  raw.mode = "formal";
  assert.throws(() => validateReport(raw), /formal mode requires at least 10 verified cases/u);
});
