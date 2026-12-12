import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import type {
  ArtifactResource,
  PermissionMode,
  ReasoningEffort,
  SkillReference,
  TurnAttachment,
} from "../../local-backend/contracts";
import { toAppFailure, type AppFailure } from "../../local-backend/app-failure";
import { recordFailure } from "../../platform/error-diagnostics";
import { importTurnAttachment } from "../../platform/turn-attachments";
import {
  artifactCatalogRefreshKey,
  artifactsForThread,
} from "../artifacts/artifact-model";
import type { ComposerDraftInjection } from "../composer/Composer";
import { visibleArtifacts } from "../artifacts/visible-artifacts";
import type { ImageAnnotationDraft } from "./ImageAnnotationDialog";
import { conversationInstructions } from "./conversation-navigator-model";
import type {
  ConversationDraftInput,
  ConversationWorkspaceProps,
} from "./conversation-workspace-types";
import type { FollowUpDraft } from "./follow-up-queue";
import { FollowUpQueueStore } from "./follow-up-queue-store";
import { useConversationScroll } from "./useConversationScroll";

export function useConversationWorkspace(props: ConversationWorkspaceProps) {
  const {
    actions,
    externalOptimisticSubmission,
    recoveryRevision = 0,
    discardedGuidanceRevision = 0,
    interactions,
    thread,
    threads,
  } = props;
  const [optimisticPrompt, setOptimisticPrompt] = useState<string | null>(null);
  const [optimisticInput, setOptimisticInput] = useState<{
    attachments: TurnAttachment[];
  } | null>(null);
  const optimisticKnownUserItemIds = useRef(new Set<string>());
  const [composerDraft, setComposerDraft] =
    useState<ComposerDraftInjection | null>(null);
  const composerDraftRevision = useRef(0);
  // Queued follow-ups are owned above the workspace so switching tasks cannot drop instructions
  // that are still waiting for the running turn. Standalone consumers keep a private queue.
  const ownedFollowUpStore = useRef<FollowUpQueueStore | null>(null);
  if (!props.followUpQueue && !ownedFollowUpStore.current) {
    ownedFollowUpStore.current = new FollowUpQueueStore();
  }
  const followUpStore = props.followUpQueue ?? ownedFollowUpStore.current!;
  const followUpQueues = useSyncExternalStore(
    followUpStore.subscribe,
    followUpStore.queues,
  );
  const followUpFailures = useSyncExternalStore(
    followUpStore.subscribe,
    followUpStore.failures,
  );
  // Manual recovery and discarded guidance both mean an unproven request: pause those drafts for
  // explicit customer handling instead of dropping or replaying them.
  const invalidationFence = `${recoveryRevision}:${discardedGuidanceRevision}`;
  useLayoutEffect(() => {
    followUpStore.applyInvalidationFence(invalidationFence);
  }, [followUpStore, invalidationFence]);
  const [artifactCatalog, setArtifactCatalog] = useState<ArtifactResource[]>([]);
  const [artifactLoadFailure, setArtifactLoadFailure] = useState<AppFailure | null>(null);
  const [artifactReloadRevision, setArtifactReloadRevision] = useState(0);
  const runningTurn = thread?.turns.find((turn) => turn.state === "inProgress");
  const effectiveOptimisticPrompt =
    externalOptimisticSubmission?.prompt ?? optimisticPrompt;
  const effectiveOptimisticInput = externalOptimisticSubmission
    ? {
        attachments: externalOptimisticSubmission.attachments,
      }
    : optimisticInput;
  const conversationMode =
    !thread && !effectiveOptimisticPrompt ? "is-empty" : "is-active";
  const artifactRefreshKey = artifactCatalogRefreshKey(thread);
  const artifacts = useMemo(
    () => thread
      ? artifactsForThread(visibleArtifacts(artifactCatalog), thread.id)
      : [],
    [artifactCatalog, thread],
  );
  const instructions = useMemo(
    () => conversationInstructions(thread),
    [thread],
  );

  useEffect(() => {
    props.onActivityChange?.(effectiveOptimisticInput !== null);
    return () => props.onActivityChange?.(false);
  }, [effectiveOptimisticInput, props.onActivityChange]);

  useEffect(() => {
    const list = actions.onListArtifacts;
    if (!thread || !list) {
      setArtifactCatalog([]);
      setArtifactLoadFailure(null);
      return;
    }
    let active = true;
    setArtifactLoadFailure(null);
    void list().then(
      (resource) => {
        if (!active) return;
        setArtifactCatalog(resource.data);
        setArtifactLoadFailure(null);
      },
      (error) => {
        recordFailure("conversation.artifact.list", error);
        if (active) setArtifactLoadFailure(toAppFailure(error, {
          status: null,
          code: "artifact_catalog_load_failed",
          message: "产物加载失败。",
          action: "请检查连接后重试。",
          retryable: true,
          diagnostic: null,
        }));
      },
    );
    return () => {
      active = false;
    };
  }, [
    actions.onListArtifacts,
    artifactRefreshKey,
    artifactReloadRevision,
    thread?.id,
  ]);

  const optimisticIsAuthoritative = Boolean(
    effectiveOptimisticPrompt && thread?.turns.some((turn) => (
      turn.items.some((item) => (
        item.kind === "userMessage"
        && !(externalOptimisticSubmission
          ? externalOptimisticSubmission.knownUserItemIds.includes(item.id)
          : optimisticKnownUserItemIds.current.has(item.id))
      ))
    )),
  );
  useEffect(() => {
    if (!optimisticIsAuthoritative) return;
    setOptimisticPrompt(null);
    setOptimisticInput(null);
    props.onExternalOptimisticClear?.();
  }, [optimisticIsAuthoritative, props.onExternalOptimisticClear]);

  const scroll = useConversationScroll(thread?.id);
  const timelineItemLocatorRef = useRef<((itemId: string) => void) | null>(null);
  const locateInstruction = useCallback((itemId: string) => {
    if (timelineItemLocatorRef.current) {
      timelineItemLocatorRef.current(itemId);
      return;
    }
    const viewport = scroll.viewportRef.current;
    const target = Array.from(
      viewport?.querySelectorAll<HTMLElement>(
        "[data-conversation-item-id]",
      ) ?? [],
    ).find((element) => element.dataset.conversationItemId === itemId);
    if (!target) return;
    viewport?.querySelector(".is-navigation-target")
      ?.classList.remove("is-navigation-target");
    target.classList.add("is-navigation-target");
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    window.setTimeout(
      () => target.classList.remove("is-navigation-target"),
      1_600,
    );
  }, [scroll.viewportRef]);

  const injectDraft = useCallback((draft: ConversationDraftInput) => {
    setComposerDraft({
      ...draft,
      revision: ++composerDraftRevision.current,
    });
  }, []);
  const annotateGeneratedImage = useCallback(
    async (draft: ImageAnnotationDraft) => {
      const attachment =
        await importTurnAttachment(draft.file);
      if (!attachment) throw new Error("annotation_import_failed");
      injectDraft({ attachments: [attachment], prompt: draft.prompt });
    },
    [injectDraft],
  );
  const editGeneratedImage = useCallback(
    (attachment: TurnAttachment) => {
      if (attachment.kind !== "image") return;
      injectDraft({
        attachments: [{ ...attachment, draftRole: "imageEditTarget" }],
      });
    },
    [injectDraft],
  );
  const addMessageToConversation = useCallback(
    (text: string) => {
      injectDraft({ attachments: [], quotes: [text] });
    },
    [injectDraft],
  );

  const send = useCallback(async (
    prompt: string,
    skills: SkillReference[],
    attachments: TurnAttachment[],
    reasoningEffort: ReasoningEffort,
    permissionMode: PermissionMode,
  ) => {
    setComposerDraft(null);
    if (thread && runningTurn) {
      const draft: FollowUpDraft = {
        attachments: attachments.map(copyTurnAttachment),
        permissionMode,
        prompt,
        reasoningEffort,
        skills: skills.map((skill) => ({ ...skill })),
      };
      followUpStore.enqueue(thread.id, draft);
      return;
    }
    optimisticKnownUserItemIds.current = new Set(
      thread?.turns.flatMap((turn) => turn.items)
        .filter((item) => item.kind === "userMessage")
        .map((item) => item.id) ?? [],
    );
    flushSync(() => {
      setOptimisticPrompt(prompt);
      setOptimisticInput({
        attachments: attachments.map(copyTurnAttachment),
      });
    });
    // A deliberate new send changes reading intent; background output does not.
    scroll.scrollToBottom("auto");
    try {
      await actions.onSend(
        prompt,
        skills,
        attachments,
        reasoningEffort,
        permissionMode,
      );
    } catch (error) {
      setOptimisticPrompt(null);
      setOptimisticInput(null);
      throw error;
    }
  }, [actions, followUpStore, runningTurn, scroll.scrollToBottom, thread]);

  const deleteQueuedFollowUp = useCallback((itemId: string) => {
    if (!thread) return;
    followUpStore.paused.delete(itemId);
    if (followUpStore.blocked.get(thread.id) === itemId) {
      followUpStore.blocked.delete(thread.id);
    }
    followUpStore.delete(thread.id, itemId);
  }, [followUpStore, thread]);
  const guideQueuedFollowUp = useCallback(async (itemId: string) => {
    if (props.disabled || !thread) return;
    const item = followUpStore.find(thread.id, itemId);
    if (!item) return;
    // A queued message stays actionable after its turn ended: steer the turn that is still running,
    // otherwise start the follow-up turn automatic dispatch would have started. Without the second
    // path a single rejected dispatch froze the whole queue behind its blocked head.
    const guide = runningTurn ? actions.onGuideFollowUp : undefined;
    const start = actions.onStartFollowUp;
    if (!guide && !start) return;
    if (followUpStore.blocked.get(thread.id) === itemId) {
      followUpStore.blocked.delete(thread.id);
    }
    const attemptGeneration = (followUpStore.attemptGenerations.get(thread.id) ?? 0) + 1;
    followUpStore.attemptGenerations.set(thread.id, attemptGeneration);
    if (guide) {
      optimisticKnownUserItemIds.current = new Set(
        thread.turns.flatMap((turn) => turn.items)
          .filter((candidate) => candidate.kind === "userMessage")
          .map((candidate) => candidate.id),
      );
      flushSync(() => {
        setOptimisticPrompt(item.draft.prompt);
        setOptimisticInput({
          attachments: [],
        });
      });
    } else {
      followUpStore.dispatching.set(
        thread.id,
        thread.turns.at(-1)?.id ?? null,
      );
    }
    followUpStore.delete(thread.id, itemId);
    followUpStore.clearFailure(thread.id);
    followUpStore.paused.delete(itemId);
    const attemptFence = followUpStore.invalidationFence();
    const pending = { threadId: thread.id, item };
    followUpStore.pending.set(item.id, pending);
    try {
      await (guide && runningTurn
        ? guide(thread.id, runningTurn.id, item.draft)
        : start!(thread.id, item.draft));
    } catch (error) {
      recordFailure(
        guide ? "conversation.follow-up.guide" : "conversation.follow-up.start",
        error,
      );
      if (followUpStore.invalidationFence() !== attemptFence) return;
      followUpStore.blocked.set(thread.id, item.id);
      if (!guide) followUpStore.dispatching.delete(thread.id);
      followUpStore.restore(thread.id, item);
      if (followUpStore.attemptGenerations.get(thread.id) !== attemptGeneration) return;
      if (guide) {
        setOptimisticPrompt(null);
        setOptimisticInput(null);
      }
      followUpStore.failThread(thread.id, toAppFailure(error, guide
        ? {
          status: null,
          code: "follow_up_guide_failed",
          message: "引导未送达，消息已恢复到队列。",
          action: "请重试引导已恢复的后续消息。",
          retryable: true,
          diagnostic: null,
        }
        : {
          status: null,
          code: "follow_up_start_failed",
          message: "后续消息未能启动，已恢复到队列。",
          action: "请重试发送已恢复的后续消息。",
          retryable: true,
          diagnostic: null,
        }));
    } finally {
      if (followUpStore.pending.get(item.id) === pending) {
        followUpStore.pending.delete(item.id);
      }
      // An invalidation handed this draft back to the queue, so the optimistic echo must stop
      // claiming the message was delivered.
      if (guide && followUpStore.invalidationFence() !== attemptFence) {
        setOptimisticPrompt(null);
        setOptimisticInput(null);
      }
    }
  }, [actions, followUpStore, props.disabled, runningTurn, thread]);

  useEffect(() => {
    const start = actions.onStartFollowUp;
    if (!start || props.disabled) return;
    for (const [threadId, previousLastTurnId] of followUpStore.dispatching) {
      const currentLastTurnId = threads[threadId]?.turns.at(-1)?.id ?? null;
      if (currentLastTurnId !== previousLastTurnId) {
        followUpStore.dispatching.delete(threadId);
      }
    }
    const nextThreadId = Object.keys(followUpQueues).find((threadId) => {
      const queuedThread = threads[threadId];
      const nextItem = followUpQueues[threadId]?.[0];
      return queuedThread
        && !queuedThread.turns.some((turn) => turn.state === "inProgress")
        && !followUpStore.dispatching.has(threadId)
        && nextItem !== undefined
        && !followUpStore.paused.has(nextItem.id)
        && followUpStore.blocked.get(threadId) !== nextItem.id;
    });
    if (!nextThreadId) return;
    const expected = followUpQueues[nextThreadId]?.[0];
    if (!expected) return;
    // Claim against the live queue: a concurrent send or delete must never be overwritten by this
    // render's snapshot.
    const item = followUpStore.claimHead(nextThreadId, expected.id);
    if (!item) return;
    followUpStore.dispatching.set(
      nextThreadId,
      threads[nextThreadId]?.turns.at(-1)?.id ?? null,
    );
    followUpStore.clearFailure(nextThreadId);
    const attemptGeneration = (followUpStore.attemptGenerations.get(nextThreadId) ?? 0) + 1;
    followUpStore.attemptGenerations.set(nextThreadId, attemptGeneration);
    const attemptFence = followUpStore.invalidationFence();
    const pending = { threadId: nextThreadId, item };
    followUpStore.pending.set(item.id, pending);
    void start(nextThreadId, item.draft).catch((error) => {
      recordFailure("conversation.follow-up.start", error);
      if (followUpStore.invalidationFence() !== attemptFence) return;
      followUpStore.blocked.set(nextThreadId, item.id);
      followUpStore.dispatching.delete(nextThreadId);
      followUpStore.restore(nextThreadId, item);
      if (followUpStore.attemptGenerations.get(nextThreadId) !== attemptGeneration) return;
      followUpStore.failThread(nextThreadId, toAppFailure(error, {
        status: null,
        code: "follow_up_start_failed",
        message: "后续消息未能启动，已恢复到队列。",
        action: "请重试发送已恢复的后续消息。",
        retryable: true,
        diagnostic: null,
      }));
    }).finally(() => {
      if (followUpStore.pending.get(item.id) === pending) {
        followUpStore.pending.delete(item.id);
      }
    });
  }, [
    actions.onStartFollowUp,
    followUpQueues,
    followUpStore,
    invalidationFence,
    props.disabled,
    threads,
  ]);

  // Removed the 90s turn-stall watchdog: a turn's terminal state now arrives as real turn/completed +
  // `error` notifications folded into turn.state (S1/S4), mirroring the official Codex desktop, which
  // has no such spinner-forever guard.

  return {
    addMessageToConversation,
    annotateGeneratedImage,
    artifactLoadFailed: artifactLoadFailure !== null,
    artifactLoadFailure,
    artifacts,
    composerDraft,
    conversationMode,
    deleteQueuedFollowUp,
    editGeneratedImage,
    followUpError: thread ? followUpFailures[thread.id] ?? null : null,
    followUps: thread ? followUpQueues[thread.id] ?? [] : [],
    // Items that stopped automatic dispatch: the customer must send them explicitly, and the queue
    // behind a held head does not move on its own.
    // Only this thread's unconfirmed guidance; another task's decision is not shown here.
    unconfirmedGuidance: thread
      ? (props.discardedGuidance ?? []).filter((item) => item.threadId === thread.id)
      : [],
    followUpsHeldForCustomer: thread
      ? (followUpQueues[thread.id] ?? [])
        .filter((item) => (
          followUpStore.paused.has(item.id)
          || followUpStore.blocked.get(thread.id) === item.id
        ))
        .map((item) => item.id)
      : [],
    guideQueuedFollowUp,
    injectDraft,
    instructions,
    locateInstruction,
    optimisticInput: effectiveOptimisticInput,
    optimisticPrompt: effectiveOptimisticPrompt,
    reloadArtifacts: () => (
      setArtifactReloadRevision((revision) => revision + 1)
    ),
    runningTurn,
    scroll,
    send,
    timelineItemLocatorRef,
  };
}

function copyTurnAttachment(
  attachment: TurnAttachment,
): TurnAttachment {
  return {
    ...attachment,
    files: attachment.files?.map(copyTurnAttachment),
  };
}
