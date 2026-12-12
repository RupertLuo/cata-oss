import type { SelectedChannelConversationBinding } from "../../state/selected-channel/home/binding";
import type { ConversationSendInput } from "../conversation/binding";
import { permissionModeFromSettings } from "../../local-backend/permission-modes";

// Use only the account-approved Flash family; never silently substitute a pricier model.
const FLASH_MODELS = ["deepseek/deepseek-flash", "deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-flash-vision-exp"];
export function feedConversationModel(conversation: SelectedChannelConversationBinding) {
  return FLASH_MODELS.flatMap(id => conversation.models.filter(model => model.modelId === id && model.modelProvider === "catalyst"))[0];
}
export function buildFeedConversationRequest(prompt: string, conversation: SelectedChannelConversationBinding): ConversationSendInput {
  const model = feedConversationModel(conversation);
  if (!model) throw new Error("当前账号的速读与研究暂不可用，请检查模型服务后重试。");
  return {
    prompt,
    modelId: model.modelId,
    skills: [],
    attachments: [],
    permissionMode: permissionModeFromSettings(conversation.settings?.permissions),
    reasoningEffort: model.defaultReasoningEffort ?? model.supportedReasoningEfforts?.[0] ?? "high",
  };
}
