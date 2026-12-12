import { icons } from './icons.js';

// Fixture-only interaction model. No model calls, product account, storage or runtime connection.
const state = {
  scenario: 'research', tab: 'chart', forecast: true, revenue: true, profit: true,
  evidence: 'annual', checked: new Set(), sources: new Set(['annual', 'history', 'notes']),
  pendingSources: new Set(), template: null, pendingTemplate: null, filter: '全部',
  wacc: 9, growth: 3, messages: [], preview: 'chart', question: null, audience: '', pptStyle: '',
};
const rows = [
  { year: '2022', revenue: 86.4, profit: 10.8, source: '历史财务汇总（虚构）' },
  { year: '2023', revenue: 104.8, profit: 14.3, source: '2024 年度报告（虚构）· 第 42 页' },
  { year: '2024', revenue: 132.6, profit: 20.1, source: '2024 年度报告（虚构）· 第 42 页' },
  { year: '2025E', revenue: 155.1, profit: 24.8, source: '研究假设（虚构）· 非公司披露' },
];
const templates = [
  { id: 'word', format: 'Word', name: '公司深度研究', detail: '研究报告 · v1.2 · 示例模板', className: 'word' },
  { id: 'excel', format: 'Excel', name: 'DCF 估值模型', detail: '假设与敏感性 · v1.0 · 示例模板', className: 'excel' },
  { id: 'ppt', format: 'PPT', name: '投研汇报', detail: '投资观点与图表 · v2.0 · 示例模板', className: 'ppt' },
];
const sourceDefinitions = [
  { id: 'annual', group: '当前项目资料', title: '青岚科技 2024 年度报告', detail: '虚构 PDF · 2024 年报 · 导入于 2026/09/13', icon: 'FileText' },
  { id: 'notes', group: '当前项目资料', title: '研究假设与访谈笔记', detail: '虚构笔记 · 包含 2025E 预测 · 尚未人工核对', icon: 'NotebookPen' },
  { id: 'history', group: '已有研究资料', title: '青岚科技历史财务汇总', detail: '虚构底表 · 2022–2024 年 · 人民币 / 亿元', icon: 'FileSpreadsheet' },
  { id: 'market', group: '已连接数据库', title: '外部行情与财务数据库', detail: '未连接 · 本原型不提供供应商授权或实时数据', icon: 'Database', disabled: true },
];
const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => `<i data-icon="${name}" aria-hidden="true"></i>`;
const close = '<button class="icon-button" type="button" data-action="close" aria-label="关闭对话框">'+icon('X')+'</button>';
function hydrate(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => {
    const nodes = icons[el.dataset.icon];
    if (!nodes) return;
    el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${nodes.map(([tag, attrs])=>`<${tag} ${Object.entries(attrs).map(([k,v])=>`${k}="${esc(v)}"`).join(' ')}></${tag}>`).join('')}</svg>`;
  });
}
let toastTimer;
function toast(message) {
  const el = $('#toast'); el.textContent = message; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}
function dialog(id, html) { const el = $(id); el.innerHTML = html; hydrate(el); if (!el.open) el.showModal(); }
function heading(id, title, subtitle) { return `<header class="dialog-header"><div><h2 id="${id}">${title}</h2><p>${subtitle}</p></div>${close}</header>`; }
function citation(source = 'annual', label = '1') { return `<button class="citation" data-action="cite" data-source="${source}" aria-label="查看来源 ${label}">${label}${icon('ArrowUpRight')}</button>`; }
function mark() { return '<img alt="" src="../../src/assets/brand/catalyst-mark.svg" />'; }
function chartSvg() {
  const visible = state.forecast ? rows : rows.slice(0, 3);
  const chartWidth = 550, left = 40, right = 20, base = 169, height = 135;
  const step = (chartWidth-left-right) / visible.length;
  return `<svg class="chart-plot" viewBox="0 0 550 205" role="img" aria-label="青岚科技收入与净利润柱状图，单位亿元，全部为虚构示例数据"><title>虚构财务数据，2025E 为研究假设</title>
    ${[0,50,100,150].map(v=>`<line class="gridline" x1="${left}" x2="${chartWidth-right}" y1="${base-v/170*height}" y2="${base-v/170*height}"/><text x="${left-10}" y="${base-v/170*height+3}" text-anchor="end">${v}</text>`).join('')}
    ${visible.map((r,i)=>{
      const x = left + step*(i+.5); const forecast = r.year.endsWith('E');
      return `<g>${state.revenue ? `<rect class="bar-revenue ${forecast?'forecast':''}" x="${x-27}" y="${base-r.revenue/170*height}" width="26" height="${r.revenue/170*height}" rx="3"/><text class="bar-value" x="${x-14}" y="${base-r.revenue/170*height-7}" text-anchor="middle">${r.revenue}</text>`:''}${state.profit ? `<rect class="bar-profit ${forecast?'forecast':''}" x="${x+5}" y="${base-r.profit/170*height}" width="26" height="${r.profit/170*height}" rx="3"/><text class="bar-value" x="${x+18}" y="${base-r.profit/170*height-7}" text-anchor="middle">${r.profit}</text>`:''}<text x="${x}" y="${base+24}" text-anchor="middle">${r.year}${forecast?' · 预测':''}</text></g>`;
    }).join('')}</svg>`;
}
function dcfValue(wacc = state.wacc, growth = state.growth) {
  if (wacc <= growth) return null;
  const cashflows = [18, 21, 24, 27, 30], r = wacc / 100, g = growth / 100;
  return cashflows.reduce((sum, cf, i) => sum + cf / (1+r)**(i+1), 0) + (30*(1+g)/(r-g))/(1+r)**5;
}
function dcfResults() {
  const value = dcfValue();
  return `<div class="dcf-result"><div><small>企业价值 EV · 亿元</small><strong data-dcf-value>${value === null ? '无法计算' : value.toFixed(1)}</strong></div><span class="muted-tag">确定性示例计算<br>不代表真实投资价值</span></div>${value===null?'<p class="dcf-error" role="alert">WACC 必须大于永续增长率。</p>':''}`;
}
function sensitivityTable() {
  const waccs = [-1, -.5, 0, .5, 1].map(v => state.wacc+v), gs = [-1, -.5, 0, .5, 1].map(v => state.growth+v);
  return `<table class="sensitivity-table" aria-label="企业价值敏感性分析，单位亿元"><thead><tr><th>WACC / g</th>${gs.map(g=>`<th>${g.toFixed(1)}%</th>`).join('')}</tr></thead><tbody>${waccs.map((w,i)=>`<tr><th>${w.toFixed(1)}%</th>${gs.map((g,j)=>{const v=dcfValue(w,g);return `<td class="${i===2&&j===2?'current':''}" style="--heat:${20+j*6+(4-i)*4}%">${v===null?'—':v.toFixed(1)}</td>`;}).join('')}</tr>`).join('')}</tbody></table>`;
}
function dcfChart() {
  return `<div id="dcf-summary">${dcfResults()}</div><div class="dcf-controls"><label>折现率 WACC <output id="wacc-output">${state.wacc.toFixed(1)}%</output><input aria-label="折现率 WACC" type="range" data-control="wacc" min="5" max="15" step="0.5" value="${state.wacc}" /></label><label>永续增长率 g <output id="growth-output">${state.growth.toFixed(1)}%</output><input aria-label="永续增长率" type="range" data-control="growth" min="0" max="6" step="0.5" value="${state.growth}" /></label></div><div id="sensitivity">${sensitivityTable()}</div>`;
}
function dataTable() {
  if (state.scenario === 'dcf') return `<table class="data-table"><thead><tr><th>预测期</th><th>自由现金流 / 亿元</th><th>口径</th></tr></thead><tbody>${[18,21,24,27,30].map((n,i)=>`<tr><td>${2025+i}E</td><td>${n.toFixed(1)}</td><td>研究假设</td></tr>`).join('')}</tbody></table><p style="padding:0 20px;font-size:10px;color:var(--cw-text-muted)">EV = 五年现金流折现之和 + 永续终值折现。所有输入均为虚构。</p>`;
  return `<table class="data-table"><thead><tr><th>期间</th><th>营收 / 亿元</th><th>净利润 / 亿元</th><th>来源</th></tr></thead><tbody>${(state.forecast?rows:rows.slice(0,3)).map(r=>`<tr class="${r.year.endsWith('E')?'forecast-row':''}"><td>${r.year}</td><td>${r.revenue.toFixed(1)}</td><td>${r.profit.toFixed(1)}</td><td>${citation(r.year.endsWith('E')?'notes':r.year==='2022'?'history':'annual',r.year.endsWith('E')?'2':r.year==='2022'?'3':'1')}</td></tr>`).join('')}</tbody></table>`;
}
function chartSources() {
  return `<div class="chart-source-list">${sourceDefinitions.filter(s=>!s.disabled).map((s,i)=>`<button data-action="cite" data-source="${s.id}">${icon(s.icon)}<div><strong>${s.title}</strong><small>${i===0?'2023 / 2024 实际值 · 第 42 页':i===1?'2025E / DCF 假设 · 无原文精准定位':'2022 历史值 · 表行 2'}</small></div>${icon('ChevronRight')}</button>`).join('')}</div>`;
}
function chart() {
  const dcf = state.scenario === 'dcf';
  return `<section class="chart-card" aria-label="${dcf?'DCF 估值交互图':'经营表现交互图'}"><div class="chart-heading"><div><h2>${dcf?'DCF 估值 · 敏感性分析':'青岚科技 · 经营表现'}</h2><small>${dcf?'五年自由现金流 + 永续终值':'2022–2024 实际值 / 2025E 研究假设'} · 虚构数据</small></div><div class="chart-actions"><button class="icon-button" data-action="download" aria-label="下载底表">${icon('Download')}</button><button class="icon-button" data-action="expand" aria-label="展开图表">${icon('Maximize2')}</button></div></div><div class="chart-tabs" role="tablist" aria-label="图表内容">${[['chart','ChartColumn','图表'],['data','Table2','底表'],['sources','Link','来源']].map(([id,i,label])=>`<button role="tab" aria-selected="${state.tab===id}" data-action="chart-tab" data-tab="${id}">${icon(i)}${label}</button>`).join('')}</div><div role="tabpanel">${state.tab==='sources'?chartSources():state.tab==='data'?dataTable():dcf?dcfChart():`<div class="chart-stats"><div><span class="stat-label">2024 营业收入</span><span class="stat-value">132.6<small>亿</small></span><span class="stat-change">+26.5%</span></div><div><span class="stat-label">2024 归母净利润</span><span class="stat-value">20.1<small>亿</small></span><span class="stat-change">+40.6%</span></div><div><span class="stat-label">2024 净利率</span><span class="stat-value">15.2<small>%</small></span><span class="stat-change">+1.5pp</span></div></div>${chartSvg()}<div class="chart-legend"><label><input type="checkbox" data-control="revenue" ${state.revenue?'checked':''}/><span class="legend-square"></span>营业收入</label><label><input type="checkbox" data-control="profit" ${state.profit?'checked':''}/><span class="legend-square profit"></span>归母净利润</label><label><input type="checkbox" data-control="forecast" ${state.forecast?'checked':''}/>显示预测</label></div>`}</div><div class="chart-footer"><span>${icon('Link')} ${dcf?'来源：研究假设 · 五年现金流 18 / 21 / 24 / 27 / 30 亿元':'来源：示例年报、历史底表与研究假设'}</span><button class="text-button" data-action="${dcf?'reset-dcf':'cite'}" data-source="annual">${dcf?'恢复默认假设':'查看证据'}${icon(dcf?'RotateCcw':'ArrowUpRight')}</button></div></section>`;
}
function renderCharts() {
  document.querySelectorAll('[data-chart-host]').forEach(host => { host.innerHTML = chart(); hydrate(host); });
  document.querySelectorAll('[data-underlying-data]').forEach(host => { host.innerHTML = dataTable(); hydrate(host); });
}
function renderConversation() {
  const root = $('#conversation-content');
  if(state.scenario==='new') {
    root.innerHTML = `<div class="welcome">${mark()}<h1>今天，想研究什么？</h1><p>把资料带进来，从一个问题开始。<br>选择下面的示例，体验图表、来源与交付模板。</p><div class="suggestions"><button data-action="research">${icon('BookOpen')}公司深度研究${icon('ArrowUpRight')}</button><button data-action="dcf">${icon('ChartNoAxesCombined')}DCF 估值分析${icon('ArrowUpRight')}</button></div></div>`;
  } else {
    const dcf = state.scenario==='dcf';
    root.innerHTML = `<div class="user-message">${dcf?'基于青岚科技的研究假设做一版 DCF，看看折现率和永续增长变化会如何影响估值。':'帮我分析青岚科技近三年的经营表现，比较收入与利润增长，并说明 2025 年的预期。'}<div class="user-attachment">${icon('FileText')}${dcf?'研究假设与访谈笔记':'青岚科技_2024年度报告.pdf'}<span>· 示例资料</span></div></div><article class="assistant-answer"><div class="assistant-byline">${mark()}Cata<span>已整理 3 份示例资料</span></div><h1>${dcf?'把估值假设，变成可以推敲的情景':'收入稳步增长，盈利能力持续改善'}</h1><p>${dcf?'下面采用五年自由现金流与永续增长模型。拖动参数可立即重算企业价值；输入为研究假设，尚未人工核对。'+citation('notes','2'):'2024 年营业收入为 <strong>132.6 亿元</strong>，同比增长 <strong>26.5%</strong>；归母净利润增长快于收入，净利率升至 <strong>15.2%</strong>。'+citation()+' 2025E 单独标为预测，不与已披露数据混用。'+citation('notes','2')}</p><div data-chart-host>${chart()}</div><div class="chart-insight">${icon('Sparkles')}<div>${dcf?'估值对折现率与长期增长假设较敏感。可先比较相邻情景，再将选定参数带回对话继续研究。':'利润增速高于收入增速，值得继续核对费用率与产品结构。2025E 收入增长假设为 <strong>17.0%</strong>，应结合后续披露验证。'}${citation(dcf?'notes':'annual',dcf?'2':'1')}</div></div><div class="answer-actions"><button class="icon-button" data-action="copy" aria-label="复制研究摘要">${icon('Copy')}</button><button class="icon-button" data-action="download" aria-label="导出示例底表">${icon('Download')}</button><span>示例分析 · 数字可核对</span></div><div class="suggestions">${dcf?'<button data-action="followup">按当前假设继续研究'+icon('ArrowUpRight')+'</button>':'<button data-action="dcf">做一版 DCF 估值'+icon('ArrowUpRight')+'</button>'}<button data-action="ppt-question">用 PPT Pro 创建汇报${icon('ArrowUpRight')}</button></div></article>`;
  }
  // Reuse the existing Cata conversation → file → right-preview interaction model.
  const inlineChart = root.querySelector('[data-chart-host]');
  if(inlineChart) {
    const artifact = document.createElement('button');
    artifact.className = 'artifact-launcher'; artifact.dataset.action = 'open-chart';
    artifact.innerHTML = `${icon('ChartColumn')}<span>${state.scenario==='dcf'?'青岚科技 · DCF 敏感性分析':'青岚科技 · 经营表现'}<small>交互图表 · HTML</small></span>${icon('ArrowUpRight')}`;
    inlineChart.replaceWith(artifact);
    if(state.scenario==='research') {
      const summary=document.createElement('div');summary.className='research-summary';
      summary.innerHTML='<h3>会议前值得关注的三件事</h3><p><strong>增长的质量。</strong> 2024 年收入增长 26.5%，利润增长 40.6%。利润增速更快，需要进一步拆解毛利率和费用率的贡献。</p><p><strong>利润率的变化。</strong> 净利率从 13.6% 升至 15.2%，提升约 1.5 个百分点。'+citation()+'</p><p><strong>预测的边界。</strong> 2025E 收入 155.1 亿元来自研究假设，并非公司已披露业绩。'+citation('notes','2')+'</p>';
      artifact.before(summary);
    }
  }
  for(const message of state.messages) {
    const bubble = document.createElement('div'); bubble.className='user-message'; bubble.style.marginTop='22px'; bubble.textContent=message;
    const response = document.createElement('p'); response.className='source-warning'; response.textContent='原型演示：已记录这条研究要求。当前页面未连接模型，不会生成新的研究结论。';
    root.append(bubble);
    if(!state.question) root.append(response);
  }
  if(state.question) root.insertAdjacentHTML('beforeend',questionCard());
  hydrate(root);
}
function renderEvidence() {
  if(state.preview==='ppt') return renderPptPreview();
  if(state.preview==='chart') return renderArtifactPreview();
  const notes = state.evidence==='notes', history = state.evidence==='history';
  const name = notes?'研究假设与访谈笔记':history?'历史财务汇总':'2024 年度报告';
  const checked = state.checked.has(state.evidence);
  $('#evidence-panel').innerHTML = `<div class="panel-header">来源与证据<button class="icon-button" data-action="hide-evidence" aria-label="关闭证据面板">${icon('X')}</button></div><p class="panel-subtitle">让每一个关键数字，都能回到依据。</p><div class="source-selector"><span class="file-icon">${notes?'NOTE':history?'XLS':'PDF'}</span><div><strong>青岚科技 · ${name}</strong><small>虚构样例 · ${notes?'研究假设':history?'表格数据':'公司披露样例'}</small></div></div><div class="source-metadata"><dl><dt>报告期 / 预测期</dt><dd>${notes?'2025–2029E':'2024 年度'}</dd></dl><dl><dt>单位 / 币种</dt><dd>亿元 / 人民币</dd></dl><dl><dt>导入时间</dt><dd>2026/09/13</dd></dl><dl><dt>资料版本</dt><dd>示例 v1 · 固定快照</dd></dl></div><div class="document-toolbar"><span>${notes?'研究笔记':history?'历史财务表':'年报原文片段'}</span><span>${notes?'文档级定位':history?'表行 2':'第 42 页'}</span></div><div class="document-page"><div class="doc-eyebrow">QINGLAN TECHNOLOGY · ${notes?'RESEARCH NOTES':'ANNUAL REPORT 2024'}</div><h3>${notes?'研究假设与边界':history?'历史财务数据':'主要会计数据与财务指标'}</h3><p>${notes?'2025E 收入与利润来自示例研究假设，不属于已披露业绩。DCF 的五年自由现金流假设为 18、21、24、27、30 亿元。':history?'历史汇总表以人民币亿元列示。以下是 2022 年的示例记录。':'报告期内，公司实现营业收入 <mark>132.6 亿元</mark>，同比增长 <mark>26.5%</mark>；归属于母公司股东的净利润为 20.1 亿元。'}</p>${notes?'<p>永续增长率与折现率由研究人员独立调整。该笔记暂无可靠段落锚点，仅定位到文档。</p>':`<table class="source-table"><thead><tr><th>主要指标</th><th>${history?'2022':'2024'}</th><th>${history?'单位':'2023'}</th></tr></thead><tbody><tr class="highlight"><td>营业收入</td><td>${history?'86.4':'132.6'}</td><td>${history?'亿元':'104.8'}</td></tr><tr><td>归母净利润</td><td>${history?'10.8':'20.1'}</td><td>${history?'亿元':'14.3'}</td></tr><tr><td>净利率</td><td>${history?'12.5%':'15.2%'}</td><td>${history?'%':'13.6%'}</td></tr></tbody></table>`}<div class="page-number">${notes?'研究笔记 · 虚构样例':history?'表行 2 · 虚构样例':'— 42 —'}</div></div><div class="source-status">${icon(notes?'Search':'CheckCircle2')}${notes?'仅定位到文档，无精准高亮':'示例定位：'+(history?'表行 2':'第 42 页 · 财务指标表')}</div><button class="secondary-button review-button ${checked?'is-checked':''}" data-action="review" aria-pressed="${checked}">${icon(checked?'CheckCheck':'Check')}${checked?'已人工核对 · 点击撤销':'标记为已人工核对'}</button><p class="source-footnote">此处为虚构资料片段，用于评审证据面板交互。核对状态仅保留在本次页面会话中，刷新后重置。</p>`;
  $('#evidence-panel').insertAdjacentHTML('afterbegin',previewTabs());
  hydrate($('#evidence-panel'));
}
function previewTabs() {
  return `<div class="preview-strip"><span class="preview-mode">预览</span><button class="preview-file ${state.preview==='chart'?'selected':''}" data-action="open-chart">${icon('ChartColumn')}<span>经营分析.html</span></button><button class="preview-file ${state.preview==='source'?'selected':''}" data-action="cite" data-source="${state.evidence}">${icon('FileText')}<span>来源材料</span></button><button class="icon-button" data-action="hide-evidence" aria-label="关闭预览">${icon('X')}</button></div>`;
}
function renderArtifactPreview() {
  const panel=$('#evidence-panel');
  panel.innerHTML=previewTabs()+`<div class="financial-artifact"><div class="artifact-eyebrow">QINGLAN TECHNOLOGY <span>虚构研究样例</span></div><div data-chart-host>${chart()}</div><div class="underlying-heading"><h3>底层数据</h3><span>图表与底表使用同一份数据</span></div><div data-underlying-data>${dataTable()}</div><p class="artifact-data-note">人民币 · 亿元。E 表示研究假设；点击来源编号查看对应材料。</p></div>`;
  hydrate(panel);
}
function questionCard() {
  if(state.question==='done')return `<section class="question-card answered"><div class="question-kicker">${icon('CheckCircle2')}已确认 · 演示回答</div><h3>${esc(state.audience)} · ${esc(state.pptStyle)}</h3><p>计划将当前研究、图表与来源传入 PPT Pro，再把结果带回此任务。</p><button class="artifact-launcher" data-action="ppt-preview">${icon('Presentation')}<span>青岚科技 · 客户汇报<small>PPT Pro 主对话流程 · 原型样例</small></span>${icon('ArrowUpRight')}</button><small class="question-limit">当前为界面演示，尚未调用 PPT Pro 或生成文件。</small></section>`;
  const audience=state.question==='audience';
  return `<section class="question-card" aria-label="PPT 创建问题"><div class="question-kicker">${icon('SlidersHorizontal')}需要你确认 <span>${audience?'1':'2'} / 2</span></div><h3>${audience?'这份汇报主要面向谁？':'这份演示稿使用哪个模板？'}</h3><p>${audience?'我会据此调整信息密度、结论和讲述方式。':'使用 PPT Pro 模板，保留本次研究的图表与来源。'}</p>${audience?`<fieldset class="answer-options"><legend class="sr-only">汇报对象</legend>${[['客户会前介绍','5 页左右，突出业务、表现与关键问题'],['内部投研讨论','保留估值假设、证据和待验证事项']].map(([title,detail])=>`<label><input type="radio" name="audience" value="${title}" ${state.audience===title?'checked':''}/><span><strong>${title}</strong><small>${detail}</small></span></label>`).join('')}<label><input type="radio" name="audience" value="其他" ${state.audience==='其他'?'checked':''}/><span><strong>其他用途</strong><input id="audience-other" type="text" aria-label="补充用途" placeholder="补充你的要求…" /></span></label></fieldset>`:`<div class="answer-templates"><button class="answer-template ${state.pptStyle==='机构简洁模板'?'selected':''}" data-action="ppt-style" data-style="机构简洁模板" aria-pressed="${state.pptStyle==='机构简洁模板'}">${thumbnail(templates[2])}<strong>机构简洁模板</strong><small>PPT Pro · 模板示例</small></button><button class="answer-template ${state.pptStyle==='智能设计'?'selected':''}" data-action="ppt-style" data-style="智能设计" aria-pressed="${state.pptStyle==='智能设计'}"><div class="template-thumbnail smart-thumbnail">${icon('Sparkles')}<span>让内容决定版式</span></div><strong>智能设计</strong><small>PPT Pro · 自动选择版式</small></button></div>`}<footer><button class="text-button" data-action="cancel-question">稍后决定</button><button class="primary-button compact" data-action="answer-question" ${audience?!state.audience?'disabled':'':!state.pptStyle?'disabled':''}>${audience?'下一步':'提交回答'}${icon('ArrowUpRight')}</button></footer></section>`;
}
function startPptQuestion() {
  if(state.scenario==='new')scenario('research');
  state.question='audience';state.audience='';state.pptStyle='';
  state.messages=['把这份研究整理成一份 PPT，使用 PPT Pro。'];
  renderConversation();
  $('#conversation-content > .source-warning')?.remove();
  $('.question-card').scrollIntoView({block:'nearest'});
}
function renderPptPreview() {
  $('#evidence-panel').innerHTML=`<div class="preview-strip"><span class="preview-mode">预览</span><span class="preview-file selected">${icon('Presentation')}青岚科技 · 客户汇报.pptx</span><button class="icon-button" data-action="hide-evidence" aria-label="关闭预览">${icon('X')}</button></div><div class="ppt-preview-toolbar"><span>第 1 页 / 1 · 原型样例</span><span>PPT Pro</span></div><div class="ppt-preview-canvas"><article class="sample-slide"><div class="slide-eyebrow">CATA RESEARCH <span>公司研究 / 01</span></div><h2>收入稳步增长，<br>盈利弹性逐步释放</h2><p class="slide-subtitle">青岚科技 · 2024 年经营概览</p><div class="slide-body"><div><div class="slide-metric"><strong>132.6</strong><span>亿元 · 营业收入</span><em>同比 +26.5%</em></div>${chartSvg()}</div><div class="slide-thesis"><h3>三项关键观察</h3><p><b>01</b>利润增速快于收入<br><small>归母净利润同比增长 40.6%</small></p><p><b>02</b>净利率改善<br><small>2024 年净利率达到 15.2%</small></p><p><b>03</b>预测仍需验证<br><small>2025E 为研究假设</small></p></div></div><footer>来源：虚构年报、历史底表与研究假设 <span>仅供原型评审 · 非真实公司</span></footer></article><p class="ppt-preview-caption">预览主对话创建后的展示位置。此页面不是已生成的 PPTX 文件。</p></div>`;hydrate($('#evidence-panel'));
}
function showEvidence(source='annual') {
  state.evidence=source; state.preview='source'; $('.workspace-grid').classList.remove('evidence-hidden');
  $('#chart-dialog').close(); $('#library-dialog').close(); renderEvidence();
}
function scenario(value) {
  state.scenario=value; state.tab='chart'; state.messages=[];state.question=null;
  $('#task-title').textContent=value==='new'?'新任务':value==='dcf'?'青岚科技 · DCF 估值':'青岚科技 · 公司研究';
  $('.finance-shell').classList.remove('mobile-rail-open');
  document.querySelectorAll('.task-row').forEach(el=>el.classList.toggle('is-active',el.dataset.action===value));
  $('#prompt').value=''; $('#draft-context').textContent='';
  renderConversation(); $('#conversation-viewport').scrollTop=0;
  if(value==='new'||window.innerWidth<=1020) $('.workspace-grid').classList.add('evidence-hidden');
  else {state.preview='chart';$('.workspace-grid').classList.remove('evidence-hidden');renderEvidence();}
}
function showSources() {
  state.pendingSources=new Set(state.sources);
  let currentGroup='';
  const items=sourceDefinitions.map(s=>{
    const label=s.group!==currentGroup?`<h3 class="source-group-title">${s.group}</h3>`:''; currentGroup=s.group;
    return label+`<label class="source-option ${s.disabled?'unavailable':''}">${icon(s.icon)}<div><strong>${s.title}</strong><small>${s.detail}</small></div>${s.disabled?'<span class="muted-tag">未连接</span>':''}<input aria-label="${s.title}" type="checkbox" data-source-choice="${s.id}" ${state.pendingSources.has(s.id)?'checked':''} ${s.disabled?'disabled':''}/></label>`;
  }).join('');
  dialog('#sources-dialog', heading('sources-title','本次研究的数据源','选择接下来研究时使用的资料范围。当前均为示例来源。')+`<div class="dialog-content">${items}<div class="source-warning">关闭来源仅影响后续检索，已有对话与引用仍会保留。严格排除已有资料时，应开始新任务。此处只演示选择状态。</div></div><footer class="dialog-footer"><small id="pending-source-count">已选择 ${state.pendingSources.size} 个来源</small><button class="primary-button" data-action="apply-sources">应用到本任务</button></footer>`);
}
function thumbnail(t) {
  return `<div class="template-thumbnail">${t.id==='word'?'<div class="mini-paper"><small>CATA RESEARCH</small><h4>公司深度研究</h4><div class="mini-rule"></div><div class="mini-rule short"></div><div class="mini-section"></div><div class="mini-rule"></div><div class="mini-rule"></div><div class="mini-rule short"></div></div>':t.id==='excel'?'<div class="mini-sheet"></div>':'<div class="mini-slide"><small>INVESTMENT RESEARCH</small><h4>看见增长的逻辑</h4><p>青岚科技 · 投资研究汇报</p></div>'}</div>`;
}
function showTemplates(reset=true) {
  if(reset) {state.pendingTemplate=state.template;state.filter='全部';}
  const list=templates.filter(t=>state.filter==='全部'||state.filter===t.format);
  dialog('#templates-dialog',heading('templates-title','选择交付模板','沿用你的工作方式，让研究成果进入熟悉的 Word、Excel 和 PPT。')+`<div class="dialog-content"><div class="template-filter" aria-label="模板格式">${['全部','Word','Excel','PPT'].map(f=>`<button data-action="template-filter" data-filter="${f}" class="${state.filter===f?'is-active':''}" aria-pressed="${state.filter===f}">${f}</button>`).join('')}</div><div class="template-grid">${list.map(t=>`<button class="template-card ${state.pendingTemplate===t.id?'is-selected':''}" data-action="select-template" data-template="${t.id}" aria-pressed="${state.pendingTemplate===t.id}">${thumbnail(t)}<strong>${t.name}</strong><small>${t.detail}</small></button>`).join('')}</div><div class="source-warning">示例模板仅用于预览选择流程。应用后会带入输入区；当前原型不会生成实际 Office 文件。</div></div><footer class="dialog-footer"><small>${state.pendingTemplate?'已选择：'+templates.find(t=>t.id===state.pendingTemplate).name:'选择一个模板后继续'}</small><button class="primary-button" data-action="apply-template" ${state.pendingTemplate?'':'disabled'}>使用此模板</button></footer>`);
}
function showLibrary() {
  dialog('#library-dialog',heading('library-title','科技行业研究 · 资料','本任务使用的三个虚构资料样例。点击查看证据与口径。')+`<div class="dialog-content chart-source-list">${sourceDefinitions.filter(s=>!s.disabled).map(s=>`<button data-action="cite" data-source="${s.id}">${icon(s.icon)}<div><strong>${s.title}</strong><small>${s.detail}</small></div>${icon('ChevronRight')}</button>`).join('')}</div>`);
}
function showDeliveries() {
  dialog('#delivery-dialog',heading('delivery-title','研究交付预览','查看三类交付的样式，选择模板后带入当前任务。')+`<div class="dialog-content delivery-list">${templates.map(t=>`<div class="delivery-item">${icon(t.id==='word'?'FileText':t.id==='excel'?'FileSpreadsheet':'Presentation')}<div><strong>${t.name}</strong><small>${t.format} · 尚未生成 · 示例模板</small></div><button class="secondary-button compact" data-action="delivery-template" data-template="${t.id}">预览模板</button></div>`).join('')}</div>`);
}
function downloadData() {
  const csvRows=state.scenario==='dcf'?
    [['说明','虚构示例，不代表真实投资价值'],['WACC (%)',state.wacc],['永续增长率 (%)',state.growth],['企业价值 (亿元)',dcfValue()?.toFixed(2)??'WACC 必须大于 g'],['年份','自由现金流 (亿元)','来源'],...[18,21,24,27,30].map((cf,i)=>[`${2025+i}E`,cf,'虚构研究假设'])]:
    [['说明','所有数据均为虚构示例，2025E 为假设'],['期间','营业收入 (亿元人民币)','归母净利润 (亿元人民币)','来源'],...(state.forecast?rows:rows.slice(0,3)).map(r=>[r.year,r.revenue,r.profit,r.source])];
  const csv='\uFEFF'+csvRows.map(row=>row.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\r\n');
  const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
  const a=document.createElement('a');a.href=url;a.download=`青岚科技_${state.scenario==='dcf'?'DCF假设':'经营底表'}_虚构样例.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  toast('已导出示例底表，包含单位、来源与假设标识。');
}
document.addEventListener('click', async event => {
  const button=event.target.closest('[data-action]'); if(!button||button.disabled)return;
  const action=button.dataset.action;
  if(action==='close')return button.closest('dialog').close();
  if(action==='research'||action==='dcf')return scenario(action);
  if(['new','home','quickstart'].includes(action))return scenario('new');
  if(action==='rail') {const shell=$('.finance-shell');if(window.innerWidth<=740)shell.classList.toggle('mobile-rail-open');else shell.classList.toggle('rail-hidden');return;}
  if(action==='theme') {const dark=document.documentElement.dataset.theme==='catalyst-dark';document.documentElement.dataset.theme=dark?'catalyst-light':'catalyst-dark';button.dataset.icon=dark?'Moon':'Sun';button.setAttribute('aria-label',dark?'切换深色主题':'切换浅色主题');hydrate(button.parentElement);return;}
  if(action==='evidence')return showEvidence(state.evidence);
  if(action==='ppt-question')return startPptQuestion();
  if(action==='cancel-question') {state.question=null;renderConversation();return;}
  if(action==='ppt-style') {state.pptStyle=button.dataset.style;const card=$('.question-card');card.outerHTML=questionCard();hydrate($('#conversation-content'));return;}
  if(action==='answer-question') {
    if(state.question==='audience') {if(!state.audience)return;if(state.audience==='其他'){const other=$('#audience-other').value.trim();if(!other)return $('#audience-other').focus();state.audience=other;}state.question='template';}
    else {if(!state.pptStyle)return;state.question='done';state.preview='ppt';$('.workspace-grid').classList.remove('evidence-hidden');renderEvidence();}
    const card=$('.question-card');card.outerHTML=questionCard();hydrate($('#conversation-content'));$('.question-card').scrollIntoView({block:'nearest'});return;
  }
  if(action==='ppt-preview') {state.preview='ppt';$('.workspace-grid').classList.remove('evidence-hidden');renderEvidence();return;}
  if(action==='open-chart') {state.preview='chart';$('.workspace-grid').classList.remove('evidence-hidden');renderEvidence();return;}
  if(action==='hide-evidence')return $('.workspace-grid').classList.add('evidence-hidden');
  if(action==='cite')return showEvidence(button.dataset.source||'annual');
  if(action==='review') {state.checked.has(state.evidence)?state.checked.delete(state.evidence):state.checked.add(state.evidence);renderEvidence();return;}
  if(action==='chart-tab') {state.tab=button.dataset.tab;renderCharts();return;}
  if(action==='download')return downloadData();
  if(action==='expand')return dialog('#chart-dialog',heading('expanded-chart-title','青岚科技 · 交互图表','调整与内联图共享的参数；全部为虚构示例。')+`<div data-chart-host>${chart()}</div>`);
  if(action==='reset-dcf') {state.wacc=9;state.growth=3;renderCharts();return;}
  if(action==='followup') {$('#prompt').value=`请基于 WACC ${state.wacc.toFixed(1)}%、永续增长率 ${state.growth.toFixed(1)}% 的假设，分析青岚科技估值的关键风险。`;$('#draft-context').textContent='已带入当前假设 · 等待你发送';$('#prompt').focus();return;}
  if(action==='sources')return showSources();
  if(action==='apply-sources') {state.sources=new Set(state.pendingSources);$('#source-count').textContent=state.sources.size;$('#sources-dialog').close();$('#draft-context').textContent=`后续研究选择 ${state.sources.size} 个示例来源 · 已有回答仍保留原引用`;toast('本次来源选择已更新。此原型仅演示选择，不执行检索。');return;}
  if(action==='templates')return showTemplates();
  if(action==='ppt') {showTemplates();state.filter='PPT';showTemplates(false);return;}
  if(action==='template-filter') {state.filter=button.dataset.filter;showTemplates(false);return;}
  if(action==='select-template') {state.pendingTemplate=button.dataset.template;showTemplates(false);return;}
  if(action==='apply-template') {state.template=state.pendingTemplate;const t=templates.find(t=>t.id===state.template);$('#template-label').textContent=t.name;$('#draft-context').textContent=`交付格式：${t.format} · ${t.detail}`;$('#prompt').value=`请按照「${t.name}」模板整理本次研究，保留来源与待核对事项。`;$('#templates-dialog').close();$('#prompt').focus();return;}
  if(action==='library')return showLibrary();
  if(action==='deliverables')return showDeliveries();
  if(action==='delivery-template') {$('#delivery-dialog').close();showTemplates();state.pendingTemplate=button.dataset.template;state.filter=templates.find(t=>t.id===state.pendingTemplate).format;showTemplates(false);return;}
  if(action==='conversation')return $('#prompt').focus();
  if(action==='copy') {try{await navigator.clipboard.writeText(state.scenario==='dcf'?`虚构 DCF 示例：WACC ${state.wacc}%，g ${state.growth}%，企业价值 ${dcfValue()?.toFixed(1)??'无法计算'} 亿元。`:'虚构研究样例：青岚科技 2024 年收入 132.6 亿元，净利润 20.1 亿元。来源：示例年报第 42 页。');toast('已复制摘要，保留虚构样例标识。');}catch{toast('浏览器未允许复制，可直接选择摘要文字复制。');}}
});
document.addEventListener('change',event=>{
  const input=event.target;
  if(input.name==='audience') {state.audience=input.value;$('.question-card [data-action="answer-question"]').disabled=false;}
  if(input.dataset.sourceChoice) {input.checked?state.pendingSources.add(input.dataset.sourceChoice):state.pendingSources.delete(input.dataset.sourceChoice);$('#pending-source-count').textContent=`已选择 ${state.pendingSources.size} 个来源`;}
  if(['forecast','revenue','profit'].includes(input.dataset.control)) {state[input.dataset.control]=input.checked;renderCharts();}
});
document.addEventListener('input',event=>{
  const input=event.target, control=input.dataset.control;
  if(control!=='wacc'&&control!=='growth')return;
  state[control]=Number(input.value);
  // Update results without replacing the active range control while dragging.
  document.querySelectorAll(`[data-control="${control}"]`).forEach(el=>{el.value=input.value;});
  document.querySelectorAll(`#${control}-output`).forEach(el=>{el.textContent=state[control].toFixed(1)+'%';});
  document.querySelectorAll('#dcf-summary').forEach(el=>{el.innerHTML=dcfResults();});
  document.querySelectorAll('#sensitivity').forEach(el=>{el.innerHTML=sensitivityTable();});
});
$('#composer').addEventListener('submit',event=>{
  event.preventDefault();const prompt=$('#prompt').value.trim();if(!prompt)return $('#prompt').focus();
  state.messages.push(prompt);$('#prompt').value='';renderConversation();$('#conversation-viewport').scrollTop=$('#conversation-viewport').scrollHeight;
});
document.addEventListener('keydown',event=>{
  if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='n') {event.preventDefault();scenario('new');}
});
document.querySelectorAll('dialog').forEach(el=>el.addEventListener('click',event=>{if(event.target===el){const r=el.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)el.close();}}));
renderConversation();renderEvidence();hydrate();
// Accessible direct review entry, independent of live accounts and models.
if(new URLSearchParams(location.search).get('demo')==='ppt')startPptQuestion();
if(window.innerWidth<=1020)$('.workspace-grid').classList.add('evidence-hidden');
