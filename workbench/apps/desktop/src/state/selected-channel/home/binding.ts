import { useMemo } from "react";

import type {
  ArtifactListResource,
  ArtifactResource,
  CapabilityResource,
  InteractionResponse,
  PendingInteraction,
  ReasoningEffort,
  SettingsResource,
  SkillReference,
  ThreadResource,
  TurnStartRequest,
} from "../../../local-backend/contracts";
import type {
  HomeConversationStartRequest,
  HomeConversationStartResource,
} from "../../../local-backend/selected-channel/home";
import type {
  HomeChannelController,
} from "./controller";
import type { HomeChannelState } from "./state";
import type { ReadyModelSelection } from "../../workbench-store";

export interface HomeChannelActions {
  financing?: HomeChannelController["financing"];
  marketSearch?: HomeChannelController["marketSearch"];
  marketWatchlist?: HomeChannelController["marketWatchlist"];
  marketSeries?: HomeChannelController["marketSeries"];
  feedSync?: HomeChannelController["feedSync"];
  feedReading?: HomeChannelController["feedReading"];
  feedPreferences?: HomeChannelController["feedPreferences"];
  feedArchive?: HomeChannelController["feedArchive"];

  searchFeed?: HomeChannelController["searchFeed"];
  prioritizeFeedMedia?: HomeChannelController["prioritizeFeedMedia"];
  readFeed?: HomeChannelController["readFeed"];
  refreshFeed?: HomeChannelController["refreshFeed"];
  feedbackFeed?: HomeChannelController["feedbackFeed"];
  delete(threadId: string): Promise<void>;
  guideTurn(
    threadId: string,
    turnId: string,
    request: TurnStartRequest,
  ): Promise<void>;
  load(): Promise<void>;
  newDraft(): Promise<void>;
  rename(threadId: string, name: string): Promise<void>;
  rerun(
    threadId: string,
    itemId: string,
    prompt?: string,
  ): Promise<HomeConversationStartResource>;
  select(threadId: string): Promise<void>;
  start(
    request: HomeConversationStartRequest,
  ): ReturnType<HomeChannelController["start"]>;
  startSideConversation(
    parentThreadId: string,
    request: HomeConversationStartRequest,
  ): ReturnType<HomeChannelController["startSideConversation"]>;
  startSideTurn(
    threadId: string,
    request: TurnStartRequest,
  ): ReturnType<HomeChannelController["startSideTurn"]>;
  startTurn(
    threadId: string,
    request: TurnStartRequest,
  ): ReturnType<HomeChannelController["startTurn"]>;
}

export interface HomeChannelBinding {
  actions: HomeChannelActions;
  state: HomeChannelState;
}

export interface SelectedChannelConversationBinding {
  capabilities: CapabilityResource[];
  interactions: PendingInteraction[];
  models: ReadyModelSelection[];
  onDownloadArtifact?: (artifact: ArtifactResource) => Promise<unknown>;
  onInterrupt(threadId: string, turnId: string): void;
  onListArtifacts?: () => Promise<ArtifactListResource>;
  onPrewarm(skills: SkillReference[]): Promise<void>;
  onRespond(
    interaction: PendingInteraction,
    response: InteractionResponse,
  ): Promise<void>;
  onSelectModel(
    threadId: string | null,
    modelId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  onSelectReasoningEffort(
    threadId: string,
    reasoningEffort: ReasoningEffort,
  ): Promise<unknown> | void;
  selectedModelId: string | null;
  settings: SettingsResource | null;
  threads: Record<string, ThreadResource>;
}

export function useHomeChannelBinding(
  state: HomeChannelState,
  controller: HomeChannelController,
): HomeChannelBinding {
  const actions = useMemo<HomeChannelActions>(() => ({
    financing: (query, signal) => controller.financing(query, signal),
    marketSearch: (query, signal) => controller.marketSearch(query, signal),
    marketWatchlist: update => controller.marketWatchlist(update),
    marketSeries: (code, interval, signal) => controller.marketSeries(code, interval, signal),
    feedSync: (action, revision) => controller.feedSync(action, revision),
    feedReading: (eventId, sourceId, refresh) => controller.feedReading(eventId, sourceId, refresh),
    feedPreferences: update => controller.feedPreferences(update),
    feedArchive: cursor => controller.feedArchive(cursor),
    searchFeed: query => controller.searchFeed(query),
    prioritizeFeedMedia: eventIds => controller.prioritizeFeedMedia(eventIds),
    readFeed: signal => controller.readFeed(signal),
    refreshFeed: () => controller.refreshFeed(),
    feedbackFeed: (eventId, kind) => controller.feedbackFeed(eventId, kind),
    delete: (threadId) => controller.delete(threadId),
    guideTurn: (threadId, turnId, request) => (
      controller.guideTurn(threadId, turnId, request)
    ),
    load: () => controller.load(),
    newDraft: async () => controller.newDraft(),
    rename: (threadId, name) => controller.rename(threadId, name),
    rerun: (threadId, itemId, prompt) => (
      controller.rerun(threadId, itemId, prompt)
    ),
    select: (threadId) => controller.select(threadId),
    start: (request) => controller.start(request),
    startSideConversation: (parentThreadId, request) => (
      controller.startSideConversation(parentThreadId, request)
    ),
    startSideTurn: (threadId, request) => (
      controller.startSideTurn(threadId, request)
    ),
    startTurn: (threadId, request) => (
      controller.startTurn(threadId, request)
    ),
  }), [controller]);
  return useMemo(() => ({ actions, state }), [actions, state]);
}
