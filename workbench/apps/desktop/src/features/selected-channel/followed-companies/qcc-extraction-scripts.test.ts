import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const scriptsRoot = resolve(
  process.cwd(),
  "../../crates/selected-channel/src/followed_companies/scripts",
);

afterEach(() => {
  document.body.innerHTML = "";
});

describe("QCC followed-company extraction scripts", () => {
  it("extracts semantic key-personnel fields and drops presentation-only details", () => {
    document.body.innerHTML = `
      <section data-public-total="1" data-qcc-module="key_personnel">
        <h3>主要人员</h3>
        <table>
          <tr>
            <th>序号</th><th>姓名</th><th>职务/本届任期</th><th>性别</th>
            <th>年龄</th><th>学历</th><th>薪酬</th><th>持股数(股)</th>
            <th>持股比例</th><th>公告日期</th><th>个人简介</th>
          </tr>
          <tr>
            <td>1</td>
            <td>
              <span class="headimg"><span class="text-span">赵</span></span>
              <span class="name"><a>赵越</a></span>
              <span class="app-war-link-count">17</span>
              <div class="app-tdcoy-tags">
                <span class="ntag"><span>法定代表人</span></span>
                <span class="ntag"><span>大股东</span></span>
                <span class="ntag"><span>实际控制人</span></span>
                <span class="ntag"><span>受益所有人</span></span>
              </div>
            </td>
            <td><div>董事长,执行董事</div><div>2020-04-22 至今</div></td>
            <td>男</td><td>36岁</td><td>硕士</td><td>-</td>
            <td>17,050,617</td><td>15.43%</td><td>-</td><td><a>详情</a></td>
          </tr>
        </table>
      </section>
    `;

    const result = runScript("table_module_page.js", { module: "key_personnel" });

    expect(result.headers).toEqual([
      "序号", "姓名", "身份标签", "关联企业数", "国籍/地区", "职务/本届任期",
      "性别", "年龄", "学历", "薪酬", "持股数(股)", "持股比例", "公告日期",
    ]);
    expect(result.rows[0]).toEqual([
      "1", "赵越", "法定代表人、大股东、实际控制人、受益所有人", "17", "",
      "董事长,执行董事 2020-04-22 至今", "男", "36岁", "硕士", "-",
      "17,050,617", "15.43%", "-",
    ]);
  });

  it("separates shareholder names, labels and related-company counts", () => {
    document.body.innerHTML = `
      <section data-public-total="2" data-qcc-module="shareholders">
        <h3>股东信息</h3>
        <table>
          <tr>
            <th>序号</th><th>股东名称</th><th>持股比例</th><th>持股数(股)</th>
            <th>间接持股比例</th><th>关联产品/机构</th>
          </tr>
          <tr>
            <td>1</td>
            <td>
              <span class="headimg"><span class="text-span">赵</span></span>
              <span class="name"><a>赵越</a></span>
              <span class="app-war-link-count">17</span>
              <div class="app-tdcoy-tags">
                <span class="ntag"><span>大股东</span></span>
                <span class="ntag"><span>实际控制人</span></span>
              </div>
            </td>
            <td>15.4300%</td><td>17,050,617</td><td>13.8204%</td><td>-</td>
          </tr>
          <tr>
            <td>2</td>
            <td>
              <span class="headimg"><span class="text-span">上海 仙一</span></span>
              <span class="name"><a>上海仙一企业管理合伙企业（有限合伙）</a></span>
              <div class="app-tdcoy-tags">
                <span class="ntag"><span>员工持股平台</span></span>
              </div>
            </td>
            <td>13.9900%</td><td>15,461,117</td><td>-</td><td>-</td>
          </tr>
        </table>
      </section>
    `;

    const result = runScript("table_module_page.js", { module: "shareholders" });

    expect(result.headers).toEqual([
      "序号", "股东名称", "股东标签", "关联企业数",
      "持股比例", "持股数(股)", "间接持股比例", "关联产品/机构",
    ]);
    expect(result.rows).toEqual([
      [
        "1", "赵越", "大股东、实际控制人", "17",
        "15.4300%", "17,050,617", "13.8204%", "-",
      ],
      [
        "2", "上海仙一企业管理合伙企业（有限合伙）", "员工持股平台", "",
        "13.9900%", "15,461,117", "-", "-",
      ],
    ]);
  });

  it.each([
    ["outward_investments", "对外投资", "被投资企业名称"],
    ["controlled_companies", "控制企业", "控制企业名称"],
  ])("uses the legal company name for %s", (module, title, nameHeader) => {
    document.body.innerHTML = `
      <section data-public-total="1" data-qcc-module="${module}">
        <h3>${title}</h3>
        <table>
          <tr><th>序号</th><th>${nameHeader}</th><th>所属地区</th></tr>
          <tr>
            <td>1</td>
            <td>
              <span class="headimg"><span class="text-span">仙珏 智能</span></span>
              <span class="name"><a>江苏仙珏智能科技有限公司</a></span>
            </td>
            <td>江苏省苏州市</td>
          </tr>
        </table>
      </section>
    `;

    const result = runScript("table_module_page.js", { module });

    expect(result.rows[0]).toEqual(["1", "江苏仙珏智能科技有限公司", "江苏省苏州市"]);
  });

  it("splits direct modules into clean business fields", () => {
    document.body.innerHTML = `
      <main>
        <h1>上海仙工智能科技股份有限公司</h1>
        <span>存续</span>
        <a role="tab">基本信息</a>
        <div class="summary">
          <div class="rline"><span>统一社会信用代码：</span><span>91310115MA1K4HX99N</span></div>
          <div class="rline">
            <span>法定代表人：</span><span class="partner"><a>赵越</a></span>
            <span>关联企业 <span class="count">17</span></span><span>复制</span>
          </div>
          <div class="rline">
            <span>官网：</span><a><span class="copy-value">seer-robotics.ai</span></a>
            <span>更多 1</span><span>公众号</span><span>复制</span>
          </div>
          <div class="rline">
            <span>地址：</span><a><span class="copy-value">上海市浦东新区测试路1号</span></a>
            <span>复制</span><span>附近企业</span>
          </div>
          <div class="rline">
            <span>企查查行业：</span>
            <div class="industry-cell">
              <span class="ntag">企查查行业</span>
              <div class="industry-text">
                <div class="inline-block"><span>信息技术</span></div>
                <div class="inline-block"><span>计算机</span></div>
                <div class="inline-block"><span>计算机设备制造</span></div>
                <div class="inline-block"><span>其他计算机设备制造</span><span>（26030199）</span></div>
              </div>
            </div>
          </div>
        </div>

        <section data-qcc-module="registration">
          <h3>工商信息</h3>
          <table>
            <tr>
              <td>企业名称</td>
              <td>
                <span class="copy-value">上海仙工智能科技股份有限公司</span><span>复制</span>
                <div class="original-name-list">
                  <div><span class="copy-value">上海仙工智能科技有限公司</span><span>（2020-04 至 2025-03）</span></div>
                </div>
              </td>
            </tr>
            <tr><td>统一社会信用代码</td><td>91310115MA1K4HX99N</td></tr>
            <tr>
              <td>法定代表人</td>
              <td><a>赵越</a><span>关联企业</span><span class="count">17</span></td>
            </tr>
            <tr><td>参保人数</td><td><span>336</span><a>(2025年报)</a></td></tr>
            <tr><td>分支机构参保人数</td><td><span>62</span><a>(2025年报)</a></td></tr>
            <tr>
              <td>注册地址</td>
              <td>
                <a class="copy-value">上海市浦东新区测试路1号</a>
                <span>（邮编<span class="postal-code copy-value">200000</span>）</span>
                <a>附近企业</a>
              </td>
            </tr>
            <tr>
              <td>通信地址</td>
              <td>
                <a class="copy-value">上海市浦东新区通信路2号</a>
                <span>（邮编<span class="postal-code copy-value">200001</span>）</span>
                <a>(2025年报)</a>
              </td>
            </tr>
          </table>
        </section>

        <section data-qcc-module="actual_controller">
          <h3>实际控制人</h3>
          <table>
            <tr>
              <th>序号</th><th>实际控制人</th><th>直接持股比例</th>
              <th>总持股比例</th><th>表决权比例</th>
            </tr>
            <tr>
              <td>1</td>
              <td>
                <span class="headimg"><span>赵</span></span>
                <span class="name"><a>赵越</a></span>
                <span class="app-war-link-count">19</span>
              </td>
              <td>15.43%</td><td>29.2504%</td><td>47.85%</td>
            </tr>
          </table>
        </section>
      </main>
    `;

    const result = runScript("direct_modules.js");

    expect(fieldMap(result.overview.fields)).toMatchObject({
      legalRepresentative: "赵越",
      relatedCompaniesCount: "17",
      website: "seer-robotics.ai",
      address: "上海市浦东新区测试路1号",
      industry: "信息技术 / 计算机 / 计算机设备制造 / 其他计算机设备制造",
      industryCode: "26030199",
    });
    expect(fieldMap(result.registration.fields)).toMatchObject({
      companyName: "上海仙工智能科技股份有限公司",
      formerNames: "上海仙工智能科技有限公司（2020-04 至 2025-03）",
      legalRepresentative: "赵越",
      relatedCompaniesCount: "17",
      insuredEmployees: "336",
      branchInsuredEmployees: "62",
      registeredAddress: "上海市浦东新区测试路1号",
      registeredPostalCode: "200000",
      mailingAddress: "上海市浦东新区通信路2号",
      mailingPostalCode: "200001",
      annualReportYear: "2025",
    });
    expect(result.actualController.fields).toEqual([
      { key: "controller.0.name", label: "实际控制人", value: "赵越" },
      { key: "controller.0.relatedCompaniesCount", label: "关联企业数", value: "19" },
      { key: "controller.0.directShareholdingRatio", label: "直接持股比例", value: "15.43%" },
      { key: "controller.0.totalShareholdingRatio", label: "总持股比例", value: "29.2504%" },
      { key: "controller.0.votingRightsRatio", label: "表决权比例", value: "47.85%" },
    ]);
  });
});

function runScript(file: string, input?: unknown): any {
  const source = readFileSync(resolve(scriptsRoot, file), "utf8");
  const extracted = window.eval(`(${source})`);
  return extracted(input);
}

function fieldMap(fields: Array<{ key: string; value: string }>): Record<string, string> {
  return Object.fromEntries(fields.map((field) => [field.key, field.value]));
}
