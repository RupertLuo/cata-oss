// Boundary: shared presentation of model metadata supplied by Runtime.

import type { ReasoningEffort } from "../../local-backend/contracts";
import type { ReadyModelSelection } from "../../state/workbench-store";

export interface ProductModelPresentation {
  name: string;
  description: string;
}

// Open-source edition: show authentic upstream model names directly without marketing aliases.
const PRODUCT_MODEL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "deepseek/deepseek-flash": "默认 · deepseek-flash",
  "deepseek/deepseek-v4-pro": "deepseek-v4-pro",
  "deepseek/deepseek-v4-flash": "deepseek-flash",
  "deepseek/deepseek-v4-flash-vision-exp": "deepseek-flash",
};

export function productModelPresentation(
  model: ReadyModelSelection | null,
): ProductModelPresentation | null {
  if (!model) return null;
  const fallbackId = model.modelId.includes("/")
    ? model.modelId.slice(model.modelId.indexOf("/") + 1)
    : model.modelId;
  return {
    name: model.displayName,
    description: PRODUCT_MODEL_DESCRIPTIONS[model.modelId] ?? fallbackId,
  };
}

export function reasoningEffortsForModel(
  model: ReadyModelSelection | null,
): ReasoningEffort[] {
  return model?.supportedReasoningEfforts?.length
    ? [...model.supportedReasoningEfforts]
    : ["high"];
}

export function defaultReasoningEffortForModel(
  model: ReadyModelSelection | null | undefined,
): ReasoningEffort {
  return (
    model?.defaultReasoningEffort ??
    model?.supportedReasoningEfforts?.[0] ??
    "high"
  );
}

export function resolveReasoningEffortForModel(
  model: ReadyModelSelection | null,
  current: ReasoningEffort,
): ReasoningEffort {
  const supported = reasoningEffortsForModel(model);
  if (supported.includes(current)) return current;
  const preferred = model?.defaultReasoningEffort;
  return preferred && supported.includes(preferred)
    ? preferred
    : (supported[0] ?? "high");
}

export function reasoningEffortLabel(effort: ReasoningEffort): string {
  switch (effort) {
    case "none":
      return "关闭";
    case "minimal":
      return "最低";
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "xhigh":
      return "极高";
    case "max":
      return "最高";
  }
}
