// Boundary: the two Local Backend-approved PPT Pro models and how a deck selects between them.
// This is state, not presentation: thread lifecycle rewrites a deck's model on the customer's
// behalf and must resolve the same selection the PPT Pro surface offers, without importing it.

import { selectFeatureModel, type ReadyModelSelection, type WorkbenchState } from "./workbench-store";

export const PPT_PRO_FLASH_MODEL_ID = "deepseek/deepseek-flash";
export const PPT_PRO_PRO_MODEL_ID = "deepseek/deepseek-v4-pro";

export function selectPptProModels(state: WorkbenchState): ReadyModelSelection[] {
  return [PPT_PRO_FLASH_MODEL_ID, PPT_PRO_PRO_MODEL_ID].flatMap((id) => {
    const model = selectFeatureModel(state, id);
    return model ? [{
      ...model,
      supportedReasoningEfforts: ["high", "max"] as const,
      defaultReasoningEffort: "high" as const,
    }] : [];
  });
}
