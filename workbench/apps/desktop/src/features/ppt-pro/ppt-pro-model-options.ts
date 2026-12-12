import type { ComposerProps } from "../composer/composer-types";

// Boundary: PPT Pro presentation of its two Local Backend-approved models. The selection itself
// lives in state so thread lifecycle can resolve it without importing this Feature.
export {
  PPT_PRO_FLASH_MODEL_ID,
  PPT_PRO_PRO_MODEL_ID,
  selectPptProModels,
} from "../../state/ppt-pro-models";

export type PptProComposerModelSelection = Pick<ComposerProps,
  | "models"
  | "selectedModelId"
  | "initialReasoningEffort"
  | "onModelChange"
  | "onReasoningEffortChange"
>;
