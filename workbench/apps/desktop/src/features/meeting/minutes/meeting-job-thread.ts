import type { ItemResource, ThreadResource } from "../../../local-backend/contracts";

const MEETING_VISIBLE_ITEM_KINDS: ReadonlySet<ItemResource["kind"]> = new Set([
  "agentMessage",
  "error",
] satisfies ItemResource["kind"][]);

const MARKDOWN_LINK = /\[([^\]\n]+)\]\(\s*(?:<([^>\n]+)>|([^)\n]+))\s*\)/g;
const EXTERNAL_LINK = /^(?:https?:|mailto:|tel:|#)/i;

export function presentMeetingAgentText(text: string): string {
  return text.replace(
    MARKDOWN_LINK,
    (
      original,
      label: string,
      wrappedTarget: string | undefined,
      target: string | undefined,
    ) => {
      const href = (wrappedTarget ?? target ?? "").trim();
      if (!href || EXTERNAL_LINK.test(href)) return original;
      return `${label}（候选文件）`;
    },
  );
}

export function projectMeetingJobThread(
  thread: ThreadResource | undefined,
  turnIds: readonly string[],
): ThreadResource | undefined {
  if (!thread) return undefined;
  const allowed = new Set(turnIds);
  return {
    ...thread,
    turns: thread.turns
      .filter((turn) => allowed.has(turn.id))
      .map((turn) => ({
        ...turn,
        items: turn.items
          .filter((item) => MEETING_VISIBLE_ITEM_KINDS.has(item.kind))
          .map((item) => (
            item.kind === "agentMessage" && item.text
              ? { ...item, text: presentMeetingAgentText(item.text) }
              : item
          )),
      })),
  };
}
