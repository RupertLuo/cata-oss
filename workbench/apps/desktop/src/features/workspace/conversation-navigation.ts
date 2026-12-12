// Boundary: Renderer-only conversation-origin classification and navigation projection; it
// groups authoritative Local Backend Thread metadata and never chooses Runtime models, Skills, or policy.

import type {
  PlacementResource,
  ThreadResource,
} from "../../local-backend/contracts";

export type ParsedConversationOrigin =
  | { type: "standard" }
  | { type: "quickstart"; launcherId: string }
  | { type: "meeting"; launcherId: string }
  | { type: "pptPro" }
  | { type: "meetingWorkspace" };

export interface ConversationHistoryProjection {
  all: string[];
  collapsed: string[];
  remaining: number;
}

export interface ConversationNavigationProjection {
  tasks: ConversationHistoryProjection;
  quickstart: ConversationHistoryProjection;
  meeting: ConversationHistoryProjection;
  pptPro: ConversationHistoryProjection;
}

interface ConversationNavigationInput {
  activeThreadId: string | null;
  placements: Record<string, PlacementResource>;
  threadOrder: string[];
  threads: Record<string, ThreadResource>;
}

const LAUNCHER_SOURCE = /^catalyst:(quickstart|meeting):([A-Za-z0-9_-]{1,80})$/;
// Display-only classifier for Local Backend-authored Thread metadata. Local Backend owns the
// launch identity; a mismatch here can only change navigation presentation.
const PPT_PRO_DISPLAY_SOURCE = "catalyst:ppt-pro";

export function parseConversationOrigin(source?: string): ParsedConversationOrigin {
  if (source === "catalyst:meeting:workspace") {
    return { type: "meetingWorkspace" };
  }
  if (source === PPT_PRO_DISPLAY_SOURCE) {
    return { type: "pptPro" };
  }
  const match = source?.match(LAUNCHER_SOURCE);
  if (!match) return { type: "standard" };
  const [, type, launcherId] = match;
  return type === "quickstart"
    ? { type, launcherId }
    : { type: "meeting", launcherId };
}

export function buildConversationNavigation({
  activeThreadId,
  placements,
  threadOrder,
  threads,
}: ConversationNavigationInput): ConversationNavigationProjection {
  const temporaryIds = threadOrder.filter((threadId) => {
    if (!threads[threadId]) return false;
    const target = placements[threadId]?.target;
    return !target || target.type === "temporary";
  });
  const byOrigin = (origin: ParsedConversationOrigin["type"]) => temporaryIds.filter(
    (threadId) => parseConversationOrigin(threads[threadId]?.threadSource).type === origin,
  );

  return {
    tasks: boundedHistory(byOrigin("standard"), activeThreadId),
    quickstart: boundedHistory(byOrigin("quickstart"), activeThreadId),
    meeting: boundedHistory(byOrigin("meeting"), activeThreadId),
    pptPro: boundedHistory(byOrigin("pptPro"), activeThreadId),
  };
}

function boundedHistory(
  all: string[],
  activeThreadId: string | null,
): ConversationHistoryProjection {
  const collapsed = all.slice(0, 5);
  if (
    activeThreadId
    && all.includes(activeThreadId)
    && !collapsed.includes(activeThreadId)
  ) {
    collapsed.push(activeThreadId);
  }
  return {
    all,
    collapsed,
    remaining: Math.max(0, all.length - 5),
  };
}
