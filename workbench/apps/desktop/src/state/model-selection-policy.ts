// Published compatibility IDs remain runnable; only the current Flash is offered
// for a new selection. Do not deduplicate unrelated models by their display name.
export const CURRENT_FLASH_MODEL_ID = "deepseek/deepseek-flash";

export function isLegacyFlashModelId(modelId: string): boolean {
  return modelId === "deepseek/deepseek-v4-flash"
    || modelId === "deepseek/deepseek-v4-flash-vision-exp";
}
