// Production-template browser regression; no model, account, native app, or Office process.
// Run: CATA_TEST_PLAYWRIGHT_MODULE=<installed @playwright/test entry> \
//      CATA_TEST_CHROMIUM=<optional Chromium executable> node --test tests/chart-browser.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
const { chromium } = await import(process.env.CATA_TEST_PLAYWRIGHT_MODULE || '@playwright/test');
const template = await readFile(process.env.CATA_TEST_CHART_TEMPLATE || new URL('../assets/chart.html', import.meta.url), 'utf8');
let browser;
before(async () => { browser = await chromium.launch({ headless: true, ...(process.env.CATA_TEST_CHROMIUM ? { executablePath: process.env.CATA_TEST_CHROMIUM } : {}) }); });
after(async () => { await browser?.close(); });

function dataset() {
  return {
    version: 1, title: '服务目标情景', asOf: '2026-09-09', basis: 'notApplicable', coverage: 'complete', coverageNote: '独立合成样本',
    columns: [{ id: 'actual', label: '达标率', unit: '%', currency: null }, { id: 'target', label: '目标', unit: '%', currency: null }, { id: 'gap', label: '差距', unit: '百分点', currency: null }],
    rows: ['Email', 'Live chat', '全部渠道'].map((label, i) => ({ label, period: '2026-09', cells: {
      actual: { id: `actual-${i}`, kind: 'fact', value: 94.462541, sourceRefs: ['fixture'] },
      target: { id: `target-${i}`, kind: 'assumption', value: 95, reason: '统一的原始目标说明。<img src=x>这段长说明不应代替行与指标身份。'.repeat(3) },
      gap: { id: `gap-${i}`, kind: 'calculation', value: -0.537459, formula: { op: 'subtract', args: [{ ref: `actual-${i}` }, { ref: `target-${i}` }] } },
    } })),
    sources: [{ id: 'fixture', title: '合成策略', retrievedAt: '2026-09-09', locator: 'page 2' }],
  };
}
async function open(data = dataset()) {
  const page = await browser.newPage();
  await page.addInitScript(() => { window.proposals = []; window.cataVisualization = { resize() {}, proposeFollowup(value) { window.proposals.push(value); } }; });
  await page.goto('about:blank');
  await page.setContent(template.replace('__FINANCIAL_DATA__', JSON.stringify(data).replaceAll('<', '\\u003c')));
  return page;
}
const proposals = page => page.evaluate(() => window.proposals);
const selectTab = (page, name) => page.getByRole('tab', { name, exact: true }).click();

test('assumptions retain current values across views and propose row, period, metric, and unit', async () => {
  const page = await open();
  try {
    assert.deepEqual(await page.locator('input').evaluateAll(inputs => inputs.map(input => input.getAttribute('aria-label'))), ['Email · 2026-09 · 目标 · %', 'Live chat · 2026-09 · 目标 · %', '全部渠道 · 2026-09 · 目标 · %']);
    await page.getByRole('spinbutton', { name: '全部渠道 · 2026-09 · 目标 · %', exact: true }).fill('90');
    await page.locator('#metric').selectOption('gap');
    await selectTab(page, '底表');
    assert.match(await page.locator('td[data-cell-id="target-2"]').textContent(), /^90/);
    assert.match(await page.locator('td[data-cell-id="gap-2"]').textContent(), /^4\.462541/);
    await selectTab(page, '来源'); await selectTab(page, '图表');
    assert.equal(await page.getByRole('spinbutton', { name: '全部渠道 · 2026-09 · 目标 · %', exact: true }).inputValue(), '90');
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.deepEqual(await proposals(page), ['请基于 服务目标情景 继续分析。当前情景假设（不修改原始文件）：\nEmail · 2026-09 · 目标 · %：95；\nLive chat · 2026-09 · 目标 · %：95；\n全部渠道 · 2026-09 · 目标 · %：90']);
    const original = await page.locator('#dataset').textContent();
    assert.equal(JSON.parse(original).rows[2].cells.target.value, 95);
  } finally { await page.close(); }
});

test('long reasons are secondary text; reset and reopening restore original inputs', async () => {
  const page = await open();
  try {
    assert.equal(await page.locator('.assumption details[open]').count(), 0);
    assert.equal(await page.locator('#inputs img').count(), 0);
    await page.getByText('口径说明', { exact: true }).nth(2).click();
    assert.match(await page.locator('.assumption details[open]').textContent(), /统一的原始目标说明/);
    await page.locator('input').nth(2).fill('90');
    assert.equal(await page.locator('#adjustments').isVisible(), true);
    await page.getByRole('button', { name: '重置假设' }).click();
    assert.equal(await page.locator('#adjustments').isVisible(), false);
    assert.equal(await page.locator('input').nth(2).inputValue(), '95');
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.match((await proposals(page))[0], /全部渠道 · 2026-09 · 目标 · %：95$/);
    await page.locator('input').nth(2).fill('90');
    const reopened = await open();
    try { assert.equal(await reopened.locator('input').nth(2).inputValue(), '95'); } finally { await reopened.close(); }
  } finally { await page.close(); }
});

test('missing and zero assumptions remain distinct in calculations and proposals', async () => {
  const page = await open();
  try {
    await page.locator('input').nth(2).fill('');
    await selectTab(page, '底表');
    assert.match(await page.locator('td[data-cell-id="gap-2"]').textContent(), /^—/);
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.match((await proposals(page))[0], /全部渠道 · 2026-09 · 目标 · %：—$/);
    await page.locator('input').nth(2).fill('0');
    assert.match(await page.locator('td[data-cell-id="gap-2"]').textContent(), /^94\.462541/);
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.match((await proposals(page))[1], /全部渠道 · 2026-09 · 目标 · %：0$/);
    await page.locator('input').nth(2).fill('90.123456789');
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.match((await proposals(page))[2], /全部渠道 · 2026-09 · 目标 · %：90\.123456789$/);
  } finally { await page.close(); }
});

test('the bridge limit never silently drops or truncates current conditions', async () => {
  const data = dataset(); data.rows.forEach(row => { row.label = row.label.repeat(600); });
  const page = await open(data);
  try {
    await page.getByRole('button', { name: '按当前条件继续分析' }).click();
    assert.deepEqual(await proposals(page), []);
    assert.equal(await page.locator('#followup-status').isVisible(), true);
    assert.match(await page.locator('#followup-status').textContent(), /无法完整加入/);
  } finally { await page.close(); }
});


test('scatter uses container coordinates and stable font size across narrow widths', async () => {
  const data = dataset();
  data.chart = {kind:'scatter',xColumn:'actual',yColumn:'target'};
  data.rows.forEach((row,i)=>{row.label=`渠道名称很长的测试项目${i+1}`});
  const page=await open(data);
  try {
    await page.setViewportSize({width:1000,height:900});
    for(const width of [360,480,760]) {
      await page.evaluate(width=>{document.body.style.width=`${width}px`},width);
      await page.waitForFunction(width=>document.querySelector('svg').viewBox.baseVal.width===width-Number.parseFloat(getComputedStyle(document.body).paddingLeft)-Number.parseFloat(getComputedStyle(document.body).paddingRight),width);
      const result=await page.evaluate(()=>{const svg=document.querySelector('svg'),label=svg.querySelector('text'),matrix=svg.getScreenCTM();return {font:parseFloat(getComputedStyle(label).fontSize)*matrix.a,width:svg.getBoundingClientRect().width,viewWidth:svg.viewBox.baseVal.width,legend:document.querySelectorAll('.scatter-legend li').length}});
      assert.equal(result.font,11);
      assert.equal(result.width,result.viewWidth);
      assert.equal(result.legend,3);
    }
  } finally { await page.close(); }
});


test('hidden tables are materialized on demand and do not retain stale scenario values', async () => {
  const page=await open();
  try {
    assert.equal(await page.locator('#table td').count(),0);
    await page.locator('input').nth(2).fill('90');
    assert.equal(await page.locator('#table td').count(),0);
    await selectTab(page,'底表');
    assert.match(await page.locator('td[data-cell-id="target-2"]').textContent(),/^90/);
    await selectTab(page,'图表');
    await page.locator('input').nth(2).fill('88');
    await selectTab(page,'底表');
    assert.match(await page.locator('td[data-cell-id="target-2"]').textContent(),/^88/);
    assert.match(await page.locator('td[data-cell-id="gap-2"]').textContent(),/^6\.462541/);
  } finally { await page.close(); }
});
