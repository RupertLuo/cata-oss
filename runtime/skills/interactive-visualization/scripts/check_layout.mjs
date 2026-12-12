#!/usr/bin/env node
// Reusable offline layout checks. No model call, server, download or automatic retry.
import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

async function bounded(work, timeoutMs) {
  let timer;
  try { return await Promise.race([work, new Promise((_, reject) => { timer=setTimeout(()=>reject(new Error('页面检查超时')),timeoutMs); })]); }
  finally { clearTimeout(timer); }
}

export async function checkLayout({ html, chromium, output, widths = [360, 480, 760], themes = ['light', 'dark'], executablePath, timeoutMs = 10000 }) {
  if(!widths.length||widths.length>5||widths.some(w=>!Number.isInteger(w)||w<240||w>1920)||!themes.length||themes.length>2||themes.some(t=>!['light','dark'].includes(t))) throw new Error('检查尺寸或主题无效');
  if (Buffer.byteLength(html) > 1048576) throw new Error('HTML 超出 1 MiB 上限');
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const results = [];
  const started = performance.now();
  try {
    // Serial pages keep memory bounded; the wide outer viewport catches window-width assumptions.
    for (const width of widths) for (const theme of themes) {
      const context = await browser.newContext({ viewport: { width: Math.max(1000, width + 40), height: 850 }, colorScheme: theme });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await context.route('**/*', route => route.abort());
      try {
        page.setDefaultTimeout(timeoutMs);
        await page.setContent('<body style="margin:0"><iframe title="预览" sandbox="allow-scripts" style="border:0;height:720px"></iframe></body>');
        await page.locator('iframe').evaluate((element, { html, width }) => { element.style.width = `${width}px`; element.srcdoc = html; }, { html, width });
        const frame = await page.locator('iframe').contentFrame();
        await frame.locator('body').waitFor();
        await bounded(frame.locator('body').evaluate(async () => { await document.fonts.ready; await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); }), timeoutMs);
        const metrics = await bounded(frame.locator('body').evaluate(() => {
          const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
          const box = e => { const r = e.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
          const overlaps = (a,b) => Math.min(a.right,b.right)-Math.max(a.left,b.left)>2 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>2;
          const controls = [...document.querySelectorAll('button,input,select,textarea')].filter(visible).map(e => ({ label: e.getAttribute('aria-label') || e.textContent?.trim() || e.tagName, ...box(e) }));
          const issues = [];
          if (document.documentElement.scrollWidth > innerWidth + 1) issues.push('页面发生横向溢出');
          for (let i=0;i<controls.length;i++) {
            if (controls[i].left < -1 || controls[i].right > innerWidth+1) issues.push(`控件超出容器：${controls[i].label}`);
            for(let j=i+1;j<controls.length;j++) if(overlaps(controls[i],controls[j])) issues.push(`控件重叠：${controls[i].label} / ${controls[j].label}`);
          }
          for (const svg of document.querySelectorAll('svg')) {
            if (!visible(svg)) continue;
            const boundary = box(svg), labels = [...svg.querySelectorAll('text')].filter(visible).map(e => ({ label:e.textContent, ...box(e) }));
            labels.forEach((label,i) => {
              if(label.left<boundary.left-1||label.right>boundary.right+1||label.top<boundary.top-1||label.bottom>boundary.bottom+1) issues.push(`图中文字超出画布：${label.label}`);
              for(let j=i+1;j<labels.length;j++) if(overlaps(label,labels[j])) issues.push(`图中文字重叠：${label.label} / ${labels[j].label}`);
            });
          }
          return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, controls: controls.length, issues: [...new Set(issues)] };
        }), timeoutMs);
        const screenshot = `${width}-${theme}.png`;
        await page.locator('iframe').screenshot({ path: join(output, screenshot), timeout: timeoutMs });
        results.push({ width, theme, ...metrics, errors: [...errors], screenshot, passed: metrics.issues.length === 0 && errors.length === 0 });
      } catch (error) {
        results.push({ width, theme, passed: false, errors: [...errors, String(error.message)] });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  const report = { passed: results.every(r=>r.passed), elapsedMs: Math.round(performance.now()-started), results };
  await writeFile(join(output,'layout-report.json'), JSON.stringify(report,null,2));
  return report;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { output: {type:'string'}, widths: {type:'string'}, themes: {type:'string'} } });
  if(positionals.length!==1||!values.output) throw new Error('用法：node check_layout.mjs 文件.html --output 结果目录 [--widths 360,480,760] [--themes light,dark]');
  const widths = (values.widths??'360,480,760').split(',').map(Number), themes=(values.themes??'light,dark').split(',');
  const file = resolve(positionals[0]);
  if((await stat(file)).size>1048576) throw new Error('HTML 超出 1 MiB 上限');
  let playwright;
  if(process.env.CATA_PLAYWRIGHT_MODULE) playwright=await import(pathToFileURL(resolve(process.env.CATA_PLAYWRIGHT_MODULE)).href);
  else { try { playwright=await import('playwright'); } catch { playwright=await import('playwright-core'); } }
  const report = await checkLayout({ html: await readFile(file,'utf8'), chromium: playwright.chromium ?? playwright.default?.chromium, output: resolve(values.output), widths, themes, executablePath: process.env.CATA_CHROMIUM_EXECUTABLE });
  process.stdout.write(JSON.stringify({passed:report.passed,cases:report.results.length,elapsedMs:report.elapsedMs,report:join(resolve(values.output),'layout-report.json')})+'\n');
  if(!report.passed) process.exitCode=1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error=>{ process.stderr.write(`${error.message}\n`);process.exitCode=1; });
