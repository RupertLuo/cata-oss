import type {
  AccountSnapshot,
  EventEnvelope,
  PendingInteraction,
  ProductState,
  ThreadResource,
} from "../local-backend/contracts";
import { accountAuthorityIdentity } from "../local-backend/contracts";
import {
  invalidatedIntegrationState,
  initialWorkbenchState,
  removeActiveThread,
  selectReadyModel,
  type WorkbenchState,
} from "./workbench-store";
import { preserveThreadOrigin, reconcileThreadResource } from "./thread-reconcile";
import { reduceSelectedChannelEvent } from "./selected-channel";
import { foldChatNotification, isRawChatNotificationMethod } from "./codex-runtime-fold";
import {
  decodeEventEnvelope,
  type AccountUsageUpdatedPayload,
  type ThreadUpdatedPayload,
} from "./event-contract";

// Chat rendering is driven by the incremental Agent Runtime notification fold (mirroring the official
// Codex desktop): live turns/items/errors come from the fold, full `thread.updated` snapshots seed or
// refresh metadata, and terminal identities only advance the event cursor. The kill-switch remains a
// development diagnostic; terminal identities recover its bounded projection through history.v1.
export function chatFoldEnabled(): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem("catalyst.chatFold") !== "0";
  } catch {
    return true;
  }
}

export type EventOutcome = "applied" | "duplicate" | "resyncRequired";

export interface EventReduction {
  state: WorkbenchState;
  outcome: EventOutcome;
}

export function reduceWorkbenchEvent(
  state: WorkbenchState,
  event: EventEnvelope,
): EventReduction {
  if (
    state.serviceInstanceId !== null
    && event.serviceInstanceId !== state.serviceInstanceId
  ) {
    return {
      state: { ...state, resyncRequired: true },
      outcome: "resyncRequired",
    };
  }
  if (event.sequence <= state.lastSequence) {
    return { state, outcome: "duplicate" };
  }
  if (event.sequence !== state.lastSequence + 1) {
    return {
      state: { ...state, resyncRequired: true },
      outcome: "resyncRequired",
    };
  }

  let decodedEvent: EventEnvelope;
  try {
    decodedEvent = decodeEventEnvelope(event);
  } catch {
    return {
      state: { ...state, resyncRequired: true },
      outcome: "resyncRequired",
    };
  }

  const base: WorkbenchState = {
    ...state,
    serviceInstanceId: decodedEvent.serviceInstanceId,
    lastSequence: decodedEvent.sequence,
    revision: Math.max(state.revision, decodedEvent.revision),
    resyncRequired: false,
  };
  let next = base;
  if (chatFoldEnabled() && isRawChatNotificationMethod(decodedEvent.kind)) {
    const folded = foldChatNotification(
      base.threads,
      decodedEvent.kind,
      decodedEvent.payload,
    );
    return { state: folded ? { ...base, threads: folded } : base, outcome: "applied" };
  }
  switch (decodedEvent.kind) {
    case "meetingTranscription.updated": {
      next = {
        ...base,
        meetingTranscription:
          decodedEvent.payload as WorkbenchState["meetingTranscription"],
      };
      break;
    }
    case "account.updated": {
      const account = decodedEvent.payload as AccountSnapshot;
      if (isOlderOrConflictingAuthority(base.account, account)) {
        return {
          state: { ...state, resyncRequired: true },
          outcome: "resyncRequired",
        };
      }
      const identityChanged = accountIdentity(base.account) !== accountIdentity(account);
      next = {
        ...base,
        account,
        ...(account.access === "active" && !identityChanged
          ? {}
          : {
              accountUsage: null,
              settings: null,
              savingSettings: false,
              settingsFailure: null,
              runtimeDiagnostics: null,
              refreshingRuntimeDiagnostics: false,
              runtimeDiagnosticsFailure: null,
              ...invalidatedIntegrationState(),
              ...invalidatedAccountPrivateProjection(),
            }),
        rootState: accountState(account),
      };
      break;
    }
    case "settings.updated": {
      const incoming = decodedEvent.payload as NonNullable<
        WorkbenchState["settings"]
      >;
      if (base.account.access !== "active") {
        next = {
          ...base,
          settings: null,
          savingSettings: false,
          settingsFailure: null,
        };
        break;
      }
      const accepted = !base.settings || base.settings.revision <= incoming.revision;
      const strictlyNewer = !base.settings || base.settings.revision < incoming.revision;
      next = {
        ...base,
        settings: accepted ? incoming : base.settings,
        settingsFailure: accepted && strictlyNewer ? null : base.settingsFailure,
      };
      break;
    }
    case "account.usageUpdated": {
      const incoming = decodedEvent.payload as AccountUsageUpdatedPayload;
      if (
        base.account.access !== "active"
        || base.account.accountEpoch !== incoming.accountEpoch
      ) {
        return {
          state: { ...state, resyncRequired: true },
          outcome: "resyncRequired",
        };
      }
      next = {
        ...base,
        accountUsage: incoming.usage,
      };
      break;
    }
    case "thread.updated": {
      const incoming = decodedEvent.payload as ThreadUpdatedPayload;
      if ("threadId" in incoming) break;
      const existing = base.threads[incoming.id];
      // Seed-only snapshot semantics (S3): when the incremental fold owns a thread's live turns, a
      // `thread.updated` snapshot must not clobber them — it would revert mid-stream state and erase
      // fold-only error items. Seed a not-yet-known thread wholesale; for a known one refresh only
      // thread-level metadata and let the fold drive turns. Sequence-ordering guarantees the seed and
      // the increments are consistent; a dropped increment shows up as a gap and triggers resync,
      // whose hydrate re-seeds turns authoritatively.
      const thread = existing
        ? mergeThreadMetadata(existing, incoming)
        : reconcileThreadResource(existing, incoming);
      const activeThreadId = base.activeThreadId;
      next = {
        ...base,
        threads: { ...base.threads, [thread.id]: thread },
        threadOrder: base.threadOrder.includes(thread.id)
          ? base.threadOrder
          : [thread.id, ...base.threadOrder],
        activeThreadId,
        // A thread's model is authoritative for that thread, but this is the
        // global selection that ordinary conversations open with. Adopting a
        // model the picker withholds — PPT Pro's reserved one — leaves the next
        // new task with no model it can offer and a composer that cannot send.
        selectedModelId: activeThreadId === thread.id
          && thread.model
          && selectReadyModel(base, thread.model)
          ? thread.model
          : base.selectedModelId,
      };
      break;
    }
    case "thread.archived": {
      const payload = decodedEvent.payload as { threadId: string };
      next = removeActiveThread(base, payload.threadId);
      break;
    }
    case "thread.unarchived":
      // The event carries only an ID. Commands hydrate the authoritative Thread.
      break;
    case "thread.compactionChanged": {
      const payload = decodedEvent.payload as {
        threadId: string;
        compacting: boolean;
      };
      const compactingThreadIds = { ...base.compactingThreadIds };
      if (payload.compacting) compactingThreadIds[payload.threadId] = true;
      else delete compactingThreadIds[payload.threadId];
      next = { ...base, compactingThreadIds };
      break;
    }
    case "thread.contextUsageUpdated": {
      const payload = decodedEvent.payload as {
        threadId: string;
        usage: WorkbenchState["contextUsageByThread"][string];
      };
      next = {
        ...base,
        contextUsageByThread: {
          ...base.contextUsageByThread,
          [payload.threadId]: payload.usage,
        },
      };
      break;
    }
    case "interaction.updated": {
      const { data } = decodedEvent.payload as { data: PendingInteraction[] };
      next = {
        ...base,
        interactions: Object.fromEntries(data.map((item) => [item.id, item])),
      };
      break;
    }
    case "runtime.stateChanged": {
      const payload = decodedEvent.payload as { state: ProductState };
      next = {
        ...base,
        rootState: payload.state,
      };
      break;
    }
    case "runtime.resyncRequired":
      next = { ...base, resyncRequired: true };
      break;
    case "selectedChannel.wechat.refreshProgress":
    case "selectedChannel.wechat.subscriptionOperationsUpdated":
    case "selectedChannel.wechat.subscriptionNotificationsUpdated":
    case "selectedChannel.rss.syncProgress":
    case "selectedChannel.rss.updated":
    case "selectedChannel.followedCompanies.progress":
    case "selectedChannel.followedCompanies.updated": {
      try {
        const selectedChannel = reduceSelectedChannelEvent(base.selectedChannel, decodedEvent);
        next = {
          ...base,
          selectedChannel: selectedChannel ?? base.selectedChannel,
        };
      } catch {
        return {
          state: { ...state, resyncRequired: true },
          outcome: "resyncRequired",
        };
      }
      break;
    }
    case "transferStation.updated": {
      const snapshot = decodedEvent.payload as Pick<
        WorkbenchState["transferStation"],
        "items"
      >;
      next = {
        ...base,
        transferStation: {
          ...base.transferStation,
          items: snapshot.items,
          loadStatus: "ready",
        },
      };
      break;
    }
    default:
      break;
  }
  return { state: next, outcome: "applied" };
}

function invalidatedAccountPrivateProjection(): Partial<WorkbenchState> {
  const initial = initialWorkbenchState();
  return {
    threads: initial.threads,
    threadOrder: initial.threadOrder,
    threadMetadata: initial.threadMetadata,
    archivedThreads: initial.archivedThreads,
    archivedThreadOrder: initial.archivedThreadOrder,
    archivedThreadsFailure: initial.archivedThreadsFailure,
    activeThreadId: initial.activeThreadId,
    projects: initial.projects,
    projectOrder: initial.projectOrder,
    tasksByProject: initial.tasksByProject,
    placements: initial.placements,
    activeProjectId: initial.activeProjectId,
    filePagesByRoot: initial.filePagesByRoot,
    fileSearchByRoot: initial.fileSearchByRoot,
    fileInvalidationsByRoot: initial.fileInvalidationsByRoot,
    fileRefreshVersionsByRoot: initial.fileRefreshVersionsByRoot,
    draftPlacement: initial.draftPlacement,
    placementMovingThreadIds: initial.placementMovingThreadIds,
    placementFailure: initial.placementFailure,
    interactions: initial.interactions,
    compactingThreadIds: initial.compactingThreadIds,
    contextUsageByThread: initial.contextUsageByThread,
    autoCompactSettings: initial.autoCompactSettings,
    savingAutoCompactSettings: initial.savingAutoCompactSettings,
    historyRerunBySource: initial.historyRerunBySource,
    meetingTranscription: initial.meetingTranscription,
  };
}

// Refresh only thread-level metadata from a `thread.updated` snapshot, keeping the fold-owned `turns`
// (S3 seed-only semantics). Preserves object identity when nothing changed so React skips re-renders.
function mergeThreadMetadata(existing: ThreadResource, incoming: ThreadResource): ThreadResource {
  incoming = preserveThreadOrigin(existing, incoming);
  if (
    existing.name === incoming.name
    && existing.preview === incoming.preview
    && existing.ephemeral === incoming.ephemeral
    && existing.modelProvider === incoming.modelProvider
    && existing.model === incoming.model
    && existing.reasoningEffort === (incoming.reasoningEffort ?? existing.reasoningEffort)
    && existing.cwd === incoming.cwd
    && existing.threadSource === incoming.threadSource
    && existing.updatedAt === incoming.updatedAt
    && existing.recencyAt === incoming.recencyAt
  ) {
    return existing;
  }
  return {
    ...existing,
    name: incoming.name,
    preview: incoming.preview,
    ephemeral: incoming.ephemeral,
    modelProvider: incoming.modelProvider,
    model: incoming.model,
    reasoningEffort: incoming.reasoningEffort ?? existing.reasoningEffort,
    cwd: incoming.cwd,
    threadSource: incoming.threadSource,
    updatedAt: incoming.updatedAt,
    recencyAt: incoming.recencyAt,
  };
}

function accountIdentity(account: AccountSnapshot): string {
  return accountAuthorityIdentity(account);
}

function isOlderOrConflictingAuthority(
  current: AccountSnapshot,
  incoming: AccountSnapshot,
): boolean {
  const currentEpoch = current.accountEpoch ?? 0;
  const incomingEpoch = incoming.accountEpoch ?? 0;
  if (incomingEpoch !== currentEpoch) return incomingEpoch < currentEpoch;
  return current.authenticated !== incoming.authenticated
    || current.access !== incoming.access
    || (current.accountId ?? current.user?.id ?? null)
      !== (incoming.accountId ?? incoming.user?.id ?? null)
    || (current.authoritySource ?? "fixture")
      !== (incoming.authoritySource ?? "fixture");
}

function accountState(
  account: AccountSnapshot,
): ProductState {
  if (account.access === "signedOut") {
    return "signedOut";
  }
  if (account.access === "inviteRequired") {
    return "inviteRequired";
  }
  if (account.access === "expired" || account.access === "revoked" || account.access === "switching") {
    return account.access;
  }
  return account.authoritySource === "lastKnownGood" ? "degraded" : "ready";
}
