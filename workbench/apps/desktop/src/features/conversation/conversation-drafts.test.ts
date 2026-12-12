import { describe, expect, it } from "vitest";

import type { ConversationDraftSnapshot } from "./conversation-drafts";
import {
  ConversationDraftRegistry,
  NEW_TASK_DRAFT_KEY,
  copyConversationDraft,
  threadConversationDraftKey,
} from "./conversation-drafts";

function completeDraft(prompt: string): ConversationDraftSnapshot {
  return {
    attachments: [{
      entryKind: "directory",
      files: [{ kind: "file", name: "brief.pdf", path: "/work/brief.pdf" }],
      kind: "file",
      name: "work",
      path: "/work",
    }],
    prompt,
    quotes: ["quoted answer"],
    reasoningEffort: "xhigh",
    skills: [{ id: "skill-1", version: "1.0.0" }],
  };
}

describe("conversation drafts", () => {
  it("copies every mutable layer", () => {
    const source = completeDraft("new task");
    const copy = copyConversationDraft(source);
    copy.attachments[0]!.files![0]!.name = "changed.pdf";
    copy.skills[0]!.version = "2.0.0";
    copy.quotes.push("another quote");
    expect(source).toEqual(completeDraft("new task"));
  });

  it("stores independent copied drafts", () => {
    const registry = new ConversationDraftRegistry();
    registry.write(NEW_TASK_DRAFT_KEY, completeDraft("new"));
    registry.write(threadConversationDraftKey("thread-1"), completeDraft("one"));
    const read = registry.read(NEW_TASK_DRAFT_KEY)!;
    read.prompt = "mutated read";
    expect(registry.read(NEW_TASK_DRAFT_KEY)?.prompt).toBe("new");
    expect(registry.read(threadConversationDraftKey("thread-1"))?.prompt).toBe("one");
  });

  it("prunes missing threads but retains new-task", () => {
    const registry = new ConversationDraftRegistry();
    registry.write(NEW_TASK_DRAFT_KEY, completeDraft("new"));
    registry.write(threadConversationDraftKey("keep"), completeDraft("keep"));
    registry.write(threadConversationDraftKey("remove"), completeDraft("remove"));
    registry.pruneThreads(new Set(["keep"]));
    expect(registry.read(NEW_TASK_DRAFT_KEY)?.prompt).toBe("new");
    expect(registry.read(threadConversationDraftKey("keep"))?.prompt).toBe("keep");
    expect(registry.read(threadConversationDraftKey("remove"))).toBeUndefined();
  });

  it("rejects stale writes but lets their recovery merge into the latest draft", () => {
    const registry = new ConversationDraftRegistry();
    const key = threadConversationDraftKey("thread-1");
    registry.write(key, completeDraft("submitted"));
    const submittedSession = registry.openSession(key);
    expect(submittedSession.activate()).toBe(true);
    expect(submittedSession.write({
      ...completeDraft("submitted"),
      attachments: [],
      prompt: "",
      quotes: [],
    })).toBe(true);

    const currentSession = registry.openSession(key);
    expect(currentSession.activate()).toBe(true);
    expect(currentSession.write({
      ...completeDraft("newer input"),
      attachments: [{ kind: "file", name: "new.pdf", path: "/work/new.pdf" }],
      quotes: ["new quote"],
    })).toBe(true);
    expect(submittedSession.write(completeDraft("stale overwrite"))).toBe(false);

    const recovered = submittedSession.recover((current) => ({
      ...current,
      attachments: [
        ...completeDraft("submitted").attachments,
        ...current.attachments,
      ],
      prompt: current.prompt || "submitted",
      quotes: ["quoted answer", ...current.quotes],
    }));
    expect(recovered).toEqual({
      ...completeDraft("newer input"),
      attachments: [
        ...completeDraft("submitted").attachments,
        { kind: "file", name: "new.pdf", path: "/work/new.pdf" },
      ],
      quotes: ["quoted answer", "new quote"],
    });
    expect(registry.read(key)).toEqual(recovered);
  });

  it("invalidates pending sessions when their thread is pruned", () => {
    const registry = new ConversationDraftRegistry();
    const key = threadConversationDraftKey("remove");
    registry.write(key, completeDraft("remove"));
    const pending = registry.openSession(key);
    expect(pending.activate()).toBe(true);

    registry.pruneThreads(new Set());

    expect(pending.write(completeDraft("resurrected"))).toBe(false);
    expect(pending.recover(() => completeDraft("resurrected"))).toBeUndefined();
    expect(registry.read(key)).toBeUndefined();
  });

  it("keeps a pruned session invalid after the same thread id returns", () => {
    const registry = new ConversationDraftRegistry();
    const key = threadConversationDraftKey("archived");
    registry.write(key, completeDraft("before archive"));
    const beforeArchive = registry.openSession(key);
    expect(beforeArchive.activate()).toBe(true);

    registry.pruneThreads(new Set());
    registry.pruneThreads(new Set(["archived"]));
    registry.write(key, completeDraft("after unarchive"));
    expect(registry.openSession(key).activate()).toBe(true);

    expect(beforeArchive.recover(() => completeDraft("stale recovery"))).toBeUndefined();
    expect(registry.read(key)?.prompt).toBe("after unarchive");
  });
});
