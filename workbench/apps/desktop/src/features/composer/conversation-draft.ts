import type {
  ReasoningEffort,
  SkillReference,
  TurnAttachment,
} from "../../local-backend/contracts";

export interface ConversationDraftSnapshot {
  attachments: TurnAttachment[];
  prompt: string;
  quotes: string[];
  reasoningEffort: ReasoningEffort;
  skills: SkillReference[];
}

export type ConversationDraftUpdater = (
  current: ConversationDraftSnapshot,
) => ConversationDraftSnapshot;

export function copyConversationDraft(
  draft: ConversationDraftSnapshot,
): ConversationDraftSnapshot {
  return {
    attachments: draft.attachments.map(copyAttachment),
    prompt: draft.prompt,
    quotes: [...draft.quotes],
    reasoningEffort: draft.reasoningEffort,
    skills: draft.skills.map((skill) => ({ ...skill })),
  };
}

function copyAttachment(attachment: TurnAttachment): TurnAttachment {
  return { ...attachment, files: attachment.files?.map(copyAttachment) };
}
