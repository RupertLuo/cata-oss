// Boundary: Renderer tests for the launcher catalog's visible product definitions.

import { describe, expect, it } from "vitest";

import { QUICKSTART_STAGES, type LauncherStage } from "./launcher-catalog";

function promptParameterSnapshot(stages: readonly LauncherStage[]) {
  return Object.fromEntries(stages.flatMap((stage) => stage.items).map((item) => [
    item.id,
    item.parameters.map((parameter) => parameter.kind === "select"
      ? [parameter.title, parameter.defaultValue, parameter.options.map((option) => option.label)]
      : [parameter.title, parameter.defaultValue, [parameter.minimum, parameter.maximum]]),
  ]));
}

describe("Workbench launcher catalog", () => {
  it("does not expose Meeting through QuickStart", () => {
    expect(QUICKSTART_STAGES.flatMap((stage) => stage.items)
      .some((item) => item.id === "meeting-minute")).toBe(false);
  });

  it("uses the reviewed QuickStart summaries and report descriptions", () => {
    const opportunity = QUICKSTART_STAGES.find((stage) => stage.id === "opportunity-judgement")!;
    const followup = QUICKSTART_STAGES.find((stage) => stage.id === "portfolio-followup")!;
    const industryReport = opportunity.items.find((item) => item.id === "industry-research-report")!;
    const industryChain = opportunity.items.find((item) => item.id === "industry-chain-map")!;
    const competition = opportunity.items.find((item) => item.id === "competitive-analysis")!;
    const reportShape = industryReport.parameters.find((parameter) => parameter.id === "reportShape")!;
    const researchScope = industryReport.parameters.find((parameter) => parameter.id === "researchScope")!;

    expect(opportunity.summary).toBe("重点根据行业研究、公司材料形成行业机会判断分析");
    expect(followup.summary).toBe("追踪投后企业和专项问题，形成定期投后报告");
    expect(industryChain.summary).toBe("分析上下游、关键环节、代表公司和行业机会");
    expect(competition.summary).toBe("分析竞争对手、竞争地图和差异化判断");
    expect(reportShape.kind === "select" ? reportShape.options.map((option) => option.description) : [])
      .toEqual([
        "完整呈现产业结构、竞争格局、机会约束、估值、尽调和跟踪框架，20-50页",
        "强调可研究环节、潜在项目线索、标的筛选标准、约束因素等，10-20页",
        "压缩为核心判断、关键图表、结论边界、主要风险和下一步动作。",
      ]);
    expect(researchScope.kind === "select" ? researchScope.options[0]?.description : null)
      .toBe("强调国内政策、数据、客户、供应链等");
  });

  it("matches the approved four-stage IB-Tools V2 business layout", () => {
    expect(QUICKSTART_STAGES.map((stage) => ({
      title: stage.title,
      items: stage.items.map((item) => [item.title, item.requiredSkillId, item.status]),
    }))).toEqual([
      {
        title: "机会研究与判断",
        items: [
          ["行业研究报告生成", "market-research-report", "ready"],
          ["公司研究报告生成", "company-research-report", "ready"],
          ["论文级报告生成", "deep-report", "ready"],
          ["产业链分析", "map-industry-chain", "ready"],
          ["竞争格局分析", "competitive-analysis", "ready"],
        ],
      },
      {
        title: "估值与对标",
        items: [
          ["可比公司定位与分析", "find-a-share-comps", "ready"],
          ["可比交易案例查询", "find-ma-comparable-transactions", "ready"],
          ["DCF 估值模型", "financial-model", "ready"],
        ],
      },
      {
        title: "尽调与投决",
        items: [
          ["尽调清单", "dd-checklist", "ready"],
          ["管理层访谈提纲生成", "dd-meeting-prep", "ready"],
          ["股权结构图生成", "complex-structure-diagram", "ready"],
          ["投资协议审阅", "investment-agreement-review", "ready"],
        ],
      },
      {
        title: "投后跟踪",
        items: [
          ["投后报告生成", null, "pending"],
          ["专业事项分析备忘录", "professional-memo-writing", "ready"],
          ["案例检索", "finding-market-comparable-cases", "ready"],
        ],
      },
    ]);
  });

  it("locks every prompt-visible parameter and default", () => {
    expect(promptParameterSnapshot(QUICKSTART_STAGES)).toEqual({
      "industry-research-report": [
        ["报告形态", "deep", ["行业深度报告", "Alpha机会地图", "一页通览"]],
        ["阅读用户背景", "professional", ["行业初学者", "专业读者"]],
        ["研究边界", "china", ["中国市场", "全球市场", "中美市场比较", "用户自定义"]],
      ],
      "company-research-report": [],
      "deep-report": [],
      "industry-chain-map": [["图谱范围", "china", ["中国重点", "全球+中国", "自定义范围"]]],
      "competitive-analysis": [["比较维度", "product-market", ["产品与市场", "技术与供应链", "战略与财务"]]],
      "a-share-comps-analysis": [["分析深度", "full", ["财务+估值全量", "估值优先", "财务优先"]]],
      "transaction-valuation-samples": [["交易范围", "control-acquisition", ["控股收购", "A股披露优先", "跨境样本"]]],
      "dcf-model": [["模型重点", "full-dcf", ["完整 DCF", "假设表优先", "敏感性优先"]]],
      "dd-checklist": [["清单模式", "comprehensive", ["综合尽调清单", "红旗优先", "资料请求版"]]],
      "management-interview-outline": [],
      "equity-structure-diagram": [],
      "investment-agreement-review": [
        ["文件范围", "investment-agreement", ["投资协议", "股东协议", "Term Sheet", "整套交易文件"]],
      ],
      "post-investment-report": [],
      "professional-memo": [],
      "precedent-case-search": [["案例类型", "inquiry-reply", ["问询回复", "披露表述", "会计处理", "交易安排"]]],
    });
  });

});
