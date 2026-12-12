// Boundary: Skill-owned deterministic tests for company-research analysis instructions; no research judgment, model orchestration, or runtime implementation.

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const SKILL_ROOT = path.resolve(import.meta.dirname, "..");

async function read(relativePath) {
  return readFile(path.join(SKILL_ROOT, relativePath), "utf8");
}

async function listTextFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listTextFiles(absolutePath));
    } else if (/\.(?:html|md|mjs|toml|ya?ml)$/u.test(entry.name)) {
      files.push(absolutePath);
    }
  }
  return files;
}

test("analysis hierarchy requires one core investment view and explicit falsification", async () => {
  const [skill, workflow, depth, structure] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
  ]);
  const combined = [skill, workflow, depth, structure].join("\n");
  for (const requiredTerm of [
    "核心投资观点",
    "核心矛盾",
    "决定性变量",
    "最强支持",
    "最强反方",
    "thesis breakpoint",
  ]) {
    assert.match(combined, new RegExp(requiredTerm, "u"));
  }
  assert.match(workflow, /1 项可证伪的核心投资观点统领 2–4 项支撑判断/u);
  assert.match(depth, /增强、削弱还是限制核心投资观点/u);
});

test("competition language and analysis remain dynamic and consistent", async () => {
  const [skill, workflow, depth, structure] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
  ]);
  const combined = [skill, workflow, depth, structure].join("\n");
  assert.match(combined, /当前竞争焦点/u);
  assert.match(combined, /下一阶段竞争焦点/u);
  assert.match(combined, /对手可能反应/u);
  assert.match(combined, /最强替代解释/u);
});

test("industry interpretation layer connects market mechanics back to the company", async () => {
  const [skill, workflow, depth, structure, metadata] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
    read("agents/openai.yaml"),
  ]);
  const combined = [skill, workflow, depth, structure, metadata].join("\n");
  for (const requiredTerm of [
    "决策相关行业背景",
    "TAM/SAM/SOM",
    "产业链与利润池",
    "商业化生命周期",
    "产品/服务稀缺性与领先性",
    "公司映射",
    "未来 3–5 年",
    "行业演进",
    "公司发展",
    "领先",
    "同步",
    "滞后",
    "错配",
  ]) {
    assert.match(combined, new RegExp(requiredTerm, "u"));
  }
  assert.match(depth, /稀缺性不等于领先性，领先性不等于商业成功/u);
  assert.match(depth, /对核心投资观点的净影响/u);
  assert.match(structure, /谁在争夺哪类客户/u);
  assert.match(skill, /不得用行业平均值补造公司数据/u);
  assert.match(structure, /行业演进—公司发展/u);
  assert.match(depth, /产品路线、客户验证、商业化、产能、财务和资本投入/u);
});

test("formal reports require long-form narrative prose instead of bullet-led outlines", async () => {
  const [skill, workflow, depth, structure, approval] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
    read("references/content_approval_contract.md"),
  ]);
  const combined = [skill, workflow, depth, structure, approval].join("\n");
  assert.match(combined, /10,000 个汉字/u);
  assert.match(combined, /6,000 words/u);
  assert.match(combined, /bullet 正文占比不得超过 20%/u);
  assert.match(structure, /判断—证据—机制—反证\/限制—投资含义/u);
  assert.match(approval, /净正文篇幅.*bullet 正文占比/u);
  assert.doesNotMatch(combined, /quick_scan|--report-depth|快速扫描|标准\/深度|标准或深度/u);
});

test("one institutional standard requires differentiated judgment and a fixed critique loop", async () => {
  const [skill, workflow, depth, structure, approval, metadata] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
    read("references/content_approval_contract.md"),
    read("agents/openai.yaml"),
  ]);
  const combined = [skill, workflow, depth, structure, approval, metadata].join("\n");
  for (const requiredTerm of [
    "单一机构级标准",
    "variant perception",
    "市场共识",
    "thesis breakpoint",
    "Bull/Base/Bear",
    "可观察指标",
    "critic",
    "纠偏修订",
    "跨章节一致性",
  ]) {
    assert.match(combined, new RegExp(requiredTerm, "u"));
  }
  assert.match(combined, /资料缺口清单/u);
  assert.match(approval, /evidence_gap.*不得取得 `content_approved`/u);
  assert.doesNotMatch(combined, /报告深度|深度路由/u);
});

test("private management and listed governance branches stay distinct", async () => {
  const [skill, workflow, depth, structure, sources, metadata] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/report_structure_and_quality.md"),
    read("references/source_and_evidence_rules.md"),
    read("agents/openai.yaml"),
  ]);
  const combined = [skill, workflow, depth, structure, sources].join("\n");
  assert.match(combined, /相关履历—对应能力—关键决策—可核验结果—失败\/替代解释—当前影响—待验证事项/u);
  assert.match(combined, /不得从履历直接推断性格、动机或必然成功/u);
  for (const regulatoryTerm of [
    "行政处罚",
    "行政监管措施",
    "交易所纪律处分",
    "自律监管措施",
    "立案调查",
    "问询函/关注函及回复",
  ]) {
    assert.match(combined, new RegExp(regulatoryTerm, "u"));
  }
  assert.match(combined, /问询、关注或调查本身不等于处罚或已认定违法/u);
  assert.match(metadata, /非上市公司重点核验管理层能力与执行记录/u);
  assert.match(metadata, /上市公司重点检查治理、监管处罚、内部控制和信息披露缺陷/u);
});

test("retired wording is absent from the complete Skill package", async () => {
  const forbiddenTerms = [
    ["主", "裁决"].join(""),
    ["当前竞争", "战场"].join(""),
    ["下一阶段", "战场"].join(""),
  ];
  const files = await listTextFiles(SKILL_ROOT);
  for (const file of files) {
    const content = await readFile(file, "utf8");
    for (const forbiddenTerm of forbiddenTerms) {
      assert.equal(content.includes(forbiddenTerm), false, `${path.relative(SKILL_ROOT, file)} contains retired wording`);
    }
  }
});

test("manifest advances to 3.2.2 while retaining the optional HTML template contract", async () => {
  const [manifest, profile, template, wordProfile] = await Promise.all([
    read("catalyst-skill.toml"),
    read("assets/html-profile.yaml"),
    read("templates/report.html"),
    read("assets/docx-profile.yaml"),
  ]);
  assert.match(manifest, /version = "3\.2\.2"/u);
  assert.match(manifest, /"templates\/report\.html"/u);
  assert.match(manifest, /"references\/content_approval_contract\.md"/u);
  assert.match(manifest, /"references\/word_delivery_format\.md"/u);
  assert.match(manifest, /"assets\/documents-profile\.json"/u);
  assert.match(profile, /deep-navy-structure/u);
  assert.match(template, /--navy:\s*#0f2b4c/iu);
  assert.match(wordProfile, /max_columns:\s*6/u);
});

test("client-facing prose uses natural investment language and preserves selective bold judgment in Word", async () => {
  const [skill, workflow, structure, word, profile, compiledProfile, fixture, metadata] = await Promise.all([
    read("SKILL.md"),
    read("scripts/workflow.mjs"),
    read("references/report_structure_and_quality.md"),
    read("references/word_delivery_format.md"),
    read("assets/docx-profile.yaml"),
    read("assets/documents-profile.json"),
    read("examples/format-fixture.md"),
    read("agents/openai.yaml"),
  ]);
  const contract = [skill, structure, word, metadata].join("\n");
  for (const naturalTerm of [
    "与市场共识的差异",
    "核心观点失效条件",
    "乐观/基准/悲观情景",
    "历史表现、未来预期与情景",
    "后续验证重点",
  ]) {
    assert.match(contract, new RegExp(naturalTerm, "u"));
  }
  for (const workflowPattern of [
    "/经营驱动树/gu",
    "/历史[—-]预测桥/gu",
    "/收入驱动桥/gu",
    "/验证框架/gu",
  ]) {
    assert.equal(workflow.includes(workflowPattern), true, `${workflowPattern} must be blocked deterministically`);
  }
  assert.match(contract, /Markdown `\*\*\.\.\.\*\*`/u);
  assert.match(contract, /黑色加粗/u);
  assert.match(contract, /每段最多一处/u);
  assert.match(profile, /CompanyResearchKeyJudgment/u);
  assert.match(profile, /type:\s*character/u);
  assert.match(profile, /color:\s*"#000000"/u);
  const compiled = JSON.parse(compiledProfile);
  assert.equal(compiled.styles.CompanyResearchKeyJudgment.type, "character");
  assert.equal(compiled.styles.CompanyResearchKeyJudgment.run.bold, true);
  assert.equal(compiled.styles.CompanyResearchKeyJudgment.run.color, "#000000");
  assert.match(fixture, /\*\*该结论句用于验证 Markdown 重点判断/u);
});

test("formal report presentation contract surfaces conclusions, exhibits, and institutional tone", async () => {
  const [skill, workflow, structure, depth, approval, word, profile, metadata] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/report_structure_and_quality.md"),
    read("references/research_depth_and_coverage.md"),
    read("references/content_approval_contract.md"),
    read("references/word_delivery_format.md"),
    read("assets/docx-profile.yaml"),
    read("agents/openai.yaml"),
  ]);
  const combined = [skill, workflow, structure, depth, approval, word, metadata].join("\n");
  assert.match(combined, /至少 8 个.*结论框/u);
  assert.match(combined, /至少(?:包含|配置|形成) 6 张.*表格/u);
  assert.match(combined, /2 张.*本地图示/u);
  assert.match(combined, /320 个汉字/u);
  assert.match(combined, /展示 critic/u);
  assert.match(combined, /说明性视觉/u);
  assert.match(combined, /不承载数字/u);
  assert.match(combined, /不要求调用(?:任何生成式图片能力|原生图片生成能力)/u);
  assert.match(combined, /只有用户明确要求说明性视觉时/u);
  assert.match(combined, /生成式图片不是 Word 交付前置条件/u);
  assert.doesNotMatch(combined, /能调用原生图片生成能力时，说明性图示必须/u);
  assert.match(profile, /CompanyResearchConclusionCallout/u);
  assert.match(profile, /CompanyResearchFigureCaption/u);
  assert.match(profile, /preserve_aspect_ratio:\s*true/u);
});

test("Word image references are resolved once and preflighted before the first build", async () => {
  const word = await read("references/word_delivery_format.md");
  assert.match(word, /相对于冻结 Markdown 文件所在目录/u);
  assert.match(word, /只解析一次/u);
  assert.match(word, /已经以 `figures\/` 开头/u);
  assert.match(word, /不得再额外拼接 `figures\/`/u);
  assert.match(word, /创建 builder 和首次运行之前/u);
  assert.match(word, /逐一确认.*存在.*普通文件.*PNG\/JPEG/u);
});

test("optional market-data providers remain explicit fallbacks rather than hard dependencies", async () => {
  const [workflow, sources, manifest] = await Promise.all([
    read("references/workflow.md"),
    read("references/source_and_evidence_rules.md"),
    read("catalyst-skill.toml"),
  ]);
  assert.match(workflow, /当前环境已注册且实际可用/u);
  assert.match(workflow, /该服务不可用时/u);
  assert.match(sources, /不构成本 Skill 的前置依赖/u);
  assert.match(sources, /Tushare 不可用时/u);
  assert.doesNotMatch(manifest, /^\s*packages\s*=/mu);
  assert.match(manifest, /^\s*dependencies\s*=\s*\[\s*"documents"\s*\]\s*$/mu);
});

test("delivery reference files declare their Catalyst boundaries", async () => {
  for (const relativePath of [
    "references/html_delivery_format.md",
    "references/optional_market_strategy_appendix.md",
    "references/word_delivery_format.md",
  ]) {
    assert.match(await read(relativePath), /^<!-- Boundary:/u, `${relativePath} must start with a Boundary header`);
  }
});

test("written evidence contract matches the deterministic verified-fact gate", async () => {
  const [skill, workflow, contract] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/content_approval_contract.md"),
  ]);
  const combined = [skill, workflow, contract].join("\n");
  assert.match(combined, /claim ledger 内所有已核验决策事实必须具备与状态相符的来源和具体定位/u);
  assert.match(combined, /两个不同且分别可定位的二手来源/u);
  assert.match(contract, /任一 `verified_fact` 缺少适用来源或定位/u);
});

test("senior-investor research follows a bounded thesis-led retrieval loop", async () => {
  const [skill, workflow, sources, contract, metadata] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/source_and_evidence_rules.md"),
    read("references/content_approval_contract.md"),
    read("agents/openai.yaml"),
  ]);
  const combined = [skill, workflow, sources, contract, metadata].join("\n");
  for (const requiredTerm of [
    "独立的资深投资人",
    "什么证据会改变",
    "第一轮：基础事实",
    "第二轮：观点检验",
    "第三轮：决策缺口收口",
    "研究停止条件",
    "边际信息增量",
    "不得重新开启开放式检索",
  ]) {
    assert.match(combined, new RegExp(requiredTerm, "u"));
  }
  assert.match(workflow, /发生上下文压缩.*不重复读取或抓取已经登记的来源/u);
  assert.match(workflow, /研究深度来自问题质量、证据链和反证能力/u);
});

test("evidence rigor is concentrated on decision-critical claims instead of every number", async () => {
  const [skill, workflow, sources, contract] = await Promise.all([
    read("SKILL.md"),
    read("references/workflow.md"),
    read("references/source_and_evidence_rules.md"),
    read("references/content_approval_contract.md"),
  ]);
  const combined = [skill, workflow, sources, contract].join("\n");
  assert.match(sources, /A 层｜决策关键层/u);
  assert.match(sources, /B 层｜支持解释层/u);
  assert.match(sources, /C 层｜线索层/u);
  assert.match(combined, /不因正文出现(?:一个|数值)就自动/u);
  assert.match(contract, /不是正文中每个事实和数字的穷举索引/u);
  assert.match(combined, /支持性背景.*source registry/u);
  assert.match(sources, /不得为 B\/C 层信息机械执行双来源核验/u);
});
