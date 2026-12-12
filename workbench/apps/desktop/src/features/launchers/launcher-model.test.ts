// Boundary: Renderer tests for QuickStart parameter defaults and visible prompt projection.

import { describe, expect, it } from "vitest";

import {
  QUICKSTART_STAGES,
  type LauncherProductDefinition,
} from "./launcher-catalog";
import {
  initialLauncherValues,
  selectedValueLines,
  validateLauncherValues,
} from "./launcher-model";

const aShareComps = QUICKSTART_STAGES
  .flatMap((stage) => stage.items)
  .find((item) => item.id === "a-share-comps-analysis")!;

const yearRangeLauncher: LauncherProductDefinition = {
  id: "year-range-fixture",
  title: "报告期测试",
  summary: "测试年份范围参数",
  badge: "测",
  icon: "calendar",
  status: "ready",
  requiredSkillId: "fixture-skill",
  parameters: [{
    id: "reportPeriod",
    kind: "yearRange",
    title: "报告期",
    summary: "测试年份范围",
    defaultValue: "2024-2025",
    minimum: 2000,
    maximum: 2030,
  }],
};

const readyLaunchers = [
  ...QUICKSTART_STAGES.flatMap((stage) => stage.items).filter((item) => item.status === "ready"),
];

const defaultProjection: Record<string, string[]> = {
  "industry-research-report": ["报告形态: 行业深度报告", "阅读用户背景: 专业读者", "研究边界: 中国市场"],
  "company-research-report": [],
  "deep-report": [],
  "industry-chain-map": ["图谱范围: 中国重点"],
  "competitive-analysis": ["比较维度: 产品与市场"],
  "a-share-comps-analysis": ["分析深度: 财务+估值全量"],
  "transaction-valuation-samples": ["交易范围: 控股收购"],
  "precedent-case-search": ["案例类型: 问询回复"],
  "dcf-model": ["模型重点: 完整 DCF"],
  "dd-checklist": ["清单模式: 综合尽调清单"],
  "management-interview-outline": [],
  "equity-structure-diagram": [],
  "investment-agreement-review": ["文件范围: 投资协议"],
  "professional-memo": [],
};

describe("launcher model", () => {
  it("locks the default prompt projection for every ready launcher", () => {
    expect(Object.fromEntries(readyLaunchers.map((launcher) => [
      launcher.id,
      selectedValueLines(launcher, initialLauncherValues(launcher)),
    ]))).toEqual(defaultProjection);
  });

  it("projects every enabled non-default option by display label", () => {
    for (const launcher of readyLaunchers) {
      for (const parameter of launcher.parameters) {
        if (parameter.kind !== "select") continue;
        for (const option of parameter.options) {
          if (option.disabled || option.id === parameter.defaultValue) continue;
          const values = {
            ...initialLauncherValues(launcher),
            [parameter.id]: option.id,
          };
          expect(selectedValueLines(launcher, values)).toContain(
            `${parameter.title}: ${option.label}`,
          );
        }
      }
    }
  });

  it("initializes every declared default", () => {
    expect(initialLauncherValues(yearRangeLauncher)).toEqual({
      reportPeriod: { start: 2024, end: 2025 },
    });
  });

  it("rejects unknown select options", () => {
    expect(validateLauncherValues(aShareComps, {
      analysisDepth: "missing",
    })).toEqual({ analysisDepth: "请选择分析深度" });
  });

  it("validates and normalizes the year range", () => {
    expect(validateLauncherValues(yearRangeLauncher, {
      reportPeriod: "missing",
    })).toEqual({ reportPeriod: "请选择报告期" });
    expect(selectedValueLines(yearRangeLauncher, {
      reportPeriod: { start: 2035, end: 1998 },
    })).toEqual([
      "报告期: 2000-2030",
    ]);
  });

  it("never leaks an unknown internal option id into prompt lines", () => {
    expect(selectedValueLines(aShareComps, {
      analysisDepth: "internal-only-id",
    })).toEqual([]);
  });
});
