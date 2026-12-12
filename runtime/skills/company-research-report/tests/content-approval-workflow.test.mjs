// Boundary: Skill-owned deterministic tests for company-research content and artifact approval; no product runtime, renderer, or research judgment implementation.

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";

import {
  MAXIMUM_BULLET_TEXT_RATIO,
  MAXIMUM_CHINESE_PARAGRAPH_CHARACTERS,
  MINIMUM_CHAPTER_CONCLUSION_COUNT,
  MINIMUM_CHINESE_BODY_CHARACTERS,
  MINIMUM_DECISION_TABLE_COUNT,
  MINIMUM_VISUAL_EXHIBIT_COUNT,
  analyzeReportMarkdown,
  approveContent,
  extractMarkdownImageReferences,
  finalizeRun,
  initializeRun,
  validateClaimLedger,
  validateReportQuality,
  validateSourceRegistry,
} from "../scripts/workflow.mjs";

const execFileAsync = promisify(execFile);
const SKILL_ROOT = path.resolve(import.meta.dirname, "..");
const WORKFLOW = path.join(SKILL_ROOT, "scripts", "workflow.mjs");
const TEST_DOCUMENTS_PYTHON = process.env.DOCUMENTS_PYTHON_BIN
  ?? execFileSync(process.platform === "win32" ? "python" : "python3", [
    "-c",
    "import sys; print(sys.executable)",
  ], { encoding: "utf8" }).trim();

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return chunk;
}

function onePixelPng(red = 0, green = 0, blue = 0, alpha = 255) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, red, green, blue, alpha]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function storedZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, value] of entries) {
    const nameBuffer = Buffer.from(name, "utf8");
    const data = Buffer.from(value, "utf8");
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    localParts.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBuffer);
    localOffset += local.length + nameBuffer.length + data.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

function minimalDocx({ documentXml, stylesXml, extraEntries = [] } = {}) {
  const entries = [
    [
      "[Content_Types].xml",
      "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"xml\" ContentType=\"application/xml\"/><Override PartName=\"/word/document.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml\"/></Types>",
    ],
    [
      "_rels/.rels",
      "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>",
    ],
    [
      "word/document.xml",
      documentXml ?? "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>Validated report</w:t></w:r></w:p><w:sectPr/></w:body></w:document>",
    ],
  ];
  if (stylesXml) entries.push(["word/styles.xml", stylesXml]);
  entries.push(...extraEntries);
  return storedZip(entries);
}

function xmlEscape(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function markdownVisibleText(markdown) {
  const decodeHtml = (value) => value
    .replaceAll("&nbsp;", "\u00a0")
    .replaceAll("&copy;", "©")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
  const withoutFrontmatter = markdown.replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/u, "");
  const withoutComments = withoutFrontmatter.replace(/<!--[\s\S]*?-->/gu, " ");
  let inFence = false;
  const visible = [];
  for (const rawLine of withoutComments.split(/\r?\n/u)) {
    if (/^\s*```/u.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/u.test(rawLine)
      || /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/u.test(rawLine)) {
      continue;
    }
    if (inFence) {
      visible.push(decodeHtml(rawLine));
      continue;
    }
    const protectedPipe = "\ue000";
    let line = rawLine
      .replaceAll("\\|", protectedPipe)
      .replace(/^\s{0,3}#{1,6}\s+/u, "")
      .replace(/\s+#+\s*$/u, "")
      .replace(/^\s{0,3}>\s?/u, "")
      .replace(/^\s{0,3}(?:[-+*]|\d+[.)])\s+/u, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/gu, " ")
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/\[@[^\]]+\]/gu, " ")
      .replace(/<(https?:\/\/[^>]+)>/gu, "$1")
      .replace(/<[^>]+>/gu, " ");
    const tableRow = /^\s*\|.*\|\s*$/u.test(rawLine);
    line = decodeHtml(line)
      .replace(/\*\*([^*]+)\*\*/gu, "$1")
      .replace(/__([^_]+)__/gu, "$1")
      .replace(/~~([^~]+)~~/gu, "$1")
      .replace(/`([^`]+)`/gu, "$1")
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/gu, "$1")
      .replace(/(?<!_)_([^_]+)_(?!_)/gu, "$1");
    if (tableRow) line = line.replaceAll("|", "");
    line = line
      .replaceAll(protectedPipe, "|")
      .replace(/\\([\\`*_[\]{}()#+\-.!>])/gu, "$1");
    visible.push(line);
  }
  return visible.join("\n");
}

async function approvedMasterDocx(run) {
  const master = await readFile(run.frozen_inputs.master.path, "utf8");
  const paragraphs = markdownVisibleText(master)
    .split(/\r?\n/u)
    .filter((line) => line.trim())
    .map((line) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r></w:p>`)
    .join("");
  return minimalDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs}<w:sectPr/></w:body></w:document>`,
  });
}

function baseSources() {
  return {
    schema_version: 1,
    sources: [
      {
        source_id: "src_fy2025",
        title: "2025年年度报告",
        publisher: "测试公司",
        published_at: "2026-04-30",
        retrieved_at: "2026-07-29T00:00:00Z",
        url_or_file: "https://www.sse.com.cn/report/annual-2025.pdf?utm_source=test",
        source_class: "primary_filing",
        read_status: "full_text_read",
        applicable_entity: "测试公司",
        applicable_period: "FY2025",
      },
      {
        source_id: "src_media",
        title: "媒体报道",
        publisher: "测试媒体",
        published_at: "2026-05-01",
        retrieved_at: "2026-07-29T00:00:00Z",
        url_or_file: "https://news.example.com/company-review",
        source_class: "secondary_media",
        read_status: "full_text_read",
        applicable_entity: "测试公司",
        applicable_period: "FY2025",
      },
    ],
  };
}

function baseClaims() {
  return {
    schema_version: 1,
    claims: [
      {
        claim_id: "claim_top1_2025",
        claim_text: "2025年第一大客户收入占比为26.2%",
        claim_type: "verified_fact",
        critical: true,
        entity: "测试公司",
        period: "FY2025",
        metric: "customer_concentration",
        scope: "top_1",
        value: 26.2,
        unit: "percent",
        source_ids: ["src_fy2025"],
        locators: [{ source_id: "src_fy2025", locator: "第52页，客户集中度表" }],
        status: "verified_primary",
        delivery_action: "retain",
      },
      {
        claim_id: "claim_top5_2025",
        claim_text: "2025年前五大客户收入占比为88.66%",
        claim_type: "verified_fact",
        critical: true,
        entity: "测试公司",
        period: "FY2025",
        metric: "customer_concentration",
        scope: "top_5",
        value: 88.66,
        unit: "percent",
        source_ids: ["src_fy2025"],
        locators: [{ source_id: "src_fy2025", locator: "第52页，客户集中度表" }],
        status: "verified_primary",
        delivery_action: "retain",
      },
      {
        claim_id: "claim_analysis",
        claim_text: "客户集中度结构较上年显著改善",
        claim_type: "analysis",
        critical: false,
        entity: "测试公司",
        period: "FY2025",
        metric: "customer_concentration_trend",
        scope: "analysis",
        source_ids: ["src_fy2025"],
        locators: [],
        status: "inference",
        delivery_action: "retain_with_disclosure",
        decision_use_disclosure: "这是基于已列数据的分析判断，不是年报原文。",
      },
    ],
  };
}

function evidenceGapClaims() {
  return {
    schema_version: 1,
    claims: [
      {
        claim_id: "claim_unverified",
        claim_text: "公司声称产品已经获得规模化客户采用",
        claim_type: "management_claim",
        critical: false,
        entity: "测试公司",
        period: "current",
        metric: "customer_adoption",
        scope: "management_claim",
        source_ids: ["src_fy2025"],
        locators: [],
        status: "management_claim",
        delivery_action: "retain_with_disclosure",
        decision_use_disclosure: "该主张尚无独立证据，不得用于形成正式投资结论。",
      },
    ],
  };
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function evidenceFileRecord(filePath, sourceSha256, extra = {}) {
  return {
    path: filePath,
    sha256: sha256(await readFile(filePath)),
    source_sha256: sourceSha256,
    ...extra,
  };
}

async function makeDocxStructuralEvidence(
  root,
  artifactPath,
  { issues = [], includePageCount = true } = {},
) {
  const artifactSha256 = sha256(await readFile(artifactPath));
  const evidenceRoot = path.join(root, "docx-structural-evidence");
  await mkdir(evidenceRoot);
  const validatorSpecs = [
    ["validate", { status: "passed" }],
    ["issues", { status: "passed", issues }],
    ["outline", {
      status: "passed",
      ...(includePageCount ? { page_count: 1 } : {}),
    }],
  ];
  const outputs = {};
  for (const [kind, result] of validatorSpecs) {
    const filePath = path.join(evidenceRoot, `${kind}.json`);
    await writeJson(filePath, {
      schema_version: 1,
      kind,
      source_sha256: artifactSha256,
      ...result,
    });
    outputs[kind] = await evidenceFileRecord(filePath, artifactSha256);
  }

  return {
    artifactSha256,
    documents_validation: {
      source_sha256: artifactSha256,
      outputs,
    },
  };
}

function longChineseNarrative() {
  const paragraph = "行业需求、公司产品路线、客户验证、商业化进度、产能交付、财务兑现与资本投入必须放在同一条证据链中分析，判断经营表现是否与行业演进匹配，并说明这种匹配怎样影响收入、利润、现金流、竞争壁垒和估值。";
  const conclusions = Array.from(
    { length: MINIMUM_CHAPTER_CONCLUSION_COUNT },
    (_, index) => `## ${index + 1}. 决策章节${index + 1}\n\n> **章节结论｜增强核心投资观点：** 行业与公司的关键经营变量保持一致，但仍需用后续披露验证商业兑现和现金回报。`,
  ).join("\n\n");
  const tables = Array.from(
    { length: MINIMUM_DECISION_TABLE_COUNT },
    (_, index) => `表 ${index + 1}：决策证据\n\n| 指标 | 判断 |\n| --- | --- |\n| 变量${index + 1} | 已核验 |`,
  ).join("\n\n");
  const figures = Array.from(
    { length: MINIMUM_VISUAL_EXHIBIT_COUNT },
    (_, index) => `![图 ${index + 1}：经营机制示意](assets/figure-${index + 1}.png)\n\n资料来源：基于已核验资料整理。`,
  ).join("\n\n");
  return `# 测试公司研究报告\n\n${conclusions}\n\n${Array.from({ length: 240 }, () => paragraph).join("\n\n")}\n\n${tables}\n\n${figures}\n`;
}

function longEnglishNarrative(wordCount) {
  const words = Array.from({ length: wordCount }, () => "analysis");
  const paragraphs = [];
  while (words.length > 0) paragraphs.push(words.splice(0, 150).join(" "));
  const conclusions = Array.from(
    { length: MINIMUM_CHAPTER_CONCLUSION_COUNT },
    (_, index) => `## Decision chapter ${index + 1}\n\n> **Chapter conclusion | Strengthens core thesis:** Evidence supports the operating mechanism while later disclosures must confirm cash conversion.`,
  ).join("\n\n");
  const tables = Array.from(
    { length: MINIMUM_DECISION_TABLE_COUNT },
    (_, index) => `Table ${index + 1}\n\n| Metric | Judgment |\n| --- | --- |\n| Variable ${index + 1} | Verified |`,
  ).join("\n\n");
  const figures = Array.from(
    { length: MINIMUM_VISUAL_EXHIBIT_COUNT },
    (_, index) => `![Figure ${index + 1}: operating mechanism](assets/figure-${index + 1}.png)\n\nSource: analysis of verified evidence.`,
  ).join("\n\n");
  return `# Company report\n\n${conclusions}\n\n${paragraphs.join("\n\n")}\n\n${tables}\n\n${figures}\n`;
}

async function makeUninitializedFixture({ masterText = longChineseNarrative(), claims = baseClaims() } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "company-research-test-"));
  const output = path.join(root, "output");
  await mkdir(output);
  const masterPath = path.join(root, "report.evidence.md");
  const claimsPath = path.join(root, "claims.json");
  const sourcesPath = path.join(root, "sources.json");
  const assets = path.join(root, "assets");
  await mkdir(assets);
  for (let index = 1; index <= MINIMUM_VISUAL_EXHIBIT_COUNT; index += 1) {
    await writeFile(
      path.join(assets, `figure-${index}.png`),
      onePixelPng(index, 79, 129),
    );
  }
  await writeFile(masterPath, masterText, "utf8");
  await writeJson(claimsPath, claims);
  await writeJson(sourcesPath, baseSources());
  return { root, output, masterPath, claimsPath, sourcesPath, masterText };
}

async function makeRunFixture(options = {}) {
  const fixture = await makeUninitializedFixture(options);
  const run = await initializeRun({
    masterPath: fixture.masterPath,
    claimsPath: fixture.claimsPath,
    sourcesPath: fixture.sourcesPath,
    outputDirectory: fixture.output,
    workspaceRoot: fixture.root,
  });
  return { ...fixture, run };
}

test("Markdown quality metrics exclude tables, source sections, URLs, citations, and headings", () => {
  const markdown = [
    "# 测试报告标题不计入正文",
    "",
    "连续正文用于解释行业趋势怎样影响公司价值。[@src_fy2025] https://example.com/source",
    "",
    "| 指标 | 数值 |",
    "| --- | ---: |",
    "| 表格内容不计入正文 | 100 |",
    "",
    "## 来源台账与限制",
    "这段来源台账文字不应计入正文。".repeat(100),
    "### 监管文件",
    "来源章节的子标题内容也不应重新计入正文。".repeat(100),
  ].join("\n");
  const metrics = analyzeReportMarkdown(markdown);
  assert.equal(metrics.primary_language, "zh");
  assert.equal(metrics.han_character_count, 20);
  assert.equal(metrics.bullet_text_ratio, 0);
});

test("every formal Chinese report must meet the 10000-character net-body gate", () => {
  assert.throws(
    () => validateReportQuality({
      markdown: "# 短报告\n\n这是一份不足一万字的公司研究正文。",
      deliveryStatus: "verified_partial",
    }),
    /requires at least 10000 Han characters/u,
  );
});

test("evidence gaps cannot receive formal content approval", () => {
  assert.throws(
    () => validateReportQuality({
      markdown: longChineseNarrative(),
      deliveryStatus: "evidence_gap",
    }),
    /evidence_gap cannot receive content_approved/u,
  );
});

test("every formal English report uses the equivalent 6000-word floor", () => {
  assert.throws(
    () => validateReportQuality({
      markdown: `# Company report\n\n${Array.from({ length: 5_999 }, () => "analysis").join(" ")}`,
      deliveryStatus: "verified_complete",
    }),
    /requires at least 6000 words/u,
  );
  const approved = validateReportQuality({
    markdown: longEnglishNarrative(6_000),
    deliveryStatus: "verified_complete",
  });
  assert.ok(approved.body_text_unit_count >= 6_000);
});

test("formal reports reject walls of text, missing exhibits, missing conclusion callouts, and oral wording", () => {
  const approved = longChineseNarrative();
  assert.throws(
    () => validateReportQuality({
      markdown: approved.replace(
        "行业需求、公司产品路线、客户验证、商业化进度、产能交付、财务兑现与资本投入必须放在同一条证据链中分析，判断经营表现是否与行业演进匹配，并说明这种匹配怎样影响收入、利润、现金流、竞争壁垒和估值。",
        "超长段落".repeat(MAXIMUM_CHINESE_PARAGRAPH_CHARACTERS + 1),
      ),
      deliveryStatus: "verified_partial",
    }),
    /paragraphs must not exceed/u,
  );
  assert.throws(
    () => validateReportQuality({
      markdown: approved.replace(/^表 [\s\S]*?(?=!\[图 1)/mu, ""),
      deliveryStatus: "verified_partial",
    }),
    /decision-useful Markdown tables/u,
  );
  assert.throws(
    () => validateReportQuality({
      markdown: approved.replace(/!\[[^\]]+\]\([^)]+\)\n\n资料来源：[^\n]+/gu, ""),
      deliveryStatus: "verified_partial",
    }),
    /local visual exhibits/u,
  );
  assert.throws(
    () => validateReportQuality({
      markdown: approved.replace(/^> \*\*章节结论[^\n]+\n/gmu, ""),
      deliveryStatus: "verified_partial",
    }),
    /chapter-conclusion callouts/u,
  );
  assert.throws(
    () => validateReportQuality({
      markdown: `${approved}\n\n说白了，公司到底能不能兑现增长仍需观察。`,
      deliveryStatus: "verified_partial",
    }),
    /disallowed colloquial, first-person, or client-facing template wording/u,
  );
  assert.throws(
    () => validateReportQuality({
      markdown: `${approved}\n\n经营驱动树显示，公司仍需验证收入驱动桥和后续验证框架。`,
      deliveryStatus: "verified_partial",
    }),
    /client-facing template wording/u,
  );
});

test("bullet-heavy Markdown is rejected even when it exceeds the length floor", () => {
  const prose = "连续段落用于解释行业演进和公司发展匹配。".repeat(100);
  const bullet = `- ${"列表文字不能代替行业、业务、财务和估值的连续分析。".repeat(10)}`;
  const markdown = `# 列表化报告\n\n${prose}\n\n${Array.from({ length: 80 }, () => bullet).join("\n")}`;
  assert.throws(
    () => validateReportQuality({
      markdown,
      deliveryStatus: "verified_partial",
    }),
    /Bullet text ratio must not exceed 0\.2/u,
  );
});

test("approved formal reports record length and narrative metrics without a depth route", async () => {
  const fixture = await makeRunFixture();
  try {
    const { approval } = await approveContent({ workspace: fixture.run.workspace });
    assert.equal("report_depth" in approval.content_quality, false);
    assert.ok(approval.content_quality.body_text_unit_count >= MINIMUM_CHINESE_BODY_CHARACTERS);
    assert.ok(approval.content_quality.bullet_text_ratio <= MAXIMUM_BULLET_TEXT_RATIO);
    assert.ok(approval.content_quality.decision_table_count >= MINIMUM_DECISION_TABLE_COUNT);
    assert.ok(approval.content_quality.visual_exhibit_count >= MINIMUM_VISUAL_EXHIBIT_COUNT);
    assert.ok(approval.content_quality.chapter_conclusion_count >= MINIMUM_CHAPTER_CONCLUSION_COUNT);
    assert.equal(approval.frozen_visual_assets.length, MINIMUM_VISUAL_EXHIBIT_COUNT);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("content approval freezes local visual assets referenced by the Markdown master", async () => {
  const fixture = await makeRunFixture();
  try {
    assert.equal(fixture.run.frozen_visual_assets.length, MINIMUM_VISUAL_EXHIBIT_COUNT);
    await writeFile(fixture.run.frozen_visual_assets[0].path, "changed-image", "utf8");
    await assert.rejects(
      approveContent({ workspace: fixture.run.workspace }),
      /Frozen visual asset changed after initialization/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Markdown visual assets reject traversal, absolute, UNC, device, and URI targets", () => {
  const rejectedTargets = [
    "../outside.png",
    "/absolute/figure.png",
    "C:\\absolute\\figure.png",
    "\\\\server\\share\\figure.png",
    "\\\\?\\C:\\device\\figure.png",
    "file:///tmp/figure.png",
    "ftp://example.com/figure.png",
  ];
  for (const target of rejectedTargets) {
    assert.throws(
      () => extractMarkdownImageReferences(`![unsafe](${target})`),
      /Visual asset target must be a contained relative path/u,
      target,
    );
  }
});

test("visual assets cannot escape the Markdown asset root", async () => {
  const unsafeTarget = "../outside-figure.png";
  const fixture = await makeUninitializedFixture({
    masterText: longChineseNarrative().replace(
      "assets/figure-1.png",
      unsafeTarget,
    ),
  });
  const outside = path.resolve(path.dirname(fixture.root), "outside-figure.png");
  try {
    await writeFile(
      outside,
      onePixelPng(1, 79, 129),
    );
    await assert.rejects(
      initializeRun({
        masterPath: fixture.masterPath,
        claimsPath: fixture.claimsPath,
        sourcesPath: fixture.sourcesPath,
        outputDirectory: fixture.output,
        workspaceRoot: fixture.root,
      }),
      /Visual asset target must be a contained relative path/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
    await rm(outside, { force: true });
  }
});

test("visual assets cannot escape through an ancestor symlink", async (t) => {
  const fixture = await makeUninitializedFixture({
    masterText: longChineseNarrative().replace(
      "assets/figure-1.png",
      "assets/linked/figure.png",
    ),
  });
  const outside = path.resolve(
    path.dirname(fixture.root),
    `${path.basename(fixture.root)}-outside-assets`,
  );
  const link = path.join(fixture.root, "assets", "linked");
  try {
    await mkdir(outside);
    await writeFile(
      path.join(outside, "figure.png"),
      onePixelPng(1, 79, 129),
    );
    try {
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EACCES", "EPERM"].includes(error?.code)) {
        t.skip(`symlink fixture unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    await assert.rejects(
      initializeRun({
        masterPath: fixture.masterPath,
        claimsPath: fixture.claimsPath,
        sourcesPath: fixture.sourcesPath,
        outputDirectory: fixture.output,
        workspaceRoot: fixture.root,
      }),
      /Visual asset path must not contain symbolic links or junctions/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("visual assets reject a mutable in-root leaf symlink", async (t) => {
  const fixture = await makeUninitializedFixture();
  const alias = path.join(fixture.root, "assets", "figure-1.png");
  const second = path.join(fixture.root, "assets", "leaf-second.png");
  try {
    const run = await initializeRun({
      masterPath: fixture.masterPath,
      claimsPath: fixture.claimsPath,
      sourcesPath: fixture.sourcesPath,
      outputDirectory: fixture.output,
      workspaceRoot: fixture.root,
    });
    await writeFile(second, await readFile(alias));
    await unlink(alias);
    try {
      await symlink(second, alias, "file");
    } catch (error) {
      if (["EACCES", "EPERM"].includes(error?.code)) {
        t.skip(`file symlink privilege unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    await assert.rejects(
      approveContent({ workspace: run.workspace }),
      /Visual asset path must not contain symbolic links or junctions/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("visual assets reject a retargetable in-root ancestor junction", async (t) => {
  const fixture = await makeUninitializedFixture({
    masterText: longChineseNarrative().replace(
      "assets/figure-1.png",
      "assets/linked/figure.png",
    ),
  });
  const second = path.join(fixture.root, "assets", "directory-second");
  const alias = path.join(fixture.root, "assets", "linked");
  try {
    await mkdir(alias);
    await mkdir(second);
    await writeFile(path.join(alias, "figure.png"), onePixelPng(10, 20, 30));
    const run = await initializeRun({
      masterPath: fixture.masterPath,
      claimsPath: fixture.claimsPath,
      sourcesPath: fixture.sourcesPath,
      outputDirectory: fixture.output,
      workspaceRoot: fixture.root,
    });
    await writeFile(path.join(second, "figure.png"), await readFile(path.join(alias, "figure.png")));
    await rm(alias, { recursive: true });
    try {
      await symlink(second, alias, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EACCES", "EPERM"].includes(error?.code)) {
        t.skip(`directory symlink privilege unavailable: ${error.code}`);
        return;
      }
      throw error;
    }
    await assert.rejects(
      approveContent({ workspace: run.workspace }),
      /Visual asset path must not contain symbolic links or junctions/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a run with no verified facts is blocked before formal content approval", async () => {
  const fixture = await makeRunFixture({ claims: evidenceGapClaims() });
  try {
    assert.equal(fixture.run.delivery_status, "evidence_gap");
    await assert.rejects(
      approveContent({ workspace: fixture.run.workspace }),
      /evidence_gap cannot receive content_approved/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("source registry rejects duplicate normalized URLs instead of inflating source count", () => {
  const sources = baseSources();
  sources.sources.push({
    ...sources.sources[0],
    source_id: "src_duplicate",
    url_or_file: "https://www.sse.com.cn/report/annual-2025.pdf?utm_campaign=duplicate",
  });
  assert.throws(() => validateSourceRegistry(sources), /Duplicate normalized source resource/u);
});

test("claim ledger keeps top-1 and top-5 separate and rejects two values for the same metric key", () => {
  const sourceValidation = validateSourceRegistry(baseSources());
  const claims = baseClaims();
  claims.claims.push({
    ...claims.claims[0],
    claim_id: "claim_wrong_72",
    claim_text: "2025年第一大客户收入占比约72%",
    value: 72,
  });
  assert.throws(
    () => validateClaimLedger(claims, sourceValidation.byId),
    /Duplicate claim metric key: 测试公司 \| FY2025 \| customer_concentration \| top_1/u,
  );
});

test("secondary-only support cannot approve a critical verified fact", () => {
  const sources = baseSources();
  sources.sources.push({
    ...sources.sources[1],
    source_id: "src_research",
    title: "独立研究报告",
    publisher: "测试研究机构",
    url_or_file: "https://research.example.com/company-review",
    source_class: "secondary_research",
  });
  const sourceValidation = validateSourceRegistry(sources);
  const claims = baseClaims();
  claims.claims[0].source_ids = ["src_media", "src_research"];
  claims.claims[0].locators = [
    { source_id: "src_media", locator: "正文第3段" },
    { source_id: "src_research", locator: "第8页" },
  ];
  claims.claims[0].status = "verified_secondary";
  assert.throws(
    () => validateClaimLedger(claims, sourceValidation.byId),
    /requires a primary source/u,
  );
});

test("an ordinary verified fact cannot pass without a source and locator", () => {
  const sourceValidation = validateSourceRegistry(baseSources());
  const claims = baseClaims();
  claims.claims[0] = {
    ...claims.claims[0],
    critical: false,
    source_ids: [],
    locators: [],
    status: "verified_secondary",
  };
  delete claims.claims[0].value;
  delete claims.claims[0].unit;
  assert.throws(
    () => validateClaimLedger(claims, sourceValidation.byId),
    /requires at least one source and locator/u,
  );
});

test("verified_secondary requires two distinct secondary sources with locators", () => {
  const sourceValidation = validateSourceRegistry(baseSources());
  const claims = baseClaims();
  claims.claims[0] = {
    ...claims.claims[0],
    critical: false,
    source_ids: ["src_media"],
    locators: [{ source_id: "src_media", locator: "正文第3段" }],
    status: "verified_secondary",
  };
  delete claims.claims[0].value;
  delete claims.claims[0].unit;
  assert.throws(
    () => validateClaimLedger(claims, sourceValidation.byId),
    /requires two distinct secondary sources with locators/u,
  );
});

test("verified_secondary accepts two independently located secondary sources", () => {
  const sources = baseSources();
  sources.sources.push({
    ...sources.sources[1],
    source_id: "src_research",
    title: "独立研究报告",
    publisher: "测试研究机构",
    url_or_file: "https://research.example.com/company-review",
    source_class: "secondary_research",
  });
  const sourceValidation = validateSourceRegistry(sources);
  const claims = baseClaims();
  claims.claims[0] = {
    ...claims.claims[0],
    critical: false,
    source_ids: ["src_media", "src_research"],
    locators: [
      { source_id: "src_media", locator: "正文第3段" },
      { source_id: "src_research", locator: "第8页" },
    ],
    status: "verified_secondary",
  };
  delete claims.claims[0].value;
  delete claims.claims[0].unit;
  const validation = validateClaimLedger(claims, sourceValidation.byId);
  assert.equal(validation.deliveryStatus, "verified_partial");
  assert.equal(validation.statistics.verified_fact_count, 2);
});

test("degraded and excluded claims produce partial delivery instead of blocking the report", () => {
  const sourceValidation = validateSourceRegistry(baseSources());
  const claims = baseClaims();
  claims.claims[0] = {
    ...claims.claims[0],
    claim_type: "management_claim",
    status: "management_claim",
    source_ids: ["src_media"],
    locators: [],
    delivery_action: "retain_with_disclosure",
    decision_use_disclosure: "仅有公司或二手材料支持，不作为已核验事实使用。",
  };
  claims.claims[2] = {
    ...claims.claims[2],
    delivery_action: "exclude",
    exclusion_reason: "分析缺乏足够证据，不进入正式报告。",
  };
  delete claims.claims[2].decision_use_disclosure;
  const validation = validateClaimLedger(claims, sourceValidation.byId);
  assert.equal(validation.deliveryStatus, "verified_partial");
  assert.deepEqual(validation.degradedClaimIds, ["claim_top1_2025"]);
  assert.deepEqual(validation.excludedClaimIds, ["claim_analysis"]);
});

test("changing the master after initialization invalidates content approval", async () => {
  const fixture = await makeRunFixture();
  try {
    await writeFile(fixture.masterPath, `${fixture.masterText}\n已修改。\n`, "utf8");
    await assert.rejects(
      approveContent({ workspace: fixture.run.workspace }),
      /Frozen master changed/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("a mismatched run marker invalidates the workflow workspace", async () => {
  const fixture = await makeRunFixture();
  try {
    await writeFile(path.join(fixture.run.workspace, ".company-research-report-run"), "wrong-run-id\n", "utf8");
    await assert.rejects(
      approveContent({ workspace: fixture.run.workspace }),
      /Run marker does not match run state/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("changing the content approval receipt after approval blocks finalization", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    await writeFile(approvedRun.content_approval.path, "{}\n", "utf8");
    const artifactPath = path.join(fixture.output, "report.html");
    await writeFile(artifactPath, "<!doctype html><title>test</title>\n", "utf8");
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, { schema_version: 1 });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "html",
        qaPath,
      }),
      /Content approval receipt changed after approval/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("HTML can finalize only after content approval and matching artifact QA", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.html");
    const artifactText = "<!doctype html><html><body>测试报告</body></html>\n";
    await writeFile(artifactPath, artifactText, "utf8");
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "html",
      artifact: { path: artifactPath, sha256: sha256(artifactText) },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
        visual_qa_passed: true,
        print_preview_passed: true,
        internal_links_passed: true,
        browser_console_errors: 0,
        broken_resources: 0,
        overflow_issues: 0,
      },
    });
    const { run } = await finalizeRun({
      workspace: fixture.run.workspace,
      artifactPath,
      format: "html",
      qaPath,
    });
    assert.equal(run.status, "artifact_approved");
    assert.equal(run.delivery_approval.sha256.length, 64);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX finalizes with artifact-bound structural evidence and no visual receipt", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath);
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    });
    const { run, approval } = await finalizeRun({
      workspace: fixture.run.workspace,
      artifactPath,
      format: "docx",
      qaPath,
      documentsPython: TEST_DOCUMENTS_PYTHON,
    });
    assert.equal(run.status, "artifact_approved");
    assert.equal(run.delivery_approval.sha256.length, 64);
    assert.equal(
      approval.structural_validation.schema,
      "company-research.artifact-structural-validation.v1",
    );
    assert.equal(approval.structural_validation.docx.sha256, evidence.artifactSha256);
    assert.equal("authoritative_validation" in approval, false);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX warning diagnostics do not block structural approval", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath, {
      issues: [{ code: "mixed-punctuation", location: "paragraph[1]" }],
    });
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    });
    const { run } = await finalizeRun({
      workspace: fixture.run.workspace,
      artifactPath,
      format: "docx",
      qaPath,
      documentsPython: TEST_DOCUMENTS_PYTHON,
    });
    assert.equal(run.status, "artifact_approved");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX finalizes with validate output and no issues or outline diagnostics", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath, {
      includePageCount: false,
    });
    delete evidence.documents_validation.outputs.issues;
    delete evidence.documents_validation.outputs.outline;
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    });
    const { run } = await finalizeRun({
      workspace: fixture.run.workspace,
      artifactPath,
      format: "docx",
      qaPath,
      documentsPython: TEST_DOCUMENTS_PYTHON,
    });
    assert.equal(run.status, "artifact_approved");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX content equivalence decodes HTML entities from the approved Markdown", async () => {
  const fixture = await makeRunFixture({
    masterText: longChineseNarrative().replace("测试公司研究报告", "AT&amp;T 测试公司研究报告"),
  });
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath);
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    });

    const { run } = await finalizeRun({
      workspace: fixture.run.workspace,
      artifactPath,
      format: "docx",
      qaPath,
      documentsPython: TEST_DOCUMENTS_PYTHON,
    });
    assert.equal(run.status, "artifact_approved");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX exact content comparison preserves case and word boundaries", async () => {
  const fixture = await makeRunFixture({
    masterText: longEnglishNarrative(6_000).replace(
      "Company report",
      "US revenue is notable but is not able to reach 1 000 units",
    ),
  });
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const master = markdownVisibleText(
      await readFile(approvedRun.frozen_inputs.master.path, "utf8"),
    );
    const artifactPath = path.join(fixture.output, "report.docx");
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    async function rejectChangedDocument(name, documentXml) {
      await writeFile(artifactPath, minimalDocx({
        documentXml,
      }));
      const evidenceRoot = path.join(fixture.root, `exact-${name}`);
      await mkdir(evidenceRoot);
      const evidence = await makeDocxStructuralEvidence(evidenceRoot, artifactPath);
      await writeJson(qaPath, {
        schema_version: 1,
        format: "docx",
        artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
        master_sha256: approvedRun.frozen_inputs.master.sha256,
        content_approval_sha256: approvedRun.content_approval.sha256,
        checks: {
          content_equivalence_passed: true,
          citation_integrity_passed: true,
          source_links_passed: true,
        },
        documents_validation: evidence.documents_validation,
      });
      await assert.rejects(
        finalizeRun({
          workspace: fixture.run.workspace,
          artifactPath,
          format: "docx",
          qaPath,
          documentsPython: TEST_DOCUMENTS_PYTHON,
        }),
        /DOCX structural validation failed: .*does not exactly match/u,
      );
    }
    for (const [name, changedText] of [
      ["case", master.replace("US revenue", "us revenue")],
      ["word-boundary", master.replace("not able", "notable")],
      ["number-grouping", master.replace("1 000", "1000")],
    ]) {
      await rejectChangedDocument(
        name,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">${xmlEscape(changedText)}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
      );
    }
    const notableIndex = master.indexOf("notable");
    assert.notEqual(notableIndex, -1);
    await rejectChangedDocument(
      "carriage-return-boundary",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">${xmlEscape(master.slice(0, notableIndex))}not</w:t></w:r><w:r><w:cr/></w:r><w:r><w:t xml:space="preserve">able${xmlEscape(master.slice(notableIndex + "notable".length))}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX rejects caller-fabricated QA for an artifact unrelated to the approved master", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, minimalDocx());
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath);
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    });

    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /DOCX structural validation failed: .*approved Markdown/u,
    );

    const master = markdownVisibleText(
      await readFile(approvedRun.frozen_inputs.master.path, "utf8"),
    );
    await writeFile(artifactPath, minimalDocx({
      documentXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>未批准的恶意前言</w:t></w:r><w:r><w:t xml:space="preserve">${xmlEscape(master)}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
    }));
    const extraContentEvidenceRoot = path.join(fixture.root, "extra-content");
    await mkdir(extraContentEvidenceRoot);
    const extraContentEvidence = await makeDocxStructuralEvidence(
      extraContentEvidenceRoot,
      artifactPath,
    );
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: extraContentEvidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: extraContentEvidence.documents_validation,
    });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /DOCX structural validation failed: .*does not exactly match/u,
    );

    await writeFile(artifactPath, minimalDocx({
      documentXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">${xmlEscape(master.replace("行业需求、公司产品路线", "行业需求公司产品路线"))}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
    }));
    const punctuationEvidenceRoot = path.join(fixture.root, "punctuation-change");
    await mkdir(punctuationEvidenceRoot);
    const punctuationEvidence = await makeDocxStructuralEvidence(
      punctuationEvidenceRoot,
      artifactPath,
    );
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: punctuationEvidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: punctuationEvidence.documents_validation,
    });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /DOCX structural validation failed: .*does not exactly match/u,
    );

    await writeFile(artifactPath, minimalDocx({
      documentXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">${xmlEscape(master)}</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
      stylesXml: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:color w:val="FFFFFF"/><w:sz w:val="2"/></w:rPr></w:style></w:styles>',
    }));
    const hiddenContentEvidenceRoot = path.join(fixture.root, "hidden-content");
    await mkdir(hiddenContentEvidenceRoot);
    const hiddenContentEvidence = await makeDocxStructuralEvidence(
      hiddenContentEvidenceRoot,
      artifactPath,
    );
    await writeJson(qaPath, {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: hiddenContentEvidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: hiddenContentEvidence.documents_validation,
    });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /DOCX structural validation failed: .*hidden or unreadable text/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX rejects unapproved visible header or footer text", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const master = markdownVisibleText(
      await readFile(approvedRun.frozen_inputs.master.path, "utf8"),
    );
    const artifactPath = path.join(fixture.output, "report.docx");
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    const headerCases = [
      ["punctuation", '<w:p><w:r><w:t>—</w:t></w:r></w:p>'],
      ["drawing", '<w:p><w:r><w:drawing/></w:r></w:p>'],
    ];
    for (const [name, headerContent] of headerCases) {
      await writeFile(artifactPath, minimalDocx({
        documentXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t xml:space="preserve">${xmlEscape(master)}</w:t></w:r></w:p><w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/></w:sectPr></w:body></w:document>`,
        extraEntries: [
          ["word/_rels/document.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/></Relationships>'],
          ["word/header1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${headerContent}</w:hdr>`],
        ],
      }));
      const evidenceRoot = path.join(fixture.root, `header-${name}`);
      await mkdir(evidenceRoot);
      const evidence = await makeDocxStructuralEvidence(evidenceRoot, artifactPath);
      await writeJson(qaPath, {
        schema_version: 1,
        format: "docx",
        artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
        master_sha256: approvedRun.frozen_inputs.master.sha256,
        content_approval_sha256: approvedRun.content_approval.sha256,
        checks: {
          content_equivalence_passed: true,
          citation_integrity_passed: true,
          source_links_passed: true,
        },
        documents_validation: evidence.documents_validation,
      });

      await assert.rejects(
        finalizeRun({
          workspace: fixture.run.workspace,
          artifactPath,
          format: "docx",
          qaPath,
          documentsPython: TEST_DOCUMENTS_PYTHON,
        }),
        /DOCX structural validation failed: .*header or footer/u,
      );
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("DOCX rejects invalid packages, stale evidence, and invalid managed Python", async () => {
  const fixture = await makeRunFixture();
  try {
    const { run: approvedRun } = await approveContent({ workspace: fixture.run.workspace });
    const artifactPath = path.join(fixture.output, "report.docx");
    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    const evidence = await makeDocxStructuralEvidence(fixture.root, artifactPath);
    const qaPath = path.join(fixture.root, "artifact-qa.json");
    const baseQa = {
      schema_version: 1,
      format: "docx",
      artifact: { path: artifactPath, sha256: evidence.artifactSha256 },
      master_sha256: approvedRun.frozen_inputs.master.sha256,
      content_approval_sha256: approvedRun.content_approval.sha256,
      checks: {
        content_equivalence_passed: true,
        citation_integrity_passed: true,
        source_links_passed: true,
      },
      documents_validation: evidence.documents_validation,
    };

    async function rejectInvalidPackage(bytes, evidenceName) {
      await writeFile(artifactPath, bytes);
      const evidenceRoot = path.join(fixture.root, evidenceName);
      await mkdir(evidenceRoot);
      const invalidEvidence = await makeDocxStructuralEvidence(evidenceRoot, artifactPath);
      await writeJson(qaPath, {
        ...baseQa,
        artifact: { path: artifactPath, sha256: invalidEvidence.artifactSha256 },
        documents_validation: invalidEvidence.documents_validation,
      });
      await assert.rejects(
        finalizeRun({
          workspace: fixture.run.workspace,
          artifactPath,
          format: "docx",
          qaPath,
          documentsPython: TEST_DOCUMENTS_PYTHON,
        }),
        /(?:valid DOCX package|DOCX structural validation failed)/u,
      );
    }

    const corruptLocalHeader = minimalDocx();
    corruptLocalHeader.writeUInt32LE(0, 0);
    await rejectInvalidPackage(corruptLocalHeader, "corrupt-local-header");

    const nonexistentLocalEntry = minimalDocx();
    const endOffset = nonexistentLocalEntry.length - 22;
    const centralOffset = nonexistentLocalEntry.readUInt32LE(endOffset + 16);
    nonexistentLocalEntry.writeUInt32LE(centralOffset, centralOffset + 42);
    await rejectInvalidPackage(nonexistentLocalEntry, "nonexistent-local-entry");

    await rejectInvalidPackage(
      minimalDocx({ documentXml: "<w:document><w:body></w:document>" }),
      "invalid-document-xml",
    );
    const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const validRoot = `<w:document xmlns:w="${wordNamespace}"><w:body/></w:document>`;
    for (const [name, documentXml] of [
      ["multi-root-document-xml", `${validRoot}${validRoot}`],
      [
        "illegal-entity-document-xml",
        `<w:document xmlns:w="${wordNamespace}"><w:body><w:p>&illegal;</w:p></w:body></w:document>`,
      ],
      [
        "external-entity-document-xml",
        `<!DOCTYPE w:document [<!ENTITY xxe SYSTEM "https://example.invalid/evidence">]><w:document xmlns:w="${wordNamespace}"><w:body><w:p>&xxe;</w:p></w:body></w:document>`,
      ],
      [
        "duplicate-attribute-document-xml",
        `<w:document xmlns:w="${wordNamespace}" w:rsidR="1" w:rsidR="2"><w:body/></w:document>`,
      ],
    ]) {
      await rejectInvalidPackage(minimalDocx({ documentXml }), name);
    }

    await writeFile(artifactPath, "not a docx package", "utf8");
    const invalidHash = sha256(await readFile(artifactPath));
    await writeJson(qaPath, {
      ...baseQa,
      artifact: { path: artifactPath, sha256: invalidHash },
      documents_validation: { ...baseQa.documents_validation, source_sha256: invalidHash },
    });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /valid DOCX package/u,
    );

    await writeFile(artifactPath, await approvedMasterDocx(approvedRun));
    await writeJson(qaPath, {
      ...baseQa,
      documents_validation: {
        ...baseQa.documents_validation,
        source_sha256: "0".repeat(64),
      },
    });
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: TEST_DOCUMENTS_PYTHON,
      }),
      /documents_validation source hash does not match/u,
    );

    await writeJson(qaPath, baseQa);
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: "python",
      }),
      /Managed Documents Python must be an absolute path/u,
    );
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: path.join(fixture.root, "missing-python"),
      }),
      /Managed Documents Python does not exist/u,
    );
    await assert.rejects(
      finalizeRun({
        workspace: fixture.run.workspace,
        artifactPath,
        format: "docx",
        qaPath,
        documentsPython: artifactPath,
      }),
      /DOCX structural validation failed/u,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("materialized CLI init emits an awaiting_content_approval run", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "company-research-cli-test-"));
  try {
    const output = path.join(root, "output");
    await mkdir(output);
    const masterPath = path.join(root, "report.evidence.md");
    const claimsPath = path.join(root, "claims.json");
    const sourcesPath = path.join(root, "sources.json");
    await writeFile(masterPath, "# CLI test\n", "utf8");
    await writeJson(claimsPath, baseClaims());
    await writeJson(sourcesPath, baseSources());
    const { stdout } = await execFileAsync(process.execPath, [
      WORKFLOW,
      "init",
      "--master", masterPath,
      "--claims", claimsPath,
      "--sources", sourcesPath,
      "--output-dir", output,
      "--workspace-root", root,
    ]);
    const run = JSON.parse(stdout);
    assert.equal(run.status, "awaiting_content_approval");
    assert.equal("report_depth" in run, false);
    assert.equal(run.source_quality.unique_resource_count, 2);
    assert.equal(run.source_quality.critical_primary_coverage_rate, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI rejects the retired report-depth route", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [WORKFLOW, "init", "--report-depth", "deep"]),
    /--report-depth is retired/u,
  );
});

test("runtime contract delegates Word materialization to documents with structural approval and optional visual diagnostics", async () => {
  const files = await Promise.all([
    readFile(path.join(SKILL_ROOT, "SKILL.md"), "utf8"),
    readFile(path.join(SKILL_ROOT, "assets", "delivery-profile.yaml"), "utf8"),
    readFile(path.join(SKILL_ROOT, "references", "word_delivery_format.md"), "utf8"),
    readFile(path.join(SKILL_ROOT, "catalyst-skill.toml"), "utf8"),
  ]);
  const contract = files.join("\n");
  assert.match(contract, /format:\s*docx/u);
  assert.match(contract, /private_skills\.materialize/u);
  assert.match(contract, /`documents` Skill/u);
  assert.match(contract, /assets\/docx-profile\.yaml/u);
  assert.match(contract, /冻结(?:为|的)?(?:普通 )?Markdown/u);
  assert.match(contract, /冻结 Markdown.*DOCX 可见文本/u);
  assert.match(contract, /company-research\.artifact-structural-validation\.v1/u);
  assert.match(contract, /full_page_visual_qa_required:\s*false/u);
  assert.doesNotMatch(contract, /render_evidence|documentsOfficecli|--documents-officecli|authoritative_render/iu);
  assert.doesNotMatch(contract, /documents-runtime\.mjs|documents_adapter\.py|apply-word-profile\.mjs|verify-word-format\.mjs/iu);
});
