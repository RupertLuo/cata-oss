// Boundary: Skill runtime deterministic HTML builder; validates and renders supplied case-report data without professional judgment.
import { createHash } from "node:crypto";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RATINGS = new Set(["强可比", "弱可比", "仅背景参考", "排除"]);
const COMPLETENESS = new Set(["完整清单", "尽力检索", "用户材料内清单", "局部样本"]);
const REQUIRED_SECTIONS = [
  "report-header",
  "executive-summary",
  "research-scope",
  "case-overview",
  "case-details",
  "project-implications",
  "source-ledger",
  "completeness-boundary",
];

function fail(message) {
  throw new Error(message);
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

function text(value, label, { optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === "")) return "";
  if (typeof value !== "string" || value.trim() === "") fail(`${label} must be a non-empty string`);
  return value.trim();
}

function textArray(value, label, { minimum = 1 } = {}) {
  if (!Array.isArray(value) || value.length < minimum) fail(`${label} must contain at least ${minimum} item(s)`);
  return value.map((item, index) => text(item, `${label}[${index}]`));
}

function safeId(value, label) {
  const normalized = text(value, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(normalized)) {
    fail(`${label} must use letters, numbers, dot, underscore, colon, or hyphen`);
  }
  return normalized;
}

function optionalMap(value, label) {
  if (value === undefined || value === null) return {};
  const input = object(value, label);
  return Object.fromEntries(Object.entries(input).map(([key, item]) => [text(key, `${label} key`), text(item, `${label}.${key}`)]));
}

export function validateReport(raw) {
  const input = object(raw, "report");
  if (input.schema_version !== 1) fail("schema_version must equal 1");
  const mode = text(input.mode, "mode");
  if (mode !== "quick" && mode !== "formal") fail("mode must be quick or formal");
  const scopeInput = object(input.scope, "scope");
  const completeness = text(scopeInput.completeness, "scope.completeness");
  if (!COMPLETENESS.has(completeness)) fail("scope.completeness is not an allowed completeness label");

  const sourcesInput = Array.isArray(input.sources) ? input.sources : fail("sources must be an array");
  const sourceIds = new Set();
  const sources = sourcesInput.map((entry, index) => {
    const source = object(entry, `sources[${index}]`);
    const sourceId = safeId(source.source_id, `sources[${index}].source_id`);
    if (sourceIds.has(sourceId)) fail(`duplicate source_id: ${sourceId}`);
    sourceIds.add(sourceId);
    return {
      source_id: sourceId,
      type: text(source.type, `sources[${index}].type`),
      title: text(source.title, `sources[${index}].title`),
      subject: text(source.subject, `sources[${index}].subject`),
      date: text(source.date, `sources[${index}].date`),
      url_or_file: text(source.url_or_file, `sources[${index}].url_or_file`),
      retrieved_at: text(source.retrieved_at, `sources[${index}].retrieved_at`),
      supports: text(source.supports, `sources[${index}].supports`),
      notes: text(source.notes, `sources[${index}].notes`, { optional: true }),
    };
  });
  if (sources.length === 0) fail("sources must contain at least one source");

  if (!Array.isArray(input.cases)) fail("cases must be an array");
  const minimumCases = mode === "formal" ? 10 : 4;
  if (input.cases.length < minimumCases) fail(`${mode} mode requires at least ${minimumCases} verified cases`);
  const caseIds = new Set();
  const cases = input.cases.map((entry, index) => {
    const item = object(entry, `cases[${index}]`);
    const id = safeId(item.id, `cases[${index}].id`);
    if (caseIds.has(id)) fail(`duplicate case id: ${id}`);
    caseIds.add(id);
    const rating = text(item.rating, `cases[${index}].rating`);
    if (!RATINGS.has(rating)) fail(`cases[${index}].rating is not allowed`);
    const references = textArray(item.source_ids, `cases[${index}].source_ids`);
    for (const sourceId of references) {
      if (!sourceIds.has(sourceId)) fail(`case ${id} references unknown source_id ${sourceId}`);
    }
    return {
      id,
      name: text(item.name, `cases[${index}].name`),
      security_code: text(item.security_code, `cases[${index}].security_code`, { optional: true }),
      market: text(item.market, `cases[${index}].market`, { optional: true }),
      case_family: text(item.case_family, `cases[${index}].case_family`),
      key_dates: text(item.key_dates, `cases[${index}].key_dates`),
      status: text(item.status, `cases[${index}].status`),
      rating,
      comparability: text(item.comparability, `cases[${index}].comparability`),
      differences: text(item.differences, `cases[${index}].differences`),
      evidence_note: text(item.evidence_note, `cases[${index}].evidence_note`),
      project_implication: text(item.project_implication, `cases[${index}].project_implication`),
      source_ids: references,
      additional_fields: optionalMap(item.additional_fields, `cases[${index}].additional_fields`),
    };
  });

  return {
    schema_version: 1,
    title: text(input.title, "title"),
    subject: text(input.subject, "subject"),
    as_of: text(input.as_of, "as_of"),
    mode,
    executive_summary: textArray(input.executive_summary, "executive_summary"),
    scope: {
      question: text(scopeInput.question, "scope.question"),
      date_range: text(scopeInput.date_range, "scope.date_range"),
      sources_covered: textArray(scopeInput.sources_covered, "scope.sources_covered"),
      keywords: textArray(scopeInput.keywords, "scope.keywords"),
      exclusions: textArray(scopeInput.exclusions, "scope.exclusions", { minimum: 0 }),
      completeness,
      limitations: textArray(scopeInput.limitations, "scope.limitations"),
    },
    cases,
    implications: textArray(input.implications, "implications"),
    sources,
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function list(items) {
  return `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`;
}

function ratingClass(rating) {
  return ({
    "强可比": "rating-strong",
    "弱可比": "rating-weak",
    "仅背景参考": "rating-context",
    "排除": "rating-excluded",
  })[rating];
}

function sourceAnchor(sourceId) {
  return `source-${sourceId}`;
}

function sourceChips(sourceIds) {
  return `<div class="source-chips">${sourceIds.map((sourceId) => (
    `<a class="source-chip" href="#${escapeHtml(sourceAnchor(sourceId))}">${escapeHtml(sourceId)}</a>`
  )).join("")}</div>`;
}

function externalOrFile(value) {
  if (/^https?:\/\//iu.test(value)) {
    return `<a href="${escapeHtml(value)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`;
  }
  return `<code>${escapeHtml(value)}</code>`;
}

function field(label, value, wide = false) {
  return `<div class="case-field${wide ? " case-field-wide" : ""}"><span class="field-label">${escapeHtml(label)}</span><div>${escapeHtml(value)}</div></div>`;
}

function renderBody(report) {
  const counts = Object.fromEntries([...RATINGS].map((rating) => [rating, report.cases.filter((item) => item.rating === rating).length]));
  const scope = report.scope;
  const overviewRows = report.cases.map((item) => `
    <tr>
      <td><a href="#${escapeHtml(item.id)}">${escapeHtml(item.name)}</a></td>
      <td>${escapeHtml(item.security_code || "不适用")}</td>
      <td>${escapeHtml(item.market || "不适用")}</td>
      <td>${escapeHtml(item.case_family)}</td>
      <td>${escapeHtml(item.key_dates)}</td>
      <td>${escapeHtml(item.status)}</td>
      <td><span class="rating ${ratingClass(item.rating)}">${escapeHtml(item.rating)}</span></td>
      <td>${sourceChips(item.source_ids)}</td>
    </tr>`).join("");

  const caseCards = report.cases.map((item) => {
    const additional = Object.entries(item.additional_fields).map(([label, value]) => field(label, value)).join("");
    return `
      <article class="case-card" id="${escapeHtml(item.id)}">
        <div class="case-card-header">
          <div><h3>${escapeHtml(item.name)}</h3><div class="case-card-meta">${escapeHtml([item.security_code, item.market, item.case_family].filter(Boolean).join(" · "))}</div></div>
          <span class="rating ${ratingClass(item.rating)}">${escapeHtml(item.rating)}</span>
        </div>
        <div class="case-card-body">
          ${field("关键日期", item.key_dates)}
          ${field("当前或最终状态", item.status)}
          ${field("可比点", item.comparability, true)}
          ${field("差异点和局限", item.differences, true)}
          ${field("证据摘录或转述", item.evidence_note, true)}
          ${field("当前项目启示", item.project_implication, true)}
          ${additional}
          <div class="case-field case-field-wide"><span class="field-label">来源</span>${sourceChips(item.source_ids)}</div>
        </div>
      </article>`;
  }).join("");

  const sourceRows = report.sources.map((source) => `
    <tr id="${escapeHtml(sourceAnchor(source.source_id))}">
      <td><code>${escapeHtml(source.source_id)}</code></td>
      <td>${escapeHtml(source.type)}</td>
      <td>${escapeHtml(source.title)}</td>
      <td>${escapeHtml(source.subject)}</td>
      <td>${escapeHtml(source.date)}</td>
      <td>${externalOrFile(source.url_or_file)}</td>
      <td>${escapeHtml(source.retrieved_at)}</td>
      <td>${escapeHtml(source.supports)}</td>
      <td>${escapeHtml(source.notes || "—")}</td>
    </tr>`).join("");

  return `<div class="report-shell" data-case-report="1">
    <header class="report-header" id="report-header">
      <p class="eyebrow">可比案例研究</p>
      <h1>${escapeHtml(report.title)}</h1>
      <div class="report-meta"><span>研究主题：${escapeHtml(report.subject)}</span><span>数据时点：${escapeHtml(report.as_of)}</span><span>模式：${report.mode === "formal" ? "正式" : "快速"}</span><span>完整性：${escapeHtml(scope.completeness)}</span></div>
    </header>
    <main>
      <section id="executive-summary"><h2>结论摘要</h2>${list(report.executive_summary)}
        <div class="metric-grid">
          <div class="metric"><span class="metric-value">${report.cases.length}</span><span class="metric-label">已核验案例</span></div>
          <div class="metric"><span class="metric-value">${counts["强可比"]}</span><span class="metric-label">强可比</span></div>
          <div class="metric"><span class="metric-value">${counts["弱可比"]}</span><span class="metric-label">弱可比</span></div>
          <div class="metric"><span class="metric-value">${report.sources.length}</span><span class="metric-label">登记来源</span></div>
        </div>
      </section>
      <section id="research-scope"><h2>检索口径</h2><div class="scope-grid">
        <div class="scope-item"><span class="scope-label">专业问题</span>${escapeHtml(scope.question)}</div>
        <div class="scope-item"><span class="scope-label">时间范围</span>${escapeHtml(scope.date_range)}</div>
        <div class="scope-item"><span class="scope-label">覆盖来源</span>${list(scope.sources_covered)}</div>
        <div class="scope-item"><span class="scope-label">关键词</span>${list(scope.keywords)}</div>
        <div class="scope-item"><span class="scope-label">排除项</span>${scope.exclusions.length ? list(scope.exclusions) : "无"}</div>
        <div class="scope-item"><span class="scope-label">完整性口径</span>${escapeHtml(scope.completeness)}</div>
      </div></section>
      <section id="case-overview"><h2>案例概览</h2><div class="table-wrap"><table><thead><tr><th>案例</th><th>代码/编号</th><th>市场</th><th>案例族</th><th>关键日期</th><th>状态</th><th>评级</th><th>来源</th></tr></thead><tbody>${overviewRows}</tbody></table></div></section>
      <section id="case-details"><h2>案例明细</h2><div class="case-list">${caseCards}</div></section>
      <section id="project-implications"><h2>当前项目启示</h2>${list(report.implications)}</section>
      <section id="source-ledger"><h2>来源台账</h2><div class="table-wrap"><table><thead><tr><th>source_id</th><th>类型</th><th>标题</th><th>主体</th><th>材料日期</th><th>URL/文件</th><th>原检索日期</th><th>支撑事实</th><th>备注</th></tr></thead><tbody>${sourceRows}</tbody></table></div></section>
      <section class="boundary" id="completeness-boundary"><h2>检索边界与限制</h2><p><strong>完整性口径：</strong>${escapeHtml(scope.completeness)}</p>${list(scope.limitations)}</section>
    </main>
    <p class="footer-note">本报告由已核验案例数据确定性生成；结论应结合列示的数据时点、来源和适用边界使用。</p>
  </div>`;
}

export function buildHtmlDocument(report, template) {
  const marker = "<!--SKILL_REPORT_CONTENT-->";
  if (template.split(marker).length !== 2) fail("HTML template must contain exactly one report content marker");
  if (!template.includes("{{DOCUMENT_TITLE}}")) fail("HTML template is missing the document title marker");
  const html = template
    .replaceAll("{{DOCUMENT_TITLE}}", escapeHtml(report.title))
    .replace(marker, renderBody(report));
  for (const section of REQUIRED_SECTIONS) {
    if (!html.includes(`id="${section}"`)) fail(`generated HTML is missing required section ${section}`);
  }
  if (html.includes("{{DOCUMENT_TITLE}}") || html.includes(marker)) fail("generated HTML contains unresolved template markers");
  if (/<script\b/iu.test(html)) fail("generated HTML must not contain scripts");
  return html;
}

async function regularFile(filePath, label) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) fail(`${label} must be a regular file: ${filePath}`);
}

async function regularDirectory(directoryPath, label) {
  const info = await stat(directoryPath).catch(() => null);
  if (!info?.isDirectory()) fail(`${label} must be an existing directory: ${directoryPath}`);
}

export async function buildReport({ inputPath, outputPath, templatePath = new URL("../assets/html-template.html", import.meta.url) }) {
  const absoluteInput = path.resolve(inputPath);
  const absoluteOutput = path.resolve(outputPath);
  if (path.extname(absoluteInput).toLowerCase() !== ".json") fail("input must be a .json file");
  if (path.extname(absoluteOutput).toLowerCase() !== ".html") fail("output must be a .html file");
  await regularFile(absoluteInput, "input");
  await regularDirectory(path.dirname(absoluteOutput), "output parent");
  const [rawJson, template] = await Promise.all([
    readFile(absoluteInput, "utf8"),
    readFile(templatePath, "utf8"),
  ]);
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    fail(`input is not valid JSON: ${error.message}`);
  }
  const report = validateReport(parsed);
  const html = buildHtmlDocument(report, template);
  const temporary = path.join(path.dirname(absoluteOutput), `.${path.basename(absoluteOutput)}.${process.pid}.tmp`);
  try {
    await writeFile(temporary, html, { encoding: "utf8", flag: "wx" });
    await rename(temporary, absoluteOutput);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  const bytes = Buffer.byteLength(html, "utf8");
  const sha256 = createHash("sha256").update(html).digest("hex");
  return { artifact: "case-report-html", path: absoluteOutput, sha256, bytes, case_count: report.cases.length, source_count: report.sources.length };
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== "--input" && flag !== "--output") || !value) {
      fail("Usage: build-html.mjs --input case-report.json --output report.html");
    }
    values[flag.slice(2)] = value;
  }
  if (!values.input || !values.output || Object.keys(values).length !== 2) {
    fail("Usage: build-html.mjs --input case-report.json --output report.html");
  }
  return values;
}

const executedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (executedDirectly) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const result = await buildReport({ inputPath: args.input, outputPath: args.output });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
