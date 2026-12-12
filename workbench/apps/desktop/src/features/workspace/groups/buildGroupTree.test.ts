import { describe, expect, it } from "vitest";

import type { PlacementResource, TaskResource } from "../../../local-backend/contracts";
import { buildGroupTree } from "./buildGroupTree";

const task = (
  id: string,
  parentTaskId: string | null,
  overrides: Partial<TaskResource> = {},
): TaskResource => ({
  id,
  projectId: "project-1",
  parentTaskId,
  title: id,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const placement = (
  threadId: string,
  taskId: string,
): PlacementResource => ({
  threadId,
  target: { type: "task", projectId: "project-1", taskId },
  revision: 1,
  updatedAt: 1,
});

describe("buildGroupTree", () => {
  it("flattens legacy levels in stable depth-first order while preserving direct conversations", () => {
    const result = buildGroupTree({
      projectId: "project-1",
      tasks: [
        task("root-b", null),
        task("child-b", "root-a"),
        task("root-a", null),
        task("child-a", "root-a"),
        task("grandchild", "child-a"),
      ],
      placements: {
        "thread-root": placement("thread-root", "root-a"),
        "thread-child-2": placement("thread-child-2", "child-a"),
        "thread-child-1": placement("thread-child-1", "child-a"),
      },
      threadOrder: ["thread-child-1", "thread-root", "thread-child-2"],
    });

    expect(result.groups.map((group) => group.task.id)).toEqual([
      "root-b",
      "root-a",
      "child-b",
      "child-a",
      "grandchild",
    ]);
    expect(result.groups.map((group) => group.threadIds)).toEqual([
      [],
      ["thread-root"],
      [],
      ["thread-child-1", "thread-child-2"],
      [],
    ]);
  });

  it("recovers missing and archived placement targets as ungrouped conversations", () => {
    const result = buildGroupTree({
      projectId: "project-1",
      tasks: [
        task("visible", null),
        task("archived", null, { archivedAt: 10 }),
        task("orphan-group", "missing-parent"),
      ],
      placements: {
        root: {
          threadId: "root",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 1,
          updatedAt: 1,
        },
        missing: placement("missing", "missing"),
        archived: placement("archived", "archived"),
        temporary: {
          threadId: "temporary",
          target: { type: "temporary" },
          revision: 0,
          updatedAt: 1,
        },
      },
      threadOrder: ["archived", "temporary", "root", "missing"],
    });

    expect(result.groups.map((group) => group.task.id)).toEqual([
      "visible",
      "orphan-group",
    ]);
    expect(result.groups.some((group) => group.task.id === "archived")).toBe(false);
    expect(result.ungroupedThreadIds).toEqual(["archived", "root", "missing"]);
  });

  it("recovers self-parenting and cycle members as roots without recursion", () => {
    const result = buildGroupTree({
      projectId: "project-1",
      tasks: [
        task("self", "self"),
        task("cycle-a", "cycle-b"),
        task("cycle-b", "cycle-a"),
        task("descendant", "cycle-a"),
      ],
      placements: {},
      threadOrder: [],
    });

    expect(result.groups.map((group) => group.task.id)).toEqual([
      "self",
      "cycle-a",
      "descendant",
      "cycle-b",
    ]);
    expect(new Set(result.groups.map((group) => group.task.id)).size).toBe(4);
  });
});
