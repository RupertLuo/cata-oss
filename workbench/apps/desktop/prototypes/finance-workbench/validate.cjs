// Browser smoke for the review prototype. Uses an installed Playwright and Chrome.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const output = path.resolve(__dirname, '../../test-results/finance-prototype');
const origin = process.env.PROTOTYPE_URL || 'http://127.0.0.1:8765';

(async () => {
  await fs.mkdir(output, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const errors = [], failedRequests = [], externalRequests = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
    page.on('pageerror', e => errors.push(e.message));
    page.on('response', response => { if (response.status() >= 400) failedRequests.push(response.url()); });
    page.on('request', request => { if (!request.url().startsWith(origin) && !request.url().startsWith('blob:')) externalRequests.push(request.url()); });
    await page.goto(origin);
    await page.evaluate(() => document.fonts.ready);
    await page.getByRole('heading', { name: '收入稳步增长，盈利能力持续改善' }).waitFor();
    await page.screenshot({ path: path.join(output, '01-research.png') });

    await page.getByRole('tab', { name: '底表', exact: true }).click();
    assert.equal(await page.locator('[data-chart-host] .data-table tbody tr').count(), 4);
    await page.getByRole('tab', { name: '图表', exact: true }).click();
    await page.locator('[data-control="forecast"]').uncheck();
    assert.equal(await page.locator('.chart-plot .forecast').count(), 0);
    await page.getByRole('tab', { name: '底表', exact: true }).click();
    assert.equal(await page.locator('[data-chart-host] .data-table tbody tr').count(), 3);
    await page.getByRole('tab', { name: '图表', exact: true }).click();
    await page.locator('[data-control="forecast"]').check();
    await page.locator('[data-control="profit"]').uncheck();
    assert.equal(await page.locator('.bar-profit').count(), 0);
    await page.locator('[data-control="profit"]').check();

    await page.getByRole('button', { name: '查看来源 1', exact: true }).first().click();
    await page.getByRole('button', { name: '标记为已人工核对', exact: true }).click();
    assert.equal(await page.locator('.review-button').getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '查看来源 2', exact: true }).first().click();
    assert.match(await page.locator('.source-status').innerText(), /仅定位到文档/);
    assert.equal(await page.locator('.review-button').getAttribute('aria-pressed'), 'false');
    await page.getByRole('button', { name: '查看来源 1', exact: true }).first().click();
    assert.equal(await page.locator('.review-button').getAttribute('aria-pressed'), 'true');

    await page.locator('.composer-chip[data-action="sources"]').click();
    await page.getByRole('checkbox', { name: '研究假设与访谈笔记', exact: true }).uncheck();
    assert(await page.getByRole('checkbox', { name: '外部行情与财务数据库', exact: true }).isDisabled());
    await page.screenshot({ path: path.join(output, '02-sources.png') });
    await page.getByRole('button', { name: '应用到本任务', exact: true }).click();
    assert.equal(await page.locator('#source-count').innerText(), '2');
    await page.locator('.composer-chip[data-action="sources"]').click();
    assert.equal(await page.getByRole('checkbox', { name: '研究假设与访谈笔记', exact: true }).isChecked(), false);
    await page.getByRole('checkbox', { name: '研究假设与访谈笔记', exact: true }).check();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#source-count').innerText(), '2');

    await page.locator('.composer-chip[data-action="templates"]').click();
    await page.locator('[data-template="word"]').click();
    await page.screenshot({ path: path.join(output, '03-templates.png') });
    await page.getByRole('button', { name: 'Excel', exact: true }).click();
    assert.equal(await page.locator('.template-card').count(), 1);
    await page.locator('[data-template="excel"]').click();
    await page.getByRole('button', { name: '使用此模板', exact: true }).click();
    assert.equal(await page.locator('#template-label').innerText(), 'DCF 估值模型');
    assert.match(await page.locator('#prompt').inputValue(), /DCF 估值模型/);

    await page.getByRole('button', { name: '青岚科技 · DCF 估值', exact: true }).click();
    const before = Number(await page.locator('[data-dcf-value]').innerText());
    await page.getByRole('slider', { name: '折现率 WACC', exact: true }).fill('10');
    assert(Number(await page.locator('[data-dcf-value]').innerText()) < before);
    await page.getByRole('button', { name: '按当前假设继续研究', exact: true }).click();
    assert.match(await page.locator('#prompt').inputValue(), /WACC 10.0%/);
    await page.getByRole('slider', { name: '折现率 WACC', exact: true }).fill('5');
    await page.getByRole('slider', { name: '永续增长率', exact: true }).fill('6');
    assert.equal(await page.locator('[data-dcf-value]').innerText(), '无法计算');
    await page.getByRole('alert').waitFor();
    await page.getByRole('button', { name: '恢复默认假设', exact: true }).click();
    assert.equal(Number(await page.locator('[data-dcf-value]').innerText()), before);
    await page.screenshot({ path: path.join(output, '04-dcf.png') });

    await page.getByRole('button', { name: '展开图表', exact: true }).click();
    await page.locator('#chart-dialog').getByRole('slider', { name: '折现率 WACC', exact: true }).fill('11');
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('slider', { name: '折现率 WACC', exact: true }).inputValue(), '11');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载底表', exact: true }).click();
    const download = await downloadPromise;
    const csv = await fs.readFile(await download.path(), 'utf8');
    assert.match(csv, /虚构/); assert.match(csv, /WACC/); assert.match(csv, /11/);
    await page.locator('#prompt').fill('<img src=x onerror=alert(1)> 原型输入');
    await page.getByRole('button', { name: '发送演示消息', exact: true }).click();
    assert.equal(await page.locator('.user-message img[src="x"]').count(), 0);
    assert.match(await page.locator('#conversation-content > .source-warning').innerText(), /未连接模型/);

    await page.getByRole('button', { name: '青岚科技 · 公司研究', exact: true }).click();
    await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
    await page.screenshot({ path: path.join(output, '05-dark.png') });
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'catalyst-dark');
    await page.getByRole('button', { name: '切换浅色主题', exact: true }).click();
    await page.getByRole('button', { name: '关闭预览', exact: true }).click();
    await page.getByRole('button', {name:'创建 PPT',exact:true}).click();
    assert(await page.getByRole('button', {name:'下一步',exact:true}).isDisabled());
    await page.screenshot({path:path.join(output,'07-question.png')});
    await page.getByRole('radio', {name:/客户会前介绍/}).check();
    await page.getByRole('button', {name:'下一步',exact:true}).click();
    assert(await page.getByRole('button', {name:'提交回答',exact:true}).isDisabled());
    await page.getByRole('button', {name:/机构简洁模板/}).click();
    await page.screenshot({path:path.join(output,'08-template-question.png')});
    await page.getByRole('button', {name:'提交回答',exact:true}).click();
    assert.match(await page.locator('.question-card').innerText(),/客户会前介绍 · 机构简洁模板/);
    await page.locator('.sample-slide').waitFor();
    await page.screenshot({path:path.join(output,'09-ppt-preview.png')});
    await page.getByRole('button', {name:'创建 PPT',exact:true}).click();
    await page.getByRole('radio', {name:/其他用途/}).check();
    await page.getByRole('button', {name:'下一步',exact:true}).click();
    assert.equal(await page.locator('.answer-options').count(),1);
    await page.getByRole('textbox', {name:'补充用途',exact:true}).fill('董事会讨论 <img src=x>');
    await page.getByRole('button', {name:'下一步',exact:true}).click();
    await page.getByRole('button', {name:/智能设计/}).click();
    await page.getByRole('button', {name:'提交回答',exact:true}).click();
    assert.match(await page.locator('.question-card').innerText(),/董事会讨论 <img src=x>/);
    assert.equal(await page.locator('.question-card img[src=x]').count(),0);
    await page.getByRole('button', {name:'创建 PPT',exact:true}).click();
    await page.getByRole('button', {name:'稍后决定',exact:true}).click();
    assert.equal(await page.locator('.question-card').count(),0);
    await page.getByRole('button', {name:'关闭预览',exact:true}).click();
    const layoutResults=[];
    for(const width of [1440,1024,768,390,360]) {
      await page.setViewportSize({width,height:900});
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth), `overflow at ${width}`);
      await page.locator('.composer-chip[data-action="templates"]').click();
      assert(await page.evaluate(()=>document.querySelector('#templates-dialog').scrollWidth<=document.querySelector('#templates-dialog').clientWidth), `template overflow at ${width}`);
      await page.keyboard.press('Escape');
      layoutResults.push({width,overflow:false});
    }
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:path.join(output,'06-mobile.png')});
    await page.getByRole('button', { name:'查看来源 1',exact:true }).first().click();
    assert(await page.getByRole('button',{name:'关闭证据面板'}).isVisible());
    await page.getByRole('button',{name:'关闭证据面板'}).click();
    await page.setViewportSize({width:1440,height:1000});
    await page.getByRole('button', { name: '青岚科技 · 公司研究', exact: true }).click();
    await page.screenshot({path:path.join(output,'01-research.png')});
    assert.deepEqual(errors,[]);assert.deepEqual(failedRequests,[]);assert.deepEqual(externalRequests,[]);
    const result={passed:true,flows:['chart/table/legend','source citations and manual review','source selection and cancellation','template filters and draft','DCF monotonicity, invalid input and reset','expanded shared state','CSV provenance','safe text input','light/dark','responsive layouts','PPT questions, required choices, free text, cancellation and preview'],layoutResults,errors,failedRequests,externalRequests};
    await fs.writeFile(path.join(output,'validation.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify(result,null,2));
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
