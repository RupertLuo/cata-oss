// Boundary: shared Composer skill presentation tests.

import { describe, expect, it } from "vitest";

import { skillDisplayName } from "./skill-presentation";

describe("skillDisplayName", () => {
  it("presents the independent financial-model Skill with its product name", () => {
    expect(skillDisplayName("financial-model")).toBe("财务模型");
    expect(skillDisplayName("xlsx")).toBe("电子表格");
  });

  it("uses the Chinese labels for the newly released business Skills", () => {
    expect(skillDisplayName("due-diligence-report")).toBe("尽调报告撰写");
    expect(skillDisplayName("frontend-slides")).toBe("HTML 演示文稿");
    expect(skillDisplayName("map-industry-chain")).toBe("产业链分析");
    expect(skillDisplayName("find-ma-comparable-transactions")).toBe("可比交易案例查询");
    expect(skillDisplayName("investment-agreement-review")).toBe("投资协议审阅");
    expect(skillDisplayName("find-a-share-comps")).toBe("A股可比公司分析");
  });
});
