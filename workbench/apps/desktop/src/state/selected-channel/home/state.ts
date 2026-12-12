import type { AppFailure } from "../../../local-backend/app-failure";

export type HomeChannelMutation =
  | "starting"
  | "selecting"
  | "renaming"
  | "deleting"
  | "rerunning";

export interface HomeChannelState {
  conversationIds: string[];
  selectedThreadId: string | null;
  draft: boolean;
  status: "idle" | "loading" | "ready" | "error";
  mutations: Record<HomeChannelMutation, boolean>;
  readFailure: AppFailure | null;
  mutationFailures: Record<HomeChannelMutation, AppFailure | null>;
}

export function initialHomeChannelState(): HomeChannelState {
  return {
    conversationIds: [],
    selectedThreadId: null,
    draft: true,
    status: "idle",
    mutations: homeMutationRecord(false),
    readFailure: null,
    mutationFailures: homeMutationRecord(null),
  };
}

function homeMutationRecord<T>(value: T): Record<HomeChannelMutation, T> {
  return {
    starting: value,
    selecting: value,
    renaming: value,
    deleting: value,
    rerunning: value,
  };
}
