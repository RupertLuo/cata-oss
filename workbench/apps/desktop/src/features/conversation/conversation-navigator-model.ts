import type { ThreadResource } from "../../local-backend/contracts";

export interface ConversationInstruction {
  id: string;
  sequence: number;
  text: string;
}

export function conversationInstructions(
  thread: ThreadResource | undefined,
): ConversationInstruction[] {
  if (!thread) return [];
  const instructions = thread.turns.flatMap((turn) => turn.items)
    .filter((item) => item.kind === "userMessage" && item.text?.trim())
    .map((item, index) => ({
      id: item.id,
      sequence: index + 1,
      text: item.text!.trim(),
    }));
  return instructions;
}
