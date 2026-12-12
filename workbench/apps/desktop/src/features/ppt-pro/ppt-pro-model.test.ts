// Boundary: pure PPT Pro Renderer draft tests.

import { describe, expect, it } from "vitest";

import {
  DEFAULT_PPT_PRO_DRAFT,
  toPptProStartRequest,
  validatePptProDraft,
  type PptProDraft,
} from "./ppt-pro-model";

describe("PPT Pro intake model", () => {
  const reference = {
    id: `file-${"a".repeat(64)}`,
    name: "brief.pdf",
    sha256: "b".repeat(64),
    sizeBytes: 42,
  };
  it("starts with adaptive pages and Smart Design without inventing requirements", () => {
    expect(DEFAULT_PPT_PRO_DRAFT).toEqual({
      scenario: null,
      otherScenario: "",
      focuses: [],
      customFocus: "",
      pages: { type: "adaptive" },
      template: { type: "smartDesign", surface: "auto" },
      referenceFiles: [],
      otherRequirements: "",
    });
  });

  it("requires a scenario and either a reference or a usable description", () => {
    expect(validatePptProDraft(DEFAULT_PPT_PRO_DRAFT, [])).toEqual({
      scenario: "请选择应用场景。",
      content: "请上传参考资料，或描述希望制作的内容。",
    });
    expect(validatePptProDraft({
      ...DEFAULT_PPT_PRO_DRAFT,
      scenario: "investmentCommittee",
      otherRequirements: "请制作投资判断材料",
    }, [])).toEqual({});
  });

  it("validates conditional descriptions and exact pages", () => {
    expect(validatePptProDraft({
      ...DEFAULT_PPT_PRO_DRAFT,
      scenario: "other",
      focuses: ["custom"],
      pages: { type: "exact", pages: 0 },
      referenceFiles: [reference],
    }, [])).toEqual({
      otherScenario: "请描述具体应用场景。",
      customFocus: "请描述希望重点展开的内容。",
      pages: "具体页数需为 1–200 页。",
    });
  });

  it("requires a still-available template and emits only the confirmed intake", () => {
    const draft: PptProDraft = {
      ...DEFAULT_PPT_PRO_DRAFT,
      scenario: "industryCompanyResearch",
      focuses: ["technicalDetails", "industryTrends"],
      pages: { type: "range", range: "from10To20" },
      template: { type: "template", templateId: "personal-1" },
      referenceFiles: [reference],
      otherRequirements: "突出投资结论",
    };
    expect(validatePptProDraft(draft, ["builtin-1"])).toEqual({
      template: "所选模板已不可用，请重新选择。",
    });
    expect(toPptProStartRequest(draft)).toEqual({
      mode: "create",
      scenario: "industryCompanyResearch",
      focuses: ["technicalDetails", "industryTrends"],
      pages: { type: "range", range: "from10To20" },
      template: { type: "template", templateId: "personal-1" },
      referenceFileIds: [reference.id],
      otherRequirements: "突出投资结论",
    });
  });

  it("preserves the user's explicit Smart Design surface in the submitted intake", () => {
    const request = toPptProStartRequest({
      ...DEFAULT_PPT_PRO_DRAFT,
      scenario: "industryCompanyResearch",
      template: { type: "smartDesign", surface: "light" },
      otherRequirements: "制作公司介绍",
    });

    expect(request).toMatchObject({
      template: { type: "smartDesign", surface: "light" },
    });
  });
});
