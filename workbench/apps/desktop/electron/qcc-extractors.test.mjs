import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { JSDOM } from "jsdom";

const SCRIPT_ROOT = fileURLToPath(new URL("../../../crates/selected-channel/src/followed_companies/scripts/", import.meta.url));

test("login extractor distinguishes authenticated, logged-out, captcha, and rate-limited pages", () => {
  const fixtures = [
    ['<main data-qcc-authenticated="true"><a href="/user/center">个人中心</a></main>', "logged_in"],
    // A logged-in header still carries stray login links (footer / switch account);
    // real user-session markers must win over them.
    ['<footer><a href="/user_login">登录</a></footer><header><div class="qcc-header-user-vip">VIP企业套餐</div><div class="message-badge">12</div></header>', "logged_in"],
    ['<main><a href="/user_login">登录</a></main>', "logged_out"],
    ['<main><div id="captcha">请完成真人验证</div></main>', "captcha"],
    ['<title>用户验证 - 企查查</title><main></main>', "captcha"],
    ['<main><h1>访问过于频繁</h1><p>请稍后再试</p></main>', "rate_limited"],
  ];
  for (const [html, state] of fixtures) {
    const result = evaluate("login_status.js", html, "https://www.qcc.com/")();
    assert.equal(result.state, state);
    assert.equal(result.origin, "https://www.qcc.com");
  }
});

test("login extractor does not mistake public MCP auth links for a logged-out session", () => {
  const html = `
    <header>
      <a href="https://www.qcc.com/web/cms/mcp-auth?source=websiteHeader">企查查MCP</a>
      <div class="qcc-header-user-avatar"></div>
      <div class="user-box-footer">退出登录</div>
    </header>`;

  const result = evaluate("login_status.js", html, "https://www.qcc.com/")();

  assert.equal(result.state, "logged_in");
});

test("identity extractor exposes an abnormal origin for fail-closed workflow validation", () => {
  const extract = evaluate(
    "company_identity.js",
    '<h1>测试公司</h1><div>统一社会信用代码：91310000TEST</div>',
    "https://evil.example/firm/unsafe.html",
  );

  assert.equal(extract().origin, "https://evil.example");
});

test("search extractor returns ten confirmed fields without executable input", () => {
  const dom = new JSDOM(searchFixtureHtml({ count: 12 }), {
    runScripts: "outside-only",
    url: "https://www.qcc.com/web/search?key=test",
  });
  const extract = dom.window.eval(`(${readScript("search_results.js")})`);
  const extraction = extract();
  const result = extraction.candidates;

  assert.equal(extraction.state, "results");
  assert.equal(result.length, 10);
  assert.deepEqual(
    Object.keys(result[0]).sort(),
    ["establishedOn", "legalRepresentative", "name", "qccUrl", "region", "registeredCapital", "status", "unifiedSocialCreditCode"].sort(),
  );
  assert.equal(result[0].name.length, 200);
  assert.equal(result[0].legalRepresentative, "张三");
  assert.equal(result[0].registeredCapital, "1000万元人民币");
  assert.equal(result[0].establishedOn, "2020-01-02");
  assert.equal(result[0].region, "上海市");
  assert.equal(result[0].unifiedSocialCreditCode, "91310000677833266F");
});

test("search extractor keeps a candidate whose credit code is absent", () => {
  const html = `
    <div class="maininfo">
      <a class="title copy-value" href="/firm/key.html">测试公司</a>
      <span class="status">存续</span>
    </div>`;

  const result = evaluate("search_results.js", html, "https://www.qcc.com/web/search?key=test")();

  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].unifiedSocialCreditCode, null);
});

test("search extractor returns an empty list for a confirmed empty page", () => {
  const extract = evaluate("search_results.js", '<div class="search-empty">暂无搜索结果</div>', "https://www.qcc.com/web/search?key=none");
  assert.deepEqual(plain(extract()), { state: "empty", candidates: [] });
});

test("search extractor rejects an empty page without explicit empty-state evidence", () => {
  const extract = evaluate("search_results.js", "<main></main>", "https://www.qcc.com/web/search?key=none");
  assert.throws(() => extract());
});

test("company identity truncates fields and derives the key only from the current firm URL", () => {
  const name = "企".repeat(300);
  const extract = evaluate(
    "company_identity.js",
    `<h1>${name}</h1><section data-qcc-module="registration"><table><tr><td>统一社会信用代码</td><td>91310000TEST</td></tr></table></section>`,
    "https://www.qcc.com/firm/abcDEF_123.html",
  );
  const result = extract();

  assert.equal(result.companyName.length, 200);
  assert.equal(result.unifiedSocialCreditCode, "91310000TEST");
  assert.equal(result.qccKeyNo, "abcDEF_123");
  assert.equal(result.origin, "https://www.qcc.com");
});

test("direct extractor returns only the five in-scope modules with bounded structured fields", () => {
  const html = `
    <section data-qcc-module="overview"><h3>企业概况</h3><dl><dt>经营状态</dt><dd>存续</dd><dt>简介</dt><dd>${"长".repeat(900)}</dd></dl></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><table><tr><td>法定代表人</td><td><a>张三</a></td><td>注册资本</td><td>1000万元人民币</td></tr></table></section>
    <section data-qcc-module="risk_overview"><h3>风险概览</h3><div data-label="自身风险" data-value="2"></div></section>
    <section data-qcc-module="actual_controller"><h3>实际控制人</h3><table>
      <tr><th>实际控制人</th><th>直接持股比例</th></tr>
      <tr><td><span class="name"><a>李四</a></span><span class="app-war-link-count">3</span></td><td>80%</td></tr>
    </table></section>
    <section data-qcc-module="peer_analysis"><h3>同业分析</h3><dl><dt>行业</dt><dd>软件和信息技术服务业</dd></dl></section>
    <section data-qcc-module="financial"><h3>财务数据</h3><p>不在本期范围</p></section>`;
  const extract = evaluate("direct_modules.js", html, "https://www.qcc.com/firm/key.html");
  const result = extract();

  assert.deepEqual(Object.keys(result).sort(), ["actualController", "overview", "peerAnalysis", "registration", "riskOverview"].sort());
  assert.equal(result.overview.moduleTitle, "企业概况");
  assert.equal(result.overview.state, "ready");
  assert.equal(result.registration.state, "ready");
  assert.equal(result.riskOverview.state, "ready");
  assert.equal(result.actualController.state, "ready");
  assert.equal(result.peerAnalysis.state, "ready");
  assert.equal(result.overview.fields.find((field) => field.label === "简介").value.length, 900);
  assert.equal(result.registration.fields.find((field) => field.label === "法定代表人").value, "张三");
  assert.equal(result.riskOverview.fields[0].value, "2");
  assert.deepEqual(plain(result.actualController.fields), [
    { key: "controller.0.name", label: "实际控制人", value: "李四" },
    { key: "controller.0.relatedCompaniesCount", label: "关联企业数", value: "3" },
    { key: "controller.0.directShareholdingRatio", label: "直接持股比例", value: "80%" },
  ]);
});

test("module preparation expands only direct-module controls and extraction keeps full clean values", async () => {
  const introduction = "长篇简介".repeat(300);
  const dom = new JSDOM(`
    <button id="outside">展开全文</button>
    <section data-qcc-module="overview"><h3>企业概况</h3><dl>
      <dt>电话</dt><dd><span class="phone">021-12345678</span><button class="more">更多2</button></dd>
      <dt>简介</dt><dd>${introduction}<button>展开全文</button></dd>
    </dl></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><div data-label="法定代表人" data-value="张三 复制"></div></section>`,
  { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  let outsideClicks = 0;
  dom.window.document.querySelector("#outside").addEventListener("click", () => outsideClicks += 1);
  dom.window.document.querySelector(".more").addEventListener("click", () => {
    dom.window.document.querySelector(".phone").textContent = "021-12345678 021-87654321 复制";
  });
  const prepare = dom.window.eval(`(${readScript("prepare_module_content.js")})`);
  const extract = dom.window.eval(`(${readScript("direct_modules.js")})`);

  const prepared = await prepare({ module: "direct" });
  const result = plain(extract());

  assert.equal(prepared.clicked, 2);
  assert.equal(outsideClicks, 0);
  assert.equal(
    result.overview.fields.find((field) => field.key === "phone").value,
    "021-12345678 021-87654321",
  );
  assert.equal(result.overview.fields.find((field) => field.key === "introduction").value, introduction);
  assert.equal(result.registration.fields.find((field) => field.key === "legalRepresentative").value, "张三");
});

test("module preparation uses the current heading layout and rejects content that never stabilizes", async () => {
  const dom = new JSDOM(`
    <button id="outside">更多</button>
    <section><h3>股东信息 1</h3><span class="pulse">A</span><button>展开</button>
      <table><tr><th>股东名称</th></tr><tr><td>甲公司</td></tr></table>
    </section>`,
  { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  let now = 0;
  let pulse = false;
  dom.window.Date.now = () => now;
  dom.window.setTimeout = (callback, delay) => {
    now += delay;
    pulse = !pulse;
    dom.window.document.querySelector(".pulse").textContent = pulse ? "A" : "B";
    dom.window.queueMicrotask(callback);
    return 1;
  };
  const prepare = dom.window.eval(`(${readScript("prepare_module_content.js")})`);

  await assert.rejects(() => prepare({ module: "shareholders" }), /did not stabilize/);
  assert.equal(dom.window.document.querySelector("#outside").dataset.clicked, undefined);
});

test("direct extractor reads the current QCC summary and registration layout", () => {
  const result = plain(evaluate(
    "direct_modules.js",
    currentFirmFixtureHtml(),
    "https://www.qcc.com/firm/15e925fd3c101cc4a152bcc89a91.html",
  )());

  assert.equal(result.overview.moduleTitle, "基本信息");
  assert.equal(result.overview.state, "ready");
  assert.equal(result.overview.fields.find((field) => field.key === "companyName").value, "宁德时代新能源科技股份有限公司");
  assert.equal(result.overview.fields.find((field) => field.key === "status").value, "存续");
  assert.equal(result.overview.fields.find((field) => field.key === "unifiedSocialCreditCode").value, "91350900587527783P");
  assert.equal(result.registration.moduleTitle, "工商信息");
  assert.equal(result.registration.state, "ready");
  assert.equal(result.registration.fields.find((field) => field.key === "legalRepresentative").value, "曾毓群");
  assert.equal(result.riskOverview.fields.find((field) => field.key === "ownRisk").value, "126");
  assert.equal(result.riskOverview.fields.find((field) => field.key === "relatedRisk").value, "334");
  assert.equal(result.peerAnalysis.fields.find((field) => field.key === "industry").value, "电气机械和器材制造业");
  assert.equal(result.peerAnalysis.fields.find((field) => field.key === "nationalRanking").value, "超过全国99%的同行企业");
  assert.equal(result.peerAnalysis.fields.find((field) => field.key === "provincialRanking").value, "超过本省99%的同行企业");
});

test("direct extractor gates mandatory modules and requires DOM evidence for every module", () => {
  const full = `
    <section data-qcc-module="overview"><h3>企业概况</h3><div data-label="经营状态" data-value="存续"></div></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><div data-label="法定代表人" data-value="张三"></div></section>
    <section data-qcc-module="risk_overview"><h3>风险概览</h3><div data-label="自身风险" data-value="2"></div></section>
    <section data-qcc-module="actual_controller"><h3>实际控制人</h3><div data-qcc-empty="true">暂无数据</div></section>
    <section data-qcc-module="peer_analysis"><h3>同业分析</h3><div data-qcc-empty="true">暂无信息</div></section>`;
  for (const module of ["overview", "registration"]) {
    const html = full.replace(new RegExp(`<section data-qcc-module="${module}">[\\s\\S]*?</section>`), "");
    const extract = evaluate("direct_modules.js", html, "https://www.qcc.com/firm/key.html");
    assert.throws(() => extract(), `missing ${module} must fail closed`);
  }

  for (const mandatory of ["overview", "registration"]) {
    const title = mandatory === "overview" ? "企业概况" : "工商信息";
    const permissionHtml = full.replace(
      new RegExp(`<section data-qcc-module="${mandatory}">[\\s\\S]*?</section>`),
      `<section data-qcc-module="${mandatory}"><h3>${title}</h3><p>开通SVIP后查看</p></section>`,
    );
    assert.throws(() => evaluate("direct_modules.js", permissionHtml, "https://www.qcc.com/firm/key.html")());

    const emptyHtml = full.replace(
      new RegExp(`<section data-qcc-module="${mandatory}">[\\s\\S]*?</section>`),
      `<section data-qcc-module="${mandatory}"><h3>${title}</h3><div data-qcc-empty="true">暂无数据</div></section>`,
    );
    assert.throws(() => evaluate("direct_modules.js", emptyHtml, "https://www.qcc.com/firm/key.html")());
  }
});

test("direct extractor preserves independent optional module states", () => {
  const html = `
    <section data-qcc-module="overview"><h3>企业概况</h3><div data-label="经营状态" data-value="存续"></div></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><div data-label="法定代表人" data-value="张三"></div></section>
    <section data-qcc-module="risk_overview"><h3>风险概览</h3><p>开通SVIP后查看</p></section>
    <section data-qcc-module="actual_controller"><h3>实际控制人</h3><div data-qcc-empty="true">暂无数据</div></section>
    <section data-qcc-module="peer_analysis"><h3>同业分析</h3><div data-label="行业" data-value="软件业"></div></section>`;
  const result = plain(evaluate("direct_modules.js", html, "https://www.qcc.com/firm/key.html")());

  assert.deepEqual(result.riskOverview, { moduleTitle: "风险概览", state: "unavailable", fields: [] });
  assert.deepEqual(result.actualController, { moduleTitle: "实际控制人", state: "empty", fields: [] });
  assert.equal(result.peerAnalysis.state, "ready");
  assert.equal(result.peerAnalysis.fields[0].value, "软件业");
  assert.equal(result.overview.fields[0].value, "存续");
  assert.equal(result.registration.fields[0].value, "张三");
});

test("direct extractor isolates safely observed optional extraction failures", () => {
  const html = `
    <section data-qcc-module="overview"><h3>企业概况</h3><div data-label="经营状态" data-value="存续"></div></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><div data-label="法定代表人" data-value="张三"></div></section>
    <section data-qcc-module="actual_controller"><p>模块位置存在但标题缺失</p></section>
    <section data-qcc-module="peer_analysis"><h3>同业分析</h3></section>`;
  const result = plain(evaluate("direct_modules.js", html, "https://www.qcc.com/firm/key.html")());

  assert.deepEqual(result.riskOverview, { moduleTitle: null, state: "failed", fields: [] });
  assert.deepEqual(result.actualController, { moduleTitle: null, state: "failed", fields: [] });
  assert.deepEqual(result.peerAnalysis, { moduleTitle: "同业分析", state: "failed", fields: [] });
  assert.equal(result.overview.state, "ready");
  assert.equal(result.registration.state, "ready");
});

test("direct extractor rejects a 101st structured field instead of truncating", () => {
  const fields = Array.from({ length: 101 }, (_, index) => `<div data-label="字段${index}" data-value="值${index}"></div>`).join("");
  const html = `
    <section data-qcc-module="overview"><h3>企业概况</h3><div data-label="经营状态" data-value="存续"></div></section>
    <section data-qcc-module="registration"><h3>工商信息</h3><div data-label="法定代表人" data-value="张三"></div></section>
    <section data-qcc-module="risk_overview"><h3>风险概览</h3>${fields}</section>
    <section data-qcc-module="actual_controller"><h3>实际控制人</h3><div data-qcc-empty="true">暂无数据</div></section>
    <section data-qcc-module="peer_analysis"><h3>同业分析</h3><div data-qcc-empty="true">暂无信息</div></section>`;

  assert.throws(() => evaluate("direct_modules.js", html, "https://www.qcc.com/firm/key.html")());
});

test("table extractor returns bounded standard rows and complete pagination evidence", () => {
  const html = `
    <section data-qcc-module="shareholders" data-public-total="12" data-page-marker="1/2">
      <h3>股东信息 12</h3>
      <table><thead><tr><th>序号</th><th>股东名称</th><th>持股比例</th></tr></thead>
        <tbody>
          <tr><td>1</td><td><span class="name"><a>甲公司</a></span><span class="app-tdcoy-tags"><span class="ntag">大股东</span></span><span class="app-war-link-count">2</span></td><td>60%</td></tr>
          <tr><td>2</td><td><span class="name"><a>${"乙".repeat(300)}</a></span></td><td>40%</td></tr>
        </tbody></table>
      <button data-qcc-page-next>下一页</button>
    </section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");
  const result = extract({ module: "shareholders" });

  assert.deepEqual(
    plain(result.headers),
    ["序号", "股东名称", "股东标签", "关联企业数", "持股比例"],
  );
  assert.deepEqual(plain(result.rows[0]), ["1", "甲公司", "大股东", "2", "60%"]);
  assert.equal(result.rows[1][1].length, 200);
  assert.equal(result.publicTotal, 12);
  assert.equal(result.pageMarker, "1/2");
  assert.equal(result.hasNext, true);
  assert.equal(result.nextDisabled, false);
  assert.equal(result.moduleTitle, "股东信息");
});

test("table extractor removes only known trailing interface controls from cells", () => {
  const html = `
    <section data-qcc-module="shareholders" data-public-total="1" data-page-marker="1/1">
      <h3>股东信息 1</h3>
      <table><thead><tr><th>序号</th><th>股东名称</th><th>关联产品/机构</th></tr></thead>
        <tbody><tr><td>1</td><td><span class="name">更多科技有限公司</span></td><td>真实机构 复制 更多2</td></tr></tbody></table>
    </section>`;
  const result = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html")({ module: "shareholders" });

  assert.deepEqual(
    plain(result.rows),
    [["1", "更多科技有限公司", "", "", "真实机构"]],
  );
});

test("table extractor reads current QCC module count and numeric pagination", () => {
  const result = evaluate(
    "table_module_page.js",
    currentTableFixtureHtml(),
    "https://www.qcc.com/firm/key.html",
  )({ module: "outward_investments" });

  assert.equal(result.moduleTitle, "对外投资");
  assert.equal(result.publicTotal, 153);
  assert.equal(result.pageMarker, "1/16");
  assert.equal(result.hasNext, true);
  assert.equal(result.nextDisabled, false);
  assert.deepEqual(plain(result.rows[0]), ["1", "苏州天华新能源科技股份有限公司", "在业"]);
});

test("table extractor treats a complete module without pagination as one page", () => {
  const rows = Array.from({ length: 8 }, (_, index) => `<tr><td>${index + 1}</td><td>分支机构${index + 1}</td></tr>`).join("");
  const html = `<section><h3>分支机构 8</h3><table><thead><tr><th>序号</th><th>企业名称</th></tr></thead><tbody>${rows}</tbody></table></section>`;
  const result = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html")({ module: "branches" });

  assert.equal(result.publicTotal, 8);
  assert.equal(result.pageMarker, "1/1");
  assert.equal(result.hasNext, false);
  assert.equal(result.nextDisabled, true);
});

test("table extractor reads QCC direct rows and repeated heading totals", () => {
  const dom = new JSDOM(`<section><h3>控制企业<span>619</span> 619</h3>
    <table><thead><tr><th>序号</th><th>控制企业名称</th><th>状态</th></tr></thead>
      <tbody><tr><td>1</td><td>时代资源集团（厦门）有限公司</td><td>存续</td></tr></tbody></table>
    <ul class="pagination"><li class="active"><a>1</a></li><li><a>2</a></li><li><a>&gt;</a></li><li><a>...62</a></li></ul>
  </section>`, { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  const table = dom.window.document.querySelector("table");
  const rows = Array.from(table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr"));
  table.querySelector("thead").remove();
  table.querySelector("tbody").remove();
  table.append(...rows);
  const extract = dom.window.eval(`(${readScript("table_module_page.js")})`);
  const result = extract({ module: "controlled_companies" });

  assert.equal(result.moduleTitle, "控制企业");
  assert.equal(result.publicTotal, 619);
  assert.equal(result.pageMarker, "1/62");
  assert.deepEqual(plain(result.headers), ["序号", "控制企业名称", "状态"]);
  assert.deepEqual(plain(result.rows), [["1", "时代资源集团（厦门）有限公司", "存续"]]);
});

test("table extractor expands QCC change-record before and after cells", () => {
  const dom = new JSDOM(`<section><h3>变更记录91</h3>
    <table><thead><tr><th>序号</th><th>变更日期</th><th>变更项目</th><th>变更前</th><th>变更后</th></tr></thead>
      <tbody><tr><td>1</td><td>2026-06-30</td><td>注册资本变更</td><td><table><tr><td>440339.491100万元</td><td>456360.836500万元</td></tr></table></td></tr></tbody></table>
    <ul class="pagination"><li class="active"><a>1</a></li><li><a>2</a></li><li><a>&gt;</a></li><li><a>...10</a></li></ul>
  </section>`, { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  const table = dom.window.document.querySelector("section > table");
  const rows = Array.from(table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr"));
  table.querySelector("thead").remove();
  table.querySelector("tbody").remove();
  table.append(...rows);
  const extract = dom.window.eval(`(${readScript("table_module_page.js")})`);
  const result = extract({ module: "change_records" });

  assert.deepEqual(plain(result.rows), [[
    "1", "2026-06-30", "注册资本变更", "440339.491100万元", "456360.836500万元",
  ]]);
});

test("table extractor represents an empty standard table without inventing rows", () => {
  const html = `
    <section data-qcc-module="branches" data-public-total="0" data-page-marker="1/1">
      <h3>分支机构 0</h3><table><thead><tr><th>名称</th></tr></thead><tbody></tbody></table>
      <button data-qcc-page-next disabled>下一页</button>
    </section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");
  const result = extract({ module: "branches" });

  assert.deepEqual(plain(result.rows), []);
  assert.equal(result.publicTotal, 0);
  assert.equal(result.hasNext, true);
  assert.equal(result.nextDisabled, true);
});

test("table extractor represents an omitted QCC zero-count module as empty", () => {
  const html = `<nav class="sub-nav"><a class="item">股东信息 1</a><a class="item">分支机构 0</a></nav>
    <section><h3>股东信息</h3><table><tr><th>名称</th></tr><tr><td>甲公司</td></tr></table></section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");

  assert.deepEqual(plain(extract({ module: "branches" })), {
    state: "ready",
    module: "branches",
    moduleTitle: "分支机构",
    headers: [],
    rows: [],
    publicTotal: 0,
    pageMarker: "1/1",
    hasNext: false,
    nextDisabled: true,
  });
});

test("table extractor tags an explicitly permission-gated identified module as unavailable", () => {
  const html = `
    <section data-qcc-module="shareholders">
      <h3>股东信息</h3><p>开通SVIP后查看</p>
    </section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");

  assert.deepEqual(plain(extract({ module: "shareholders" })), {
    state: "unavailable",
    module: "shareholders",
    moduleTitle: "股东信息",
  });

  const wrongTitle = `<section data-qcc-module="shareholders"><h3>控制企业</h3><p>开通SVIP后查看</p></section>`;
  assert.throws(() => evaluate("table_module_page.js", wrongTitle, "https://www.qcc.com/firm/key.html")({ module: "shareholders" }));
});

test("table extractor rejects row and column overflow instead of slicing", () => {
  const rows = Array.from({ length: 201 }, (_, index) => `<tr><td>公司${index}</td></tr>`).join("");
  const rowOverflow = `<section data-qcc-module="shareholders" data-public-total="201" data-page-marker="1/1">
    <h3>股东信息 201</h3><table><thead><tr><th>名称</th></tr></thead><tbody>${rows}</tbody></table></section>`;
  const rowExtract = evaluate("table_module_page.js", rowOverflow, "https://www.qcc.com/firm/key.html");
  assert.throws(() => rowExtract({ module: "shareholders" }));

  const headers = Array.from({ length: 51 }, (_, index) => `<th>列${index}</th>`).join("");
  const cells = Array.from({ length: 51 }, (_, index) => `<td>值${index}</td>`).join("");
  const columnOverflow = `<section data-qcc-module="shareholders" data-public-total="1" data-page-marker="1/1">
    <h3>股东信息 1</h3><table><thead><tr>${headers}</tr></thead><tbody><tr>${cells}</tr></tbody></table></section>`;
  const columnExtract = evaluate("table_module_page.js", columnOverflow, "https://www.qcc.com/firm/key.html");
  assert.throws(() => columnExtract({ module: "shareholders" }));
});

test("table extractor requires public total evidence", () => {
  const html = `<section data-qcc-module="shareholders" data-page-marker="1/1">
    <h3>股东信息</h3><table><thead><tr><th>名称</th></tr></thead><tbody><tr><td>甲公司</td></tr></tbody></table></section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");
  assert.throws(() => extract({ module: "shareholders" }));
});

test("table extractor reports the observed DOM title instead of the requested title", () => {
  const html = `<section data-qcc-module="shareholders" data-public-total="1" data-page-marker="1/1">
    <h3>控制企业 1</h3><table><thead><tr><th>名称</th></tr></thead><tbody><tr><td>甲公司</td></tr></tbody></table></section>`;
  const extract = evaluate("table_module_page.js", html, "https://www.qcc.com/firm/key.html");
  assert.equal(extract({ module: "shareholders" }).moduleTitle, "控制企业");
});

test("advance script clicks only the fixed next control inside the requested module", async () => {
  const html = `
    <button id="outside">下一页</button>
    <a id="outside-symbol">&gt;</a>
    <section data-qcc-module="change_records" data-page-marker="2/3">
      <h3>变更记录</h3><button data-qcc-page-next>下一页</button>
    </section>`;
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  let insideClicks = 0;
  let outsideClicks = 0;
  let outsideSymbolClicks = 0;
  dom.window.document.querySelector("[data-qcc-page-next]").addEventListener("click", () => {
    insideClicks += 1;
    dom.window.document.querySelector("section").setAttribute("data-page-marker", "3/3");
  });
  dom.window.document.querySelector("#outside").addEventListener("click", () => outsideClicks += 1);
  dom.window.document.querySelector("#outside-symbol").addEventListener("click", () => outsideSymbolClicks += 1);
  const advance = dom.window.eval(`(${readScript("advance_table_page.js")})`);

  assert.deepEqual(plain(await advance({ module: "change_records" })), {
    clicked: true,
    module: "change_records",
    pageMarkerBefore: "2/3",
    nextDisabled: false,
  });
  assert.equal(insideClicks, 1);
  assert.equal(outsideClicks, 0);
  assert.equal(outsideSymbolClicks, 0);
  assert.throws(() => advance({ module: "financial" }));
});

test("advance script waits for the numeric current page to change", async () => {
  const html = `<a id="outside-symbol">&gt;</a>${currentTableFixtureHtml()}`;
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://www.qcc.com/firm/key.html" });
  let insideClicks = 0;
  let outsideClicks = 0;
  const controls = dom.window.document.querySelectorAll("a");
  controls[0].addEventListener("click", () => outsideClicks += 1);
  Array.from(dom.window.document.querySelectorAll("section a")).find((control) => control.textContent.trim() === ">")
    .addEventListener("click", () => {
      insideClicks += 1;
      dom.window.setTimeout(() => {
        const active = dom.window.document.querySelector(".pagination .active");
        active.classList.remove("active");
        active.nextElementSibling.classList.add("active");
      }, 20);
      dom.window.setTimeout(() => {
        dom.window.document.querySelector("tbody tr").innerHTML = "<td>2</td><td>第二页企业</td><td>存续</td>";
      }, 120);
    });
  const advance = dom.window.eval(`(${readScript("advance_table_page.js")})`);
  const startedAt = Date.now();

  assert.deepEqual(plain(await advance({ module: "outward_investments" })), {
    clicked: true,
    module: "outward_investments",
    pageMarkerBefore: "1/16",
    nextDisabled: false,
  });
  assert.equal(insideClicks, 1);
  assert.equal(outsideClicks, 0);
  assert.equal(dom.window.document.querySelector(".pagination .active").textContent.trim(), "2");
  assert.equal(dom.window.document.querySelector("tbody tr").textContent.includes("第二页企业"), true);
  assert.equal(Date.now() - startedAt >= 2900, true);
});

function evaluate(scriptName, html, url) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url });
  return dom.window.eval(`(${readScript(scriptName)})`);
}

function readScript(name) {
  return readFileSync(`${SCRIPT_ROOT}${name}`, "utf8").trim();
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function searchFixtureHtml({ count }) {
  return `<table class="app-ltable"><tbody>${Array.from({ length: count }, (_, index) => `
    <tr class="frtrt"><td><div class="maininfo">
      <a class="title copy-value" href="/firm/key-${index}.html">${index === 0 ? "企".repeat(250) : `测试公司${index}`}</a>
      <span class="status">存续</span>
      <span>法定代表人：张三</span><span>注册资本：1000万元人民币</span>
      <span>成立日期：2020-01-02</span><span>所属地区：上海市</span>
      <span>统一社会信用代码：91310000677833266F</span>
    </div></td></tr>`).join("")}</tbody></table>`;
}

function currentFirmFixtureHtml() {
  return `
    <main>
      <header class="firm-summary">
        <div><h1>宁德时代新能源科技股份有限公司</h1><span>存续</span></div>
        <div>统一社会信用代码：<span>91350900587527783P</span></div>
        <div>法定代表人：<a>曾毓群</a></div>
        <div>注册资本：<span>456360.8365万元</span></div>
        <div>成立日期：<span>2011-12-16</span></div>
        <div>电话：<span>0593-8901666</span></div>
        <div>邮箱：<a>catl-ir@catl.com</a></div>
        <div>官网：<a>www.catl.com</a></div>
        <div>地址：<a>福建省宁德市蕉城区漳湾镇新港路2号</a></div>
        <div>企查查行业：<span>锂离子电池制造</span></div>
        <div>企业规模：<span>大型</span></div>
        <p>简介：宁德时代专注于新能源创新技术。</p>
      </header>
      <nav><a>基本信息 999+</a></nav>
      <div class="risk-summary">
        <a>自身风险 126</a><a>关联风险 334</a><a>历史信息 33</a><a>提示信息 1255</a>
      </div>
      <section><h2>工商信息</h2><table><tbody>
        <tr><td>统一社会信用代码</td><td>91350900587527783P</td><td>企业名称</td><td>宁德时代新能源科技股份有限公司</td></tr>
        <tr><td>法定代表人</td><td><a>曾毓群</a></td><td>登记状态</td><td>存续（在营、开业、在册）</td></tr>
      </tbody></table></section>
      <section><h3>实际控制人</h3><table><tbody><tr><td>曾毓群</td><td>23.31%</td></tr></tbody></table></section>
      <section><h3>同业分析</h3><div>
        该企业属于 电气机械和器材制造业，全国同行企业 89万家；
        该企业注册资本为 456360.8365万元，超过全国 99% 的同行企业。
        本省 (福建) 同行企业 1万家；该企业注册资本为 456360.8365万元，超过本省 99% 的同行企业。
      </div></section>
    </main>`;
}

function currentTableFixtureHtml() {
  return `<section class="company-module">
    <h3>对外投资</h3>
    <div class="module-tabs"><a class="active">对外投资 153</a><a>对外投资(间接) 16385</a></div>
    <table><thead><tr><th>序号</th><th>被投资企业名称</th><th>状态</th></tr></thead>
      <tbody><tr><td>1</td><td>苏州天华新能源科技股份有限公司</td><td>在业</td></tr></tbody></table>
    <ul class="pagination"><li class="active"><a>1</a></li><li><a>2</a></li><li><a>&gt;</a></li><li><a>...16</a></li></ul>
  </section>`;
}
