import { describe, expect, it, vi } from "vitest";

import type {
  FilePageResource,
  EventEnvelope,
  PlacementTarget,
  TaskResource,
  ThreadHistoryPageResource,
} from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { LocalApiError } from "../../local-backend/local-api-error";
import { createWorkbenchStore } from "../workbench-store";
import { MutationCoordinator } from "./mutation-coordinator";
import { ThreadLifecycleCommands } from "./ThreadLifecycleCommands";
import { WorkspaceCommands } from "./WorkspaceCommands";

describe("WorkspaceCommands", () => {
  it("keeps the workspace shell available when one thread placement fails", async () => {
    const projectOne = project();
    const projectTwo = { ...project(), id: "project-2", name: "Beta" };
    const placementTwo = {
      threadId: "thread-2",
      target: { type: "projectRoot" as const, projectId: "project-2" },
      revision: 1,
      updatedAt: 2,
    };
    const { commands, store } = setup({
      listProjects: vi.fn(async () => ({ data: [projectOne, projectTwo] })),
      readPlacement: vi.fn(async (threadId: string) => {
        if (threadId === "thread-1") throw new Error("placement unavailable");
        return placementTwo;
      }),
    });
    store.setState({
      threadOrder: ["thread-1", "thread-2"],
      activeThreadId: "thread-1",
      activeProjectId: "project-2",
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "temporary" },
          revision: 1,
          updatedAt: 1,
        },
      },
    });

    await expect(commands.hydrateWorkspace()).resolves.toBeUndefined();

    expect(store.getState()).toMatchObject({
      projectOrder: ["project-1", "project-2"],
      activeProjectId: "project-2",
    });
    await vi.waitFor(() => expect(store.getState().placements).toEqual({
      "thread-1": {
        threadId: "thread-1",
        target: { type: "temporary" },
        revision: 1,
        updatedAt: 1,
      },
      "thread-2": placementTwo,
    }));
  });

  it("resolves workspace hydration while placement reads hang and limits concurrency", async () => {
    let active = 0;
    let maximum = 0;
    const readPlacement = vi.fn(() => {
      active += 1;
      maximum = Math.max(maximum, active);
      return new Promise<never>(() => undefined);
    });
    const { commands, store } = setup({ readPlacement });
    store.setState({
      threadOrder: Array.from({ length: 20 }, (_, index) => `thread-${index}`),
    });

    await expect(commands.hydrateWorkspace()).resolves.toBeUndefined();

    await vi.waitFor(() => expect(readPlacement).toHaveBeenCalledTimes(8));
    expect(maximum).toBe(8);
  });

  it("commits placement reads after the workspace shell resolves", async () => {
    const pendingPlacement = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const placement = {
      threadId: "thread-1",
      target: { type: "temporary" as const },
      revision: 1,
      updatedAt: 1,
    };
    const { commands, store } = setup({
      readPlacement: vi.fn(() => pendingPlacement.promise),
    });
    store.setState({ threadOrder: [placement.threadId] });

    await commands.hydrateWorkspace();
    expect(store.getState().placements).toEqual({});

    pendingPlacement.resolve(placement);
    await vi.waitFor(() => {
      expect(store.getState().placements[placement.threadId]).toBe(placement);
    });
  });

  it("keeps each failed Project task list local during workspace hydration", async () => {
    const projectOne = project();
    const projectTwo = { ...project(), id: "project-2", name: "Beta" };
    const priorTask = task("task-prior", "Prior");
    const currentTask = { ...task("task-current", "Current"), projectId: "project-2" };
    const { commands, store } = setup({
      listProjects: vi.fn(async () => ({ data: [projectOne, projectTwo] })),
      listTasks: vi.fn(async (projectId: string) => {
        if (projectId === projectOne.id) throw new Error("tasks unavailable");
        return { data: [currentTask] };
      }),
    });
    store.setState({ tasksByProject: { [projectOne.id]: [priorTask] } });

    await expect(commands.hydrateWorkspace()).resolves.toBeUndefined();

    expect(store.getState().tasksByProject).toEqual({
      [projectOne.id]: [priorTask],
      [projectTwo.id]: [currentTask],
    });
    expect(store.getState().failure).toBeNull();
  });

  it("does not reuse placement or Project selection after authority replacement", async () => {
    const { commands, store } = setup({
      listProjects: vi.fn(async () => ({ data: [project()] })),
      readPlacement: vi.fn(async () => { throw new Error("placement unavailable"); }),
    });
    store.setState({
      threadOrder: ["thread-1"],
      activeProjectId: "project-1",
      projects: { "project-1": project() },
      projectOrder: ["project-1"],
      placements: {
        "thread-1": {
          threadId: "thread-1",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 4,
          updatedAt: 1,
        },
      },
    });

    commands.invalidateAuthority(true);
    await expect(commands.hydrateWorkspace()).resolves.toBeUndefined();

    expect(store.getState().placements).toEqual({});
    expect(store.getState().activeProjectId).toBe("project-1");
    await vi.waitFor(() => {
      expect(store.getState().placementFailure?.code).toBe("placement_request_failed");
    });
    expect(store.getState().failure).toBeNull();
  });

  it("drops an old workspace hydration that settles after authority replacement", async () => {
    const pendingTasks = deferred<{ data: TaskResource[] }>();
    const listTasks = vi.fn(() => pendingTasks.promise);
    const oldPlacement = {
      threadId: "thread-1",
      target: { type: "projectRoot" as const, projectId: "project-1" },
      revision: 1,
      updatedAt: 1,
    };
    const { commands, store } = setup({
      listProjects: vi.fn(async () => ({ data: [project()] })),
      listTasks,
      readPlacement: vi.fn(async () => oldPlacement),
    });
    store.setState({ threadOrder: [oldPlacement.threadId] });

    const hydration = commands.hydrateWorkspace();
    await vi.waitFor(() => expect(listTasks).toHaveBeenCalledOnce());
    commands.invalidateAuthority(true);
    pendingTasks.resolve({ data: [] });
    await hydration;

    expect(store.getState().projects).toEqual({});
    expect(store.getState().placements).toEqual({});
  });

  it("preserves successful local workspace mutations over a stale hydrate snapshot", async () => {
    const staleTasks = deferred<{ data: TaskResource[] }>();
    const trailingProjects = deferred<{ data: [] }>();
    const originalTask = task("task-1", "Original");
    const archivedTask = task("task-archive", "Archive");
    const movedTask = { ...originalTask, parentTaskId: "group-1" };
    const createdTask = task("task-new", "New");
    const newProject = { ...project(), id: "project-new", name: "New" };
    const originalPlacement = {
      threadId: "thread-1",
      target: { type: "temporary" as const },
      revision: 1,
      updatedAt: 1,
    };
    const movedPlacement = {
      ...originalPlacement,
      target: { type: "projectRoot" as const, projectId: "project-1" },
      revision: 2,
    };
    const placementRead = deferred<typeof originalPlacement>();
    const listTasks = vi.fn(() => staleTasks.promise);
    const listProjects = vi.fn()
      .mockResolvedValueOnce({ data: [project()] })
      .mockReturnValue(trailingProjects.promise);
    const { commands, store } = setup({
      archiveTask: vi.fn(async () => undefined),
      createTask: vi.fn(async () => createdTask),
      listProjects,
      listTasks,
      movePlacement: vi.fn(async () => movedPlacement),
      moveTask: vi.fn(async () => movedTask),
      openProject: vi.fn(async () => newProject),
      readPlacement: vi.fn(() => placementRead.promise),
    });
    store.setState({
      projects: { "project-1": project() },
      projectOrder: ["project-1"],
      tasksByProject: { "project-1": [originalTask, archivedTask] },
      threadOrder: [originalPlacement.threadId],
      placements: { [originalPlacement.threadId]: originalPlacement },
    });

    const hydration = commands.hydrateWorkspace();
    await vi.waitFor(() => expect(listTasks).toHaveBeenCalledOnce());
    await commands.openProject({
      id: newProject.id,
      name: newProject.name,
      root: newProject.root,
    });
    await commands.createTask("project-1", {
      id: createdTask.id,
      parentTaskId: null,
      title: createdTask.title,
    });
    await commands.moveTask(originalTask.id, "group-1");
    await commands.archiveTask(archivedTask.id, null);
    await commands.movePlacement(originalPlacement.threadId, movedPlacement.target);
    store.setState((state) => ({
      placements: {
        ...state.placements,
        "thread-new": {
          threadId: "thread-new",
          target: { type: "temporary" },
          revision: 0,
          updatedAt: 2,
        },
      },
    }));
    commands.acceptWorkspaceMutationCommit();
    staleTasks.resolve({ data: [originalTask, archivedTask] });
    await hydration;

    expect(store.getState().projects[newProject.id]).toBe(newProject);
    expect(store.getState().tasksByProject["project-1"]).toEqual([
      movedTask,
      createdTask,
    ]);
    expect(store.getState().placements[originalPlacement.threadId])
      .toBe(movedPlacement);
    expect(store.getState().placements["thread-new"]).toBeDefined();

    placementRead.resolve(originalPlacement);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().placements[originalPlacement.threadId])
      .toBe(movedPlacement);
    expect(listProjects).toHaveBeenCalledTimes(2);
  });

  it("drops a background placement result after authority invalidation", async () => {
    const pendingPlacement = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const readPlacement = vi.fn(() => pendingPlacement.promise);
    const { commands, store } = setup({ readPlacement });
    store.setState({ threadOrder: ["thread-1"] });

    await commands.hydrateWorkspace();
    await vi.waitFor(() => expect(readPlacement).toHaveBeenCalledOnce());
    commands.invalidateAuthority(true);
    pendingPlacement.resolve({
      threadId: "thread-1",
      target: { type: "temporary" },
      revision: 1,
      updatedAt: 1,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().placements).toEqual({});
    expect(store.getState().placementFailure).toBeNull();
  });

  it("publishes open-project failures by default and supports local ownership", async () => {
    const failure = new LocalApiError(503, {
      code: "project_open_failed",
      message: "Project could not be opened.",
    });
    const { commands, store } = setup({
      openProject: vi.fn(async () => { throw failure; }),
    });
    const request = { id: "project-request", name: "Project", root: "D:/project" };

    await expect(commands.openProject(request)).rejects.toBe(failure);
    expect(store.getState().failure?.code).toBe("project_open_failed");

    store.setState({ failure: null });
    await expect(commands.openProject(request, { publishError: false }))
      .rejects.toBe(failure);
    expect(store.getState().failure).toBeNull();
  });

  it("commits only the latest root file page", async () => {
    const stale = deferred<FilePageResource>();
    const current = page("current");
    const listFiles = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(current);
    const { commands, store } = setup({ listFiles });
    const target = { type: "project", projectId: "project-1" } as const;

    const first = commands.loadFiles(target);
    await commands.loadFiles(target);
    stale.resolve(page("stale"));
    await first;

    expect(store.getState().filePagesByRoot["project:project-1"][""].revision)
      .toBe("current");
  });

  it("refreshes the loaded directory range atomically without retaining deleted entries", async () => {
    const target = { type: "project", projectId: "project-1" } as const;
    const entry = (name: string) => ({ rootKey: "project:project-1", name, relativePath: name, kind: "file" as const, size: 1, modifiedAt: null });
    const previous = { ...page("old"), entries: [entry("deleted"), entry("b"), entry("c")] };
    const last = deferred<FilePageResource>();
    const listFiles = vi.fn().mockResolvedValueOnce({ ...page("new"), entries: [entry("a"), entry("b")], nextOffset: 2 }).mockReturnValueOnce(last.promise);
    const { commands, store } = setup({ listFiles });
    store.setState({ filePagesByRoot: { "project:project-1": { "": previous } } });
    const refreshing = commands.refreshFiles(target, "", 3, 2);
    await vi.waitFor(() => expect(listFiles).toHaveBeenCalledTimes(2));
    expect(store.getState().filePagesByRoot["project:project-1"][""]).toBe(previous);
    last.resolve({ ...page("new"), entries: [entry("c"), entry("d")], nextOffset: 4 });
    await refreshing;
    expect(store.getState().filePagesByRoot["project:project-1"][""].entries.map((item) => item.name)).toEqual(["a", "b", "c", "d"]);
    expect(listFiles.mock.calls.map((call) => call[1].offset)).toEqual([0, 2]);
  });

  it.each(["revision", "read-failure", "authority", "newer-read"])("preserves the last complete directory when refresh loses %s", async (mode) => {
    const target = { type: "project", projectId: "project-1" } as const;
    const first = deferred<FilePageResource>();
    const previous = page("old");
    const listFiles = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(page("different"));
    if (mode === "read-failure") listFiles.mockRejectedValueOnce(new Error("offline"));
    const { commands, store } = setup({ listFiles });
    store.setState({ filePagesByRoot: { "project:project-1": { "": previous } } });
    const refreshing = commands.refreshFiles(target, "", 3, 2);
    if (mode === "authority") commands.invalidateAuthority();
    if (mode === "newer-read") await commands.loadFiles(target);
    first.resolve({ ...page("first"), nextOffset: 2 });
    if (mode === "revision" || mode === "read-failure") await expect(refreshing).rejects.toThrow();
    else await refreshing;
    expect(store.getState().filePagesByRoot["project:project-1"][""].revision).toBe(mode === "newer-read" ? "different" : "old");
    if (mode === "authority") expect(listFiles).toHaveBeenCalledTimes(1);
  });

  it.each(["completed", "failed", "interrupted"])("requests both shared roots once for a background %s turn and checkpoint", (status) => {
    const { commands, store } = setup({});
    store.setState({
      projects: { "project-1": project(), "project-2": { ...project(), id: "project-2", root: "D:/other" } },
      threads: { background: { id: "background", name: null, cwd: project().root, preview: "", ephemeral: false, modelProvider: "catalyst", turns: [] } },
      placements: { background: { threadId: "background", target: { type: "projectRoot", projectId: "project-2" }, revision: 1, updatedAt: 1 } },
      activeThreadId: "another",
    });
    commands.acceptAppliedEvents([fileEvent("turn/completed", { threadId: "background", turn: { id: "turn-1", status } })]);
    commands.acceptAppliedEvents([fileEvent("thread.updated", { threadId: "background", turnId: "turn-1" })]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "project:project-1": 1, "project:project-2": 1 });
    expect(store.getState().fileInvalidationsByRoot).toEqual({});
  });

  it("retains a terminal refresh until thread and placement metadata recover, but ignores retry errors", async () => {
    const placement = { threadId: "background", target: { type: "projectRoot" as const, projectId: "project-1" }, revision: 1, updatedAt: 1 };
    const { commands, store } = setup({ listProjects: vi.fn(async () => ({ data: [project()] })), readPlacement: vi.fn(async () => placement) });
    commands.acceptAppliedEvents([fileEvent("error", { threadId: "background", turnId: "retry", willRetry: true })]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({});
    commands.acceptAppliedEvents([fileEvent("error", { threadId: "background", turnId: "finished", willRetry: false })]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({});
    store.setState({ threadOrder: ["background"], threads: { background: { id: "background", name: null, cwd: "/managed/task/w", preview: "", ephemeral: false, modelProvider: "catalyst", turns: [] } } });
    await commands.hydrateWorkspace();
    await vi.waitFor(() => expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "thread:background": 1, "project:project-1": 1 }));
    commands.acceptAppliedEvents([fileEvent("thread.updated", { threadId: "background", turnId: "finished" })]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "thread:background": 1, "project:project-1": 1 });
  });

  it("discards pending terminal identities and refresh versions after account replacement", async () => {
    const { commands, store } = setup({});
    commands.acceptAppliedEvents([fileEvent("thread.updated", { threadId: "later", turnId: "old" })]);
    commands.requestFileRefresh({ type: "threadWorkspace", threadId: "later" });
    commands.invalidateAuthority(true);
    store.setState({ account: { ...store.getState().account, accountEpoch: 2 }, threads: { later: { id: "later", cwd: "/managed/w", name: null, preview: "", ephemeral: false, modelProvider: "catalyst", turns: [] } } });
    commands.acceptAppliedEvents([]);
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({});
  });

  it.each([true, false])("removes missing directory descendants only when refreshed listing is complete=%s", async (complete) => {
    const old = { ...page("old"), entries: [{ rootKey: "project:project-1", name: "removed", relativePath: "removed", kind: "directory" as const, size: 0, modifiedAt: null }] };
    const late = deferred<FilePageResource>();
    const { commands, store } = setup({ listFiles: vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce({ ...page("new"), nextOffset: complete ? null : 200 }) });
    store.setState({ filePagesByRoot: { "project:project-1": { "": old, removed: { ...page("child"), directory: "removed" }, "removed/nested": { ...page("nested"), directory: "removed/nested" } } } });
    const childRead = commands.loadFiles({ type: "project", projectId: "project-1" }, "removed");
    await commands.refreshFiles({ type: "project", projectId: "project-1" }, "", 0);
    late.resolve({ ...page("late"), directory: "removed" });
    await childRead;
    expect(Object.keys(store.getState().filePagesByRoot["project:project-1"])).toEqual(complete ? [""] : ["", "removed", "removed/nested"]);
  });

  it("rejects pagination from a different directory revision without replacing cached entries", async () => {
    const previous = page("old");
    const { commands, store } = setup({ listFiles: vi.fn(async () => page("new")) });
    store.setState({ filePagesByRoot: { "project:project-1": { "": previous } } });
    await expect(commands.loadFiles({ type: "project", projectId: "project-1" }, "", 200)).rejects.toThrow();
    expect(store.getState().filePagesByRoot["project:project-1"][""]).toBe(previous);
  });

  it("releases pending terminal roots when their thread is archived", () => {
    const { commands, store } = setup({});
    commands.acceptAppliedEvents([fileEvent("thread.updated", { threadId: "background", turnId: "finished" })]);
    commands.acceptAppliedEvents([fileEvent("thread.archived", { threadId: "background" })]);
    store.setState({ projects: { "project-1": project() }, threads: {
      background: { id: "background", cwd: project().root, name: null, preview: "", ephemeral: false, modelProvider: "catalyst", turns: [] },
    } });
    commands.reconcileFileRefreshes();
    expect(store.getState().fileRefreshVersionsByRoot).toEqual({});
  });

  it("refreshes a previously unknown background root when checkpoint history arrives", async () => {
    const background = { id: "background", cwd: project().root, name: null, preview: "", ephemeral: false, modelProvider: "catalyst", turns: [] };
    const { commands, store, context } = setup({ readThreadHistory: vi.fn(async (): Promise<ThreadHistoryPageResource> => ({ representation: "history.v1", thread: background, activeTurnId: null, nextCursor: null })) });
    store.setState({ projects: { "project-1": project() } });
    const lifecycle = new ThreadLifecycleCommands(context, {
      projectIdForThread: () => null,
      onThreadMetadataChanged: () => commands.reconcileFileRefreshes(),
    });
    commands.acceptAppliedEvents([fileEvent("thread.updated", { threadId: background.id, turnId: "finished" })]);
    lifecycle.refreshMissingTerminalTurn(background.id, "finished", undefined);
    await vi.waitFor(() => expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "project:project-1": 1 }));
    expect(store.getState().activeThreadId).toBeNull();
  });

  it("stops a hidden directory refresh before its next page and preserves the visible cache", async () => {
    const first = deferred<FilePageResource>();
    const previous = page("old");
    const listFiles = vi.fn(() => first.promise);
    const { commands, store } = setup({ listFiles });
    store.setState({ filePagesByRoot: { "project:project-1": { "": previous } } });
    const controller = new AbortController();
    const refresh = commands.refreshFiles({ type: "project", projectId: "project-1" }, "", 400, 200, controller.signal);
    controller.abort();
    first.resolve({ ...page("new"), nextOffset: 200 });
    await expect(refresh).rejects.toMatchObject({ name: "AbortError" });
    expect(listFiles).toHaveBeenCalledOnce();
    expect(store.getState().filePagesByRoot["project:project-1"][""]).toBe(previous);
  });

  it("keeps Project data removed when late reads settle", async () => {
    const pendingPage = deferred<FilePageResource>();
    const { commands, store } = setup({
      listFiles: vi.fn(() => pendingPage.promise),
      removeProject: vi.fn(async () => undefined),
    });
    store.setState({
      projects: { "project-1": project() },
      projectOrder: ["project-1"],
      activeProjectId: "project-1",
    });
    const read = commands.loadProjectFiles("project-1");

    await commands.removeProject("project-1");
    pendingPage.resolve(page("late"));
    await read;

    expect(store.getState().projects["project-1"]).toBeUndefined();
    expect(store.getState().filePagesByRoot["project:project-1"]).toBeUndefined();
  });

  it("refreshes placement authority after a revision conflict", async () => {
    const target: PlacementTarget = {
      type: "task",
      projectId: "project-1",
      taskId: "task-2",
    };
    const authoritative = {
      threadId: "thread-1",
      target: { type: "projectRoot" as const, projectId: "project-1" },
      revision: 8,
      updatedAt: 9,
    };
    const movePlacement = vi.fn(async () => {
      throw new LocalApiError(409, {
        code: "placement_revision_conflict",
        message: "stale",
      });
    });
    const { commands, store } = setup({
      movePlacement,
      readPlacement: vi.fn(async () => authoritative),
    });
    store.setState({
      placements: {
        "thread-1": {
          ...authoritative,
          target: { type: "temporary" },
          revision: 7,
        },
      },
    });

    await expect(commands.movePlacement("thread-1", target))
      .rejects.toMatchObject({ code: "placement_revision_conflict" });

    expect(store.getState()).toMatchObject({
      placements: { "thread-1": authoritative },
      draftPlacement: null,
      placementMovingThreadIds: {},
      placementFailure: {
        status: 409,
        code: "placement_revision_conflict",
        message: "stale",
      },
    });
  });

  it("retains a full non-conflict placement failure", async () => {
    const failure = new LocalApiError(503, {
      code: "placement_unavailable",
      message: "Placement service unavailable.",
      action: "Reconnect and retry.",
      retryable: true,
      diagnostic: {
        source: "local-core",
        rawCode: "placement_backend_offline",
        rawMessage: "Placement backend is offline.",
        rawAction: "Restart the placement backend.",
      },
    });
    const { commands, store } = setup({
      movePlacement: vi.fn(async () => { throw failure; }),
    });

    await expect(commands.movePlacement("thread-1", {
      type: "projectRoot",
      projectId: "project-1",
    })).rejects.toBe(failure);

    expect(store.getState().placementFailure).toEqual({
      status: failure.status,
      code: failure.code,
      message: failure.message,
      action: failure.action,
      retryable: failure.retryable,
      diagnostic: failure.diagnostic,
    });
    expect(store.getState().failure).toBeNull();
    commands.invalidateAuthority(false);
    expect(store.getState().placementFailure).toBeNull();
  });

  it("does not let a different placement move clear the retained failure", async () => {
    const failure = new LocalApiError(503, {
      code: "placement_unavailable",
      message: "Placement service unavailable.",
    });
    const target: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const { commands, store } = setup({
      movePlacement: vi.fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({
          threadId: "thread-2",
          target,
          revision: 1,
          updatedAt: 2,
        }),
    });

    await expect(commands.movePlacement("thread-1", target)).rejects.toBe(failure);
    const retained = store.getState().placementFailure;
    expect(retained).not.toBeNull();
    await commands.movePlacement("thread-2", target);

    expect(store.getState().placementFailure).toBe(retained);
  });

  it("tracks an existing thread move without overwriting draft placement", async () => {
    const pending = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const target: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const { commands, store } = setup({
      movePlacement: vi.fn(() => pending.promise),
    });

    const move = commands.movePlacement("thread-1", target);

    expect(store.getState().placementMovingThreadIds).toEqual({
      "thread-1": true,
    });
    expect(store.getState().draftPlacement).toBeNull();

    pending.resolve({
      threadId: "thread-1",
      target,
      revision: 1,
      updatedAt: 2,
    });
    await move;

    expect(store.getState().placementMovingThreadIds).toEqual({});
    expect(store.getState().placements["thread-1"].target).toEqual(target);
  });

  it("keeps a thread moving until all overlapping moves settle", async () => {
    const first = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const second = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const firstTarget: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const secondTarget: PlacementTarget = { type: "temporary" };
    const { commands, store } = setup({
      movePlacement: vi.fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
    });

    const firstMove = commands.movePlacement("thread-1", firstTarget);
    const secondMove = commands.movePlacement("thread-1", secondTarget);
    first.resolve({
      threadId: "thread-1",
      target: firstTarget,
      revision: 1,
      updatedAt: 1,
    });
    await expect(firstMove).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().placementMovingThreadIds).toEqual({
      "thread-1": true,
    });

    second.resolve({
      threadId: "thread-1",
      target: secondTarget,
      revision: 2,
      updatedAt: 2,
    });
    await secondMove;
    expect(store.getState().placementMovingThreadIds).toEqual({});
  });

  it("clears placement movement after a failed move", async () => {
    const { commands, store } = setup({
      movePlacement: vi.fn(async () => {
        throw new Error("offline");
      }),
    });

    await expect(commands.movePlacement("thread-1", {
      type: "projectRoot",
      projectId: "project-1",
    })).rejects.toThrow("offline");

    expect(store.getState().placementMovingThreadIds).toEqual({});
  });

  it("clears placement movement during an authority hard reset", () => {
    const { commands, store } = setup({});
    store.setState({ placementMovingThreadIds: { "thread-1": true } });

    commands.invalidateAuthority(true);

    expect(store.getState().placementMovingThreadIds).toEqual({});
  });

  it("ignores a pre-reset move settling during a new move epoch", async () => {
    const oldMove = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const newMove = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const target: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const { commands, store } = setup({
      movePlacement: vi.fn()
        .mockReturnValueOnce(oldMove.promise)
        .mockReturnValueOnce(newMove.promise),
    });

    const beforeReset = commands.movePlacement("thread-1", target);
    commands.invalidateAuthority(true);
    const afterReset = commands.movePlacement("thread-1", target);
    oldMove.resolve({
      threadId: "thread-1",
      target,
      revision: 1,
      updatedAt: 1,
    });
    await expect(beforeReset).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().placementMovingThreadIds).toEqual({
      "thread-1": true,
    });

    newMove.resolve({
      threadId: "thread-1",
      target,
      revision: 2,
      updatedAt: 2,
    });
    await afterReset;
    expect(store.getState().placementMovingThreadIds).toEqual({});
  });

  it("does not let a pre-reset move overwrite newer placement authority", async () => {
    const oldMove = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const newMove = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const oldTarget: PlacementTarget = { type: "temporary" };
    const newTarget: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const { commands, store } = setup({
      movePlacement: vi.fn()
        .mockReturnValueOnce(oldMove.promise)
        .mockReturnValueOnce(newMove.promise),
    });

    const beforeReset = commands.movePlacement("thread-1", oldTarget);
    commands.invalidateAuthority(true);
    const afterReset = commands.movePlacement("thread-1", newTarget);
    newMove.resolve({
      threadId: "thread-1",
      target: newTarget,
      revision: 2,
      updatedAt: 2,
    });
    await afterReset;
    oldMove.resolve({
      threadId: "thread-1",
      target: oldTarget,
      revision: 1,
      updatedAt: 1,
    });
    await expect(beforeReset).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().placements["thread-1"]).toMatchObject({
      target: newTarget,
      revision: 2,
    });
  });

  it("does not let a move settle after an account-only authority invalidation", async () => {
    const pending = deferred<{
      threadId: string;
      target: PlacementTarget;
      revision: number;
      updatedAt: number;
    }>();
    const original = {
      threadId: "thread-1",
      target: { type: "temporary" as const },
      revision: 1,
      updatedAt: 1,
    };
    const target: PlacementTarget = {
      type: "projectRoot",
      projectId: "project-1",
    };
    const { commands, store } = setup({
      movePlacement: vi.fn(() => pending.promise),
    });
    store.setState({ placements: { "thread-1": original } });

    const move = commands.movePlacement("thread-1", target);
    commands.invalidateAuthority(false);
    expect(store.getState().placementMovingThreadIds).toEqual({});
    pending.resolve({
      threadId: "thread-1",
      target,
      revision: 2,
      updatedAt: 2,
    });
    await expect(move).rejects.toMatchObject({
      name: "MutationAuthorityChangedError",
    });

    expect(store.getState().placements["thread-1"]).toBe(original);
    expect(store.getState().placementFailure).toBeNull();
  });

  it("updates task collections without mutating their prior arrays", async () => {
    const prior = [task("task-1", "Before")];
    const renamed = task("task-1", "After");
    const { commands, store } = setup({
      renameTask: vi.fn(async () => renamed),
    });
    store.setState({ tasksByProject: { "project-1": prior } });

    await commands.renameTask("task-1", "After");

    expect(store.getState().tasksByProject["project-1"]).not.toBe(prior);
    expect(store.getState().tasksByProject["project-1"]).toEqual([renamed]);
    expect(prior[0].title).toBe("Before");
  });

  it("coalesces workspace refreshes and invalidations by Project", async () => {
    const projects = deferred<{ data: [] }>();
    const listProjects = vi.fn(() => projects.promise);
    const readFileInvalidations = vi.fn(async () => ({
      rootKey: "project:project-1",
      revision: 1,
      changedPaths: [],
      fullRescan: false,
    }));
    const { commands, store } = setup({
      listProjects,
      readFileInvalidations,
    });

    commands.acceptAppliedEvents([
      workspaceEvent(1, "project-1"),
      workspaceEvent(2, "project-1"),
    ]);

    await vi.waitFor(() => {
      expect(listProjects).toHaveBeenCalledOnce();
      expect(readFileInvalidations).not.toHaveBeenCalled();
      expect(store.getState().fileRefreshVersionsByRoot).toEqual({ "project:project-1": 1 });
    });
    projects.resolve({ data: [] });
  });

  it("runs a trailing workspace refresh for an event received during refresh", async () => {
    const firstProjects = deferred<{ data: [] }>();
    const listProjects = vi.fn()
      .mockReturnValueOnce(firstProjects.promise)
      .mockResolvedValueOnce({ data: [] });
    const { commands } = setup({ listProjects });

    commands.acceptAppliedEvents([workspaceEvent(1, "project-1")]);
    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledOnce());
    commands.acceptAppliedEvents([workspaceEvent(2, "project-1")]);
    firstProjects.resolve({ data: [] });

    await vi.waitFor(() => expect(listProjects).toHaveBeenCalledTimes(2));
  });

  it("clears only the affected Project after a full-rescan token", async () => {
    const first = page("first");
    const second = { ...page("second"), rootKey: "project:project-2" };
    const invalidation = {
      rootKey: "project:project-1",
      revision: 2,
      changedPaths: [],
      fullRescan: true,
    };
    const { commands, store } = setup({
      readFileInvalidations: vi.fn(async () => invalidation),
    });
    store.setState({
      filePagesByRoot: {
        "project:project-1": { "": first },
        "project:project-2": { "": second },
      },
      fileSearchByRoot: {
        "project:project-1": { query: "first", matches: [] },
        "project:project-2": { query: "second", matches: [] },
      },
    });

    await commands.refreshProjectFileInvalidations("project-1");

    expect(store.getState().filePagesByRoot["project:project-1"]).toBeUndefined();
    expect(store.getState().filePagesByRoot["project:project-2"][""]).toBe(second);
    expect(store.getState().fileSearchByRoot["project:project-1"]).toBeUndefined();
    expect(store.getState().fileSearchByRoot["project:project-2"].query).toBe("second");
    expect(store.getState().fileInvalidationsByRoot["project:project-1"])
      .toEqual(invalidation);
  });

  it("does not publish semantically unchanged file invalidations", async () => {
    const current = {
      rootKey: "project:project-1",
      revision: 4,
      changedPaths: ["src/a.ts", "src/b.ts"],
      fullRescan: false,
    };
    const { commands, store } = setup({
      readFileInvalidations: vi.fn(async () => ({
        ...current,
        changedPaths: ["src/b.ts", "src/a.ts"],
      })),
    });
    store.setState({
      fileInvalidationsByRoot: { "project:project-1": current },
    });
    const before = store.getState();
    const subscriber = vi.fn();
    const unsubscribe = store.subscribe(subscriber);

    await commands.refreshProjectFileInvalidations("project-1");

    expect(store.getState()).toBe(before);
    expect(store.getState().fileInvalidationsByRoot["project:project-1"])
      .toBe(current);
    expect(subscriber).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("publishes a file invalidation when its revision changes", async () => {
    const previous = {
      rootKey: "project:project-1",
      revision: 4,
      changedPaths: [],
      fullRescan: false,
    };
    const current = {
      ...previous,
      revision: 5,
      changedPaths: ["README.md"],
    };
    const { commands, store } = setup({
      readFileInvalidations: vi.fn(async () => current),
    });
    store.setState({
      fileInvalidationsByRoot: { "project:project-1": previous },
    });
    const subscriber = vi.fn();
    const unsubscribe = store.subscribe(subscriber);

    await commands.refreshProjectFileInvalidations("project-1");

    expect(subscriber).toHaveBeenCalledOnce();
    expect(store.getState().fileInvalidationsByRoot["project:project-1"])
      .toEqual(current);
    unsubscribe();
  });

  it("archives only active conversations placed in the Project", async () => {
    const { archiveThread, commands, store } = setup({});
    store.setState({
      threadOrder: ["root", "task", "temporary"],
      placements: {
        root: {
          threadId: "root",
          target: { type: "projectRoot", projectId: "project-1" },
          revision: 1,
          updatedAt: 1,
        },
        task: {
          threadId: "task",
          target: {
            type: "task",
            projectId: "project-1",
            taskId: "task-1",
          },
          revision: 1,
          updatedAt: 1,
        },
        temporary: {
          threadId: "temporary",
          target: { type: "temporary" },
          revision: 0,
          updatedAt: 1,
        },
      },
    });

    await commands.archiveProjectThreads("project-1");

    expect(archiveThread.mock.calls).toEqual([["root"], ["task"]]);
  });
});

function setup(overrides: Partial<LocalApiClient>) {
  const store = createWorkbenchStore();
  let sequence = 0;
  const requestId = (prefix: string) => `${prefix}-${++sequence}`;
  const client = {
    listProjects: vi.fn(async () => ({ data: [] })),
    listTasks: vi.fn(async () => ({ data: [] })),
    readPlacement: vi.fn(),
    ...overrides,
  } as unknown as LocalApiClient;
  const archiveThread = vi.fn(async () => undefined);
  const context = {
    client,
    mutations: new MutationCoordinator(store, requestId),
    requestId,
    store,
  };
  const commands = new WorkspaceCommands(context, { archiveThread });
  return { archiveThread, commands, store, context };
}

function project() {
  return {
    id: "project-1",
    name: "Alpha",
    root: "D:/work/alpha",
    createdAt: 1,
    updatedAt: 2,
  };
}

function page(revision: string): FilePageResource {
  return {
    rootKey: "project:project-1",
    directory: "",
    entries: [],
    newEntries: [],
    nextOffset: null,
    revision,
  };
}

function task(id: string, title: string): TaskResource {
  return {
    id,
    projectId: "project-1",
    parentTaskId: null,
    title,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function workspaceEvent(sequence: number, projectId: string) {
  return {
    serviceInstanceId: "service-1",
    sequence,
    revision: sequence,
    kind: "workspace.updated" as const,
    payload: { scope: "project", projectId },
  };
}

function fileEvent(kind: EventEnvelope["kind"], payload: unknown): EventEnvelope {
  return { serviceInstanceId: "service-1", sequence: 1, revision: 1, kind, payload };
}
