// Boundary: pure Renderer draft validation and typed PPT Pro request projection.

import type {
  PptProFocus,
  PptProFile,
  PptProPagePlan,
  PptProScenario,
  PptProStartRequest,
  PptProTemplateSelection,
} from "../../local-backend/ppt-pro/contracts";

export interface PptProDraft {
  scenario: PptProScenario | null;
  otherScenario: string;
  focuses: PptProFocus[];
  customFocus: string;
  pages: PptProPagePlan;
  template: PptProTemplateSelection;
  referenceFiles: PptProFile[];
  otherRequirements: string;
}

export type PptProDraftErrors = Partial<
  Record<
    "scenario" | "otherScenario" | "customFocus" | "pages" | "template" | "content",
    string
  >
>;

export const DEFAULT_PPT_PRO_DRAFT: PptProDraft = {
  scenario: null,
  otherScenario: "",
  focuses: [],
  customFocus: "",
  pages: { type: "adaptive" },
  template: { type: "smartDesign", surface: "auto" },
  referenceFiles: [],
  otherRequirements: "",
};

export function validatePptProDraft(
  draft: PptProDraft,
  availableTemplateIds: readonly string[],
): PptProDraftErrors {
  const errors: PptProDraftErrors = {};
  if (draft.scenario === null) errors.scenario = "请选择应用场景。";
  if (draft.scenario === "other" && !draft.otherScenario.trim()) {
    errors.otherScenario = "请描述具体应用场景。";
  }
  if (draft.focuses.includes("custom") && !draft.customFocus.trim()) {
    errors.customFocus = "请描述希望重点展开的内容。";
  }
  if (
    draft.pages.type === "exact"
    && (!Number.isInteger(draft.pages.pages)
      || draft.pages.pages < 1
      || draft.pages.pages > 200)
  ) {
    errors.pages = "具体页数需为 1–200 页。";
  }
  if (
    draft.template.type === "template"
    && !availableTemplateIds.includes(draft.template.templateId)
  ) {
    errors.template = "所选模板已不可用，请重新选择。";
  }
  if (draft.referenceFiles.length === 0 && !draft.otherRequirements.trim()) {
    errors.content = "请上传参考资料，或描述希望制作的内容。";
  }
  return errors;
}

export function toPptProStartRequest(draft: PptProDraft): PptProStartRequest {
  if (draft.scenario === null) throw new Error("ppt_pro_scenario_required");
  const otherScenario = draft.otherScenario.trim();
  const customFocus = draft.customFocus.trim();
  return {
    mode: "create",
    scenario: draft.scenario,
    ...(draft.scenario === "other" && otherScenario ? { otherScenario } : {}),
    focuses: [...draft.focuses],
    ...(draft.focuses.includes("custom") && customFocus ? { customFocus } : {}),
    pages: copyPages(draft.pages),
    template: draft.template.type === "template"
      ? { type: "template", templateId: draft.template.templateId }
      : { type: "smartDesign", surface: draft.template.surface },
    referenceFileIds: [...new Set(draft.referenceFiles.map((file) => file.id))],
    otherRequirements: draft.otherRequirements.trim(),
  };
}

function copyPages(pages: PptProPagePlan): PptProPagePlan {
  if (pages.type === "range") return { type: "range", range: pages.range };
  if (pages.type === "exact") return { type: "exact", pages: pages.pages };
  return { type: "adaptive" };
}
