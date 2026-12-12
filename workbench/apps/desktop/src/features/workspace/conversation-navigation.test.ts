import { describe, expect, it } from "vitest";

import type { PlacementResource, ThreadResource } from "../../local-backend/contracts";
import {
  buildConversationNavigation,
  parseConversationOrigin,
} from "./conversation-navigation";

function thread(id: string, threadSource?: string): ThreadResource {
  return {
    id,
    name: id,
    preview: id,
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "/workspace",
    threadSource,
    turns: [],
  };
}

function placement(
  threadId: string,
  target: PlacementResource["target"],
): PlacementResource {
  return { threadId, target, revision: 0, updatedAt: 1 };
}

describe("parseConversationOrigin", () => {
  it("normalizes legacy and foreign sources to standard", () => {
    expect(parseConversationOrigin(undefined)).toEqual({ type: "standard" });
    expect(parseConversationOrigin("foreign-client")).toEqual({ type: "standard" });
    expect(parseConversationOrigin("catalyst:quickstart:has spaces"))
      .toEqual({ type: "standard" });
  });

  it("parses bounded Workbench launcher sources", () => {
    expect(parseConversationOrigin("catalyst:quickstart:industry-report"))
      .toEqual({ type: "quickstart", launcherId: "industry-report" });
    expect(parseConversationOrigin("catalyst:meeting:meeting-minute"))
      .toEqual({ type: "meeting", launcherId: "meeting-minute" });
  });

  it("parses PPT Pro as its own fixed origin", () => {
    expect(parseConversationOrigin("catalyst:ppt-pro"))
      .toEqual({ type: "pptPro" });
  });

  it("treats legacy research conversations as ordinary tasks", () => {
    expect(parseConversationOrigin("catalyst:selected-channel:home"))
      .toEqual({ type: "standard" });
  });

  it("parses the hidden Meeting workspace as its own origin", () => {
    expect(parseConversationOrigin("catalyst:meeting:workspace"))
      .toEqual({ type: "meetingWorkspace" });
  });
});

describe("buildConversationNavigation", () => {
  it("splits only temporary conversations by origin and placement", () => {
    const threads = {
      standard: thread("standard"),
      quick: thread("quick", "catalyst:quickstart:industry-report"),
      meeting: thread("meeting", "catalyst:meeting:meeting-minute"),
      ppt: thread("ppt", "catalyst:ppt-pro"),
      "quick-project": thread("quick-project", "catalyst:quickstart:industry-report"),
      "meeting-group": thread("meeting-group", "catalyst:meeting:meeting-minute"),
    };
    const placements = {
      standard: placement("standard", { type: "temporary" }),
      quick: placement("quick", { type: "temporary" }),
      meeting: placement("meeting", { type: "temporary" }),
      "quick-project": placement("quick-project", {
        type: "projectRoot",
        projectId: "project-1",
      }),
      "meeting-group": placement("meeting-group", {
        type: "task",
        projectId: "project-1",
        taskId: "group-1",
      }),
    };

    expect(buildConversationNavigation({
      activeThreadId: null,
      placements,
      threadOrder: Object.keys(threads),
      threads,
    })).toMatchObject({
      tasks: { all: ["standard"] },
      quickstart: { all: ["quick"] },
      meeting: { all: ["meeting"] },
      pptPro: { all: ["ppt"] },
    });
  });

  it("preserves legacy research conversations in ordinary history", () => {
    const ordinary = thread("ordinary");
    const home = thread("home", "catalyst:selected-channel:home");

    expect(buildConversationNavigation({
      activeThreadId: null,
      placements: {},
      threadOrder: [ordinary.id, home.id],
      threads: { [ordinary.id]: ordinary, [home.id]: home },
    })).toMatchObject({
      tasks: { all: [ordinary.id, home.id] },
      quickstart: { all: [] },
      meeting: { all: [] },
      pptPro: { all: [] },
    });
  });

  it("excludes hidden Meeting workspaces from every conversation history", () => {
    const ordinary = thread("ordinary");
    const hidden = thread("hidden", "catalyst:meeting:workspace");
    const legacy = thread("legacy", "catalyst:meeting:meeting-minute");

    expect(buildConversationNavigation({
      activeThreadId: hidden.id,
      placements: {},
      threadOrder: [ordinary.id, hidden.id, legacy.id],
      threads: {
        [ordinary.id]: ordinary,
        [hidden.id]: hidden,
        [legacy.id]: legacy,
      },
    })).toMatchObject({
      tasks: { all: [ordinary.id] },
      quickstart: { all: [] },
      meeting: { all: [legacy.id] },
    });
  });

  it("shows five recent rows plus an older active row without changing remaining count", () => {
    const ids = Array.from({ length: 7 }, (_, index) => `thread-${index + 1}`);
    const threads = Object.fromEntries(ids.map((id) => [id, thread(id)]));
    const result = buildConversationNavigation({
      activeThreadId: "thread-7",
      placements: {},
      threadOrder: ids,
      threads,
    });

    expect(result.tasks.all).toEqual(ids);
    expect(result.tasks.collapsed).toEqual([
      "thread-1",
      "thread-2",
      "thread-3",
      "thread-4",
      "thread-5",
      "thread-7",
    ]);
    expect(result.tasks.remaining).toBe(2);
  });

  it("bounds PPT Pro history independently and keeps an older active row visible", () => {
    const ids = Array.from({ length: 7 }, (_, index) => `ppt-${index + 1}`);
    const threads = Object.fromEntries(
      ids.map((id) => [id, thread(id, "catalyst:ppt-pro")]),
    );
    const result = buildConversationNavigation({
      activeThreadId: "ppt-7",
      placements: {},
      threadOrder: ids,
      threads,
    });

    expect(result.pptPro.all).toEqual(ids);
    expect(result.pptPro.collapsed).toEqual([
      "ppt-1",
      "ppt-2",
      "ppt-3",
      "ppt-4",
      "ppt-5",
      "ppt-7",
    ]);
    expect(result.pptPro.remaining).toBe(2);
    expect(result.tasks.all).toEqual([]);
  });
});
