// Boundary: conversation file-root derivation tests for stable Codex cwd semantics.

import { describe, expect, it } from "vitest";

import type {
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  ThreadResource,
} from "../../local-backend/contracts";
import {
  comparableWorkspacePath,
  deriveConversationFileRoots,
} from "./file-roots";

const project: ProjectResource = {
  id: "project-1",
  name: "Alpha",
  root: String.raw`D:\Work\Alpha`,
  createdAt: 1,
  updatedAt: 2,
};

const sourceProject: ProjectResource = {
  id: "project-source",
  name: "Program Files",
  root: String.raw`C:\Program Files`,
  createdAt: 1,
  updatedAt: 2,
};

const tempThread: ThreadResource = {
  id: "thread-1",
  name: "Temporary task",
  preview: "hello",
  ephemeral: false,
  modelProvider: "catalyst",
  cwd: String.raw`C:\Users\tester\.catalyst\threads\thread-1\w`,
  turns: [],
};

const projectThread: ThreadResource = {
  ...tempThread,
  cwd: "d:\\work\\alpha\\",
};

const temporaryPlacement: PlacementResource = {
  threadId: "thread-1",
  target: { type: "temporary" },
  revision: 1,
  updatedAt: 1,
};

const projectPlacement: PlacementResource = {
  threadId: "thread-1",
  target: { type: "projectRoot", projectId: "project-1" },
  revision: 2,
  updatedAt: 2,
};

describe("deriveConversationFileRoots", () => {
  it.each<[
    string,
    ThreadResource,
    PlacementResource,
    string[],
  ]>([
    ["temporary", tempThread, temporaryPlacement, ["thread:thread-1"]],
    [
      "moved to project",
      tempThread,
      projectPlacement,
      ["project:project-1", "thread:thread-1"],
    ],
    ["project-started", projectThread, projectPlacement, ["project:project-1"]],
  ])("derives %s roots", (_name, thread, placement, expected) => {
    expect(deriveConversationFileRoots({
      draftPlacement: null,
      placement,
      projects: { "project-1": project },
      thread,
    }).map((root) => root.key)).toEqual(expected);
  });

  it("labels the placed project primary and the prior task workspace additional", () => {
    expect(deriveConversationFileRoots({
      draftPlacement: null,
      placement: projectPlacement,
      projects: { "project-1": project },
      thread: tempThread,
    }).map((root) => [root.label, root.kind])).toEqual([
      ["主工作区 · Alpha", "project"],
      ["附加文件夹 · Temporary task", "taskWorkspace"],
    ]);
  });

  it("uses the owning project as primary for a task placement", () => {
    expect(deriveConversationFileRoots({
      draftPlacement: null,
      placement: {
        ...projectPlacement,
        target: {
          type: "task",
          projectId: "project-1",
          taskId: "task-1",
        },
      },
      projects: { "project-1": project },
      thread: tempThread,
    })[0].key).toBe("project:project-1");
  });

  it("uses a matching open project target for the prior project folder", () => {
    const movedThread = { ...tempThread, cwd: sourceProject.root };
    expect(deriveConversationFileRoots({
      draftPlacement: null,
      placement: projectPlacement,
      projects: {
        "project-1": project,
        "project-source": sourceProject,
      },
      thread: movedThread,
    }).map((root) => [root.key, root.label])).toEqual([
      ["project:project-1", "主工作区 · Alpha"],
      ["project:project-source", "附加文件夹 · Program Files"],
    ]);
  });

  it("deduplicates Windows-equivalent roots", () => {
    expect(comparableWorkspacePath("\\\\?\\D:\\Work\\Alpha\\"))
      .toBe("d:/work/alpha");
    expect(comparableWorkspacePath("\\\\?\\UNC\\Server\\Share\\Folder\\"))
      .toBe("//server/share/folder");
  });

  it("keeps an unsent temporary draft unallocated", () => {
    expect(deriveConversationFileRoots({
      draftPlacement: { type: "temporary" } satisfies PlacementTarget,
      placement: null,
      projects: {},
      thread: null,
    })).toEqual([]);
  });

  it("exposes a selected project for an unsent project draft", () => {
    expect(deriveConversationFileRoots({
      draftPlacement: {
        type: "projectRoot",
        projectId: "project-1",
      },
      placement: null,
      projects: { "project-1": project },
      thread: null,
    }).map((root) => [root.key, root.label])).toEqual([
      ["project:project-1", "主工作区 · Alpha"],
    ]);
  });
});
