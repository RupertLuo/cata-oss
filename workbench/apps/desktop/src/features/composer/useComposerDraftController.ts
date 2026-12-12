// Boundary: owns the Composer draft snapshot, synchronous refs, recovery, and reasoning persistence.

import { type SetStateAction, useEffect, useRef, useState } from "react";

import type {
  ReasoningEffort,
  SkillReference,
  TurnAttachment,
} from "../../local-backend/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import type { ReadyModelSelection } from "../../state/workbench-store";
import { defaultReasoningEffortForModel } from "../model-selection/product-models";
import {
  copyConversationDraft,
  type ConversationDraftSnapshot,
  type ConversationDraftUpdater,
} from "./conversation-draft";

interface ComposerDraftControllerOptions {
  initialDraft?: ConversationDraftSnapshot;
  initialPrompt: string;
  initialReasoningEffort?: ReasoningEffort;
  initialSkills: SkillReference[];
  onDraftChange: (draft: ConversationDraftSnapshot) => boolean | void;
  onDraftRecovery?: (
    update: ConversationDraftUpdater,
  ) => ConversationDraftSnapshot | undefined;
  onPromptChange: (prompt: string) => void;
  onReasoningEffortChange?: (reasoningEffort: ReasoningEffort) => Promise<unknown> | void;
  selectedModel: ReadyModelSelection | null;
}

export function useComposerDraftController({
  initialDraft,
  initialPrompt,
  initialReasoningEffort,
  initialSkills,
  onDraftChange,
  onDraftRecovery,
  onPromptChange,
  onReasoningEffortChange,
  selectedModel,
}: ComposerDraftControllerOptions) {
  const seededDraft = copyConversationDraft(initialDraft ?? {
    attachments: [],
    prompt: initialPrompt,
    quotes: [],
    reasoningEffort: initialReasoningEffort
      ?? defaultReasoningEffortForModel(selectedModel),
    skills: copySkills(initialSkills),
  });
  const [draft, setDraft] = useState(seededDraft);
  const draftRef = useRef(seededDraft);
  const attachmentsRef = useRef(seededDraft.attachments);
  const quotesRef = useRef(seededDraft.quotes);
  const lastDraftPublishAccepted = useRef(true);
  const reasoningPersistenceGeneration = useRef(0);

  const updateDraft = (
    update: (current: ConversationDraftSnapshot) => ConversationDraftSnapshot,
  ): ConversationDraftSnapshot => {
    const next = copyConversationDraft(update(draftRef.current));
    draftRef.current = next;
    attachmentsRef.current = next.attachments;
    quotesRef.current = next.quotes;
    setDraft(next);
    lastDraftPublishAccepted.current = onDraftChange(copyConversationDraft(next)) !== false;
    return next;
  };
  const recoverDraft = (update: ConversationDraftUpdater) => {
    const recovered = onDraftRecovery?.(update);
    if (!recovered) return undefined;
    const next = copyConversationDraft(recovered);
    draftRef.current = next;
    attachmentsRef.current = next.attachments;
    quotesRef.current = next.quotes;
    setDraft(next);
    return next;
  };
  const setPrompt = (update: SetStateAction<string>) => updateDraft((current) => ({
    ...current,
    prompt: resolveDraftValue(current.prompt, update),
  }));
  const setQuotes = (update: SetStateAction<string[]>) => updateDraft((current) => ({
    ...current,
    quotes: resolveDraftValue(current.quotes, update),
  }));
  const setSkills = (update: SetStateAction<SkillReference[]>) => updateDraft((current) => ({
    ...current,
    skills: resolveDraftValue(current.skills, update),
  }));
  const setReasoningEffort = (update: SetStateAction<ReasoningEffort>) => (
    updateDraft((current) => ({
      ...current,
      reasoningEffort: resolveDraftValue(current.reasoningEffort, update),
    }))
  );
  const updateAttachments = (update: (current: TurnAttachment[]) => TurnAttachment[]) => {
    const next = updateDraft((current) => ({
      ...current,
      attachments: update(current.attachments),
    }));
    return next.attachments;
  };
  const changeReasoningEffort = (
    next: ReasoningEffort,
    source: "model" | "user",
  ) => {
    const previous = draftRef.current.reasoningEffort;
    setReasoningEffort(next);
    if (source !== "user" || !onReasoningEffortChange) return;
    const generation = ++reasoningPersistenceGeneration.current;
    void Promise.resolve().then(() => onReasoningEffortChange(next)).catch((error: unknown) => {
      recordFailure("composer.reasoning-effort.change", error);
      if (
        reasoningPersistenceGeneration.current === generation
        && draftRef.current.reasoningEffort === next
      ) setReasoningEffort(previous);
    });
  };

  useEffect(() => {
    onPromptChange(draft.prompt);
  }, [onPromptChange, draft.prompt]);

  return {
    attachmentsRef,
    changeReasoningEffort,
    draft,
    draftRef,
    lastDraftPublishAccepted,
    quotesRef,
    recoverDraft,
    setPrompt,
    setQuotes,
    setReasoningEffort,
    setSkills,
    updateAttachments,
    updateDraft,
  };
}

function resolveDraftValue<T>(current: T, update: SetStateAction<T>): T {
  return typeof update === "function"
    ? (update as (value: T) => T)(current)
    : update;
}

function copySkills(skills: SkillReference[]): SkillReference[] {
  return skills.map((skill) => ({ ...skill }));
}
