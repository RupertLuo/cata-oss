// Boundary: Skill-owned deterministic tests for the company-research HTML template contract; no rendering runtime or research judgment.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const SKILL_ROOT = path.resolve(import.meta.dirname, "..");
const TEMPLATE_PATH = path.join(SKILL_ROOT, "templates", "report.html");
const PROFILE_PATH = path.join(SKILL_ROOT, "assets", "html-profile.yaml");
const MANIFEST_PATH = path.join(SKILL_ROOT, "catalyst-skill.toml");

const REQUIRED_SECTIONS = [
  "report-cover",
  "research-scope",
  "executive-summary",
  "company-identity",
  "business-model",
  "operating-drivers-and-unit-economics",
  "industry-and-competition",
  "financial-quality",
  "forecast-and-scenarios",
  "governance-and-capital-structure",
  "valuation-and-comparables",
  "catalysts-and-risks",
  "diligence-actions",
  "sources-and-limitations",
];

const PRIVATE_COMPANY_SECTIONS = [
  "management-claims-verification",
  "public-information-coverage",
  "customer-order-and-delivery-evidence",
  "financing-cap-table-and-runway",
  "listed-comparable-anchors",
];

const OTHER_CONDITIONAL_SECTIONS = [
  "thesis-delta-ledger",
  "optional-market-strategy-appendix",
];

test("template preserves the approved investment-banking visual language", async () => {
  const html = await readFile(TEMPLATE_PATH, "utf8");
  assert.match(html, /^<!-- Boundary:/u);
  assert.match(html, /--navy:\s*#0f2b4c/iu);
  assert.match(html, /--gold:\s*#b8860b/iu);
  assert.match(html, /--paper:\s*#ffffff/iu);
  assert.match(html, /class="cover"/u);
  assert.match(html, /class="toc"/u);
  assert.match(html, /class="kpi-row"/u);
  assert.match(html, /class="judgment-card"/u);
  assert.match(html, /@media print/u);
});

test("font stack gives Times New Roman precedence and falls back to Kaiti for Chinese", async () => {
  const [html, profile] = await Promise.all([
    readFile(TEMPLATE_PATH, "utf8"),
    readFile(PROFILE_PATH, "utf8"),
  ]);
  const expectedStack = '"Times New Roman", "KaiTi", "Kaiti SC", "STKaiti", serif';
  assert.match(html, new RegExp(expectedStack.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.ok(profile.includes(expectedStack));
  assert.doesNotMatch(html, /@import|fonts\.googleapis|https?:\/\//iu);
});

test("template contains every required and conditional section exactly once", async () => {
  const html = await readFile(TEMPLATE_PATH, "utf8");
  for (const sectionId of [...REQUIRED_SECTIONS, ...PRIVATE_COMPANY_SECTIONS, ...OTHER_CONDITIONAL_SECTIONS]) {
    const matches = html.match(new RegExp(`id="${sectionId}"`, "gu")) ?? [];
    assert.equal(matches.length, 1, `${sectionId} must appear exactly once`);
    if (sectionId !== "report-cover") {
      assert.match(html, new RegExp(`href="#${sectionId}"`, "gu"), `${sectionId} must have a TOC link`);
    }
  }
});

test("conditional TOC and body order match the report contract", async () => {
  const html = await readFile(TEMPLATE_PATH, "utf8");
  const tocStart = html.indexOf("<nav class=\"toc\"");
  const tocEnd = html.indexOf("</nav>", tocStart);
  const toc = html.slice(tocStart, tocEnd);
  assert.ok(toc.indexOf("#management-claims-verification") < toc.indexOf("#sources-and-limitations"));
  assert.ok(toc.indexOf("#thesis-delta-ledger") < toc.indexOf("#sources-and-limitations"));
  assert.ok(toc.indexOf("#optional-market-strategy-appendix") > toc.indexOf("#sources-and-limitations"));
  assert.ok(html.indexOf('id="management-claims-verification"') < html.indexOf('id="sources-and-limitations"'));
  assert.ok(html.indexOf('id="thesis-delta-ledger"') < html.indexOf('id="sources-and-limitations"'));
  assert.ok(html.indexOf('id="optional-market-strategy-appendix"') > html.indexOf('id="sources-and-limitations"'));
});

test("template is a clean scaffold without source-company facts", async () => {
  const [html, profile] = await Promise.all([
    readFile(TEMPLATE_PATH, "utf8"),
    readFile(PROFILE_PATH, "utf8"),
  ]);
  assert.doesNotMatch(html, /易普集|EPG|万国数据|Rolls-Royce|马来西亚2号工厂|2026年7月30日/iu);
  assert.match(html, /\{\{company_name\}\}/u);
  assert.match(profile, /factual_content_from_template: forbidden/u);
});

test("manifest keeps the optional template while advancing the research-contract minor version", async () => {
  const manifest = await readFile(MANIFEST_PATH, "utf8");
  assert.match(manifest, /version = "3\.2\.2"/u);
  assert.match(manifest, /"templates\/report\.html"/u);
  assert.match(manifest, /"references\/content_approval_contract\.md"/u);
  assert.match(manifest, /"references\/word_delivery_format\.md"/u);
});
