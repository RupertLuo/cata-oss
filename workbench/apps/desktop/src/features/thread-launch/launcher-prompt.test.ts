// Boundary: neutral thread-launch prompt formatting tests.

import { describe, expect, it } from "vitest";

import { QUICKSTART_STAGES } from "../launchers/launcher-catalog";
import { initialLauncherValues, selectedValueLines } from "../launchers/launcher-model";
import { composeLauncherPrompt } from "./launcher-prompt";

const readyLaunchers = [
  ...QUICKSTART_STAGES.flatMap((stage) => stage.items).filter((item) => item.status === "ready"),
];

describe("launcher prompt ownership", () => {
  it("labels launcher selections separately from the user task", () => {
    for (const launcher of readyLaunchers) {
      const prompt = composeLauncherPrompt({
        launcherTitle: launcher.title,
        requiredSkillId: launcher.requiredSkillId!,
        selectedValueLines: selectedValueLines(
          launcher,
          initialLauncherValues(launcher),
        ),
        userTask: "示例任务",
      });

      expect(prompt).toContain("用户原文：\n示例任务");
      expect(prompt).toContain(`启动入口：${launcher.title}`);
      expect(prompt).toContain(`已选择 Skill：${launcher.requiredSkillId}`);
      expect(prompt).not.toMatch(/\$|Attached files|file_id|version_id/);
      for (const parameter of launcher.parameters) {
        expect(prompt).not.toContain(parameter.summary);
        if (parameter.kind === "select") {
          for (const option of parameter.options) {
            expect(prompt).not.toContain(option.description);
          }
        }
      }
    }
  });

  it("composes selected display labels and the trimmed user task only", () => {
    expect(composeLauncherPrompt({
      launcherTitle: "行业研究报告生成",
      requiredSkillId: "market-research-report",
      selectedValueLines: ["报告形态: 行业深度报告", "研究边界: 中国市场"],
      userTask: "  分析人形机器人核心零部件  ",
    })).toBe(`启动信息（由 Workbench 提供）：
启动入口：行业研究报告生成
已选择 Skill：market-research-report

表单选择：
- 报告形态: 行业深度报告
- 研究边界: 中国市场

用户原文：
分析人形机器人核心零部件`);
  });

  it("uses only User task for a parameterless launcher", () => {
    expect(composeLauncherPrompt({
      launcherTitle: "管理层访谈提纲生成",
      requiredSkillId: "dd-meeting-prep",
      selectedValueLines: [],
      userTask: "生成管理层访谈提纲",
    })).toBe(`启动信息（由 Workbench 提供）：
启动入口：管理层访谈提纲生成
已选择 Skill：dd-meeting-prep

用户原文：
生成管理层访谈提纲`);
  });

  it("keeps attachment identity out of the routed prompt", () => {
    const prompt = composeLauncherPrompt({
      launcherTitle: "管理层访谈提纲生成",
      requiredSkillId: "dd-meeting-prep",
      selectedValueLines: [],
      userTask: "整理会议纪要",
    });
    expect(prompt).toContain("已选择 Skill：dd-meeting-prep");
    expect(prompt).not.toMatch(/Attached files|\.pdf|file_id|version_id/);
  });

});
