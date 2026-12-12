import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkLayout} from '../scripts/check_layout.mjs';
const {chromium}=await import(process.env.CATA_TEST_PLAYWRIGHT_MODULE||'playwright-core');
const executablePath=process.env.CATA_TEST_CHROMIUM;

test('checker tests true iframe width and reports clipped content and runtime errors', async t=>{
  const output=await mkdtemp(join(tmpdir(),'cata-layout-test-'));t.after(()=>rm(output,{recursive:true,force:true}));
  const pass=await checkLayout({html:'<meta name="viewport" content="width=device-width"><style>body{margin:0}button{max-width:100%}</style><button>切换渠道</button>',chromium,executablePath,output, widths:[360,480,760]});
  assert.equal(pass.passed,true);
  assert.equal(pass.results.length,6);
  assert.deepEqual(pass.results.map(r=>r.width),[360,360,480,480,760,760]);
  const fail=await checkLayout({html:'<div style="width:900px">不应超出窄屏</div><svg width="200" height="100"><text x="180" y="20">超出画布的长标题</text></svg><script>throw Error("fixture failure")</script>',chromium,executablePath,output, widths:[360],themes:['light']});
  assert.equal(fail.passed,false);
  assert.ok(fail.results[0].issues.includes('页面发生横向溢出'));
  assert.ok(fail.results[0].issues.some(x=>x.includes('超出画布')));
  assert.ok(fail.results[0].errors.some(x=>x.includes('fixture failure')));
  assert.equal(JSON.parse(await readFile(join(output,'layout-report.json'),'utf8')).passed,false);
});
