// Boundary: Workbench Renderer navigation-order tests; verifies manual order and activity rules stay local.

import { beforeEach, describe, expect, it } from "vitest";

import type { ThreadResource } from "../../local-backend/contracts";
import {
  mergeManualOrder,
  moveIdBefore,
  NAVIGATION_ORDER_SETTINGS_KEY,
  orderProjectConversationIds,
  readNavigationOrderSettings,
} from "./navigation-order";

describe("navigation order", () => {
  beforeEach(() => localStorage.clear());

  it("sorts project conversations by latest activity until the container is manually ordered", () => {
    const threads = {
      older: thread("older", 10),
      newest: thread("newest", 30),
      middle: thread("middle", 20),
    };

    expect(orderProjectConversationIds(
      ["older", "newest", "middle"],
      threads,
    )).toEqual(["newest", "middle", "older"]);
    expect(orderProjectConversationIds(
      ["older", "newest", "middle"],
      threads,
      ["older", "newest", "middle"],
    )).toEqual(["older", "newest", "middle"]);
  });

  it("places newly discovered conversations on top of a manually ordered container", () => {
    const threads = {
      older: thread("older", 10),
      newest: thread("newest", 30),
      middle: thread("middle", 20),
    };

    // "older" is the only manually ordered entry; "newest" and "middle" are new
    // and must land at the top ordered by latest activity, ahead of the manual entry.
    expect(orderProjectConversationIds(
      ["older", "newest", "middle"],
      threads,
      ["older"],
    )).toEqual(["newest", "middle", "older"]);
  });

  it("does not promote a restored conversation by its maintenance update time", () => {
    const restored = {
      ...thread("restored", 10),
      updatedAt: 100,
      recencyAt: 10,
      turns: [],
    };
    const recent = thread("recent", 20);

    expect(orderProjectConversationIds(
      ["restored", "recent"],
      { restored, recent },
    )).toEqual(["recent", "restored"]);
  });

  it("moves only inside the current layer and appends newly discovered IDs", () => {
    expect(moveIdBefore(["one", "two", "three"], "three", "one"))
      .toEqual(["three", "one", "two"]);
    expect(moveIdBefore(["one", "two"], "outside", "one"))
      .toEqual(["one", "two"]);
    expect(mergeManualOrder(["two", "one", "removed"], ["one", "two", "new"]))
      .toEqual(["two", "one", "new"]);
    expect(mergeManualOrder(
      ["two", "one", "removed"],
      ["one", "two", "new"],
      { newIdsToFront: true },
    )).toEqual(["new", "two", "one"]);
    expect(mergeManualOrder(
      ["one"],
      ["one", "new-a", "new-b"],
      {
        newIdsToFront: true,
        activity: (id) => ({ "new-a": 10, "new-b": 20 } as Record<string, number>)[id] ?? 0,
      },
    )).toEqual(["new-b", "new-a", "one"]);
  });

  it("restores valid preferences without accepting unknown primary sections", () => {
    localStorage.setItem(`${NAVIGATION_ORDER_SETTINGS_KEY}.account.account-a`, JSON.stringify({
      primarySectionOrder: ["projects", "unknown", "quickstart"],
      projectOrder: ["project-2", "project-1"],
      threadOrderByScope: { tasks: ["thread-2", "thread-1"], broken: "bad" },
    }));

    expect(readNavigationOrderSettings("account-a")).toEqual({
      primarySectionOrder: ["projects", "quickstart"],
      projectOrder: ["project-2", "project-1"],
      threadOrderByScope: { tasks: ["thread-2", "thread-1"] },
    });
  });

  it("does not restore account A navigation ids for account B", () => {
    localStorage.setItem(`${NAVIGATION_ORDER_SETTINGS_KEY}.account.account-a`, JSON.stringify({
      projectOrder: ["project-a"],
      researchReportOrder: ["report-a"],
    }));

    expect(readNavigationOrderSettings("account-b")).toEqual({});
    expect(readNavigationOrderSettings("account-a").projectOrder).toEqual(["project-a"]);
  });
});

function thread(id: string, activity: number): ThreadResource {
  return {
    id,
    name: id,
    preview: id,
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "/workspace",
    turns: [{
      id: `turn-${id}`,
      state: "completed",
      items: [],
      completedAt: activity,
    }],
  };
}
