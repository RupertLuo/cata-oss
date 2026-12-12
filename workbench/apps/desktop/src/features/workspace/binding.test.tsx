import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ProjectResource } from "../../local-backend/contracts";
import type { WorkspaceCommandPort } from "../../state/commands/ports";
import type { WorkbenchStore } from "../../state/workbench-store";
import { createWorkbenchStore } from "../../state/workbench-store";
import {
  useWorkspaceBinding,
  type WorkspaceBindingDependencies,
} from "./binding";

describe("useWorkspaceBinding", () => {
  it("does not open a project when the directory picker is cancelled", async () => {
    const openProject = vi.fn();
    const runtime = readyRuntime({ openProject });
    const binding = renderBinding(runtime, false, {
      pickProjectDirectory: vi.fn(async () => null),
    });

    await expect(binding.actions.openProject()).resolves.toBeNull();
    expect(openProject).not.toHaveBeenCalled();
  });

  it("publishes Navigation project failures but delegates picker failures locally", async () => {
    const openProject = vi.fn(async () => project());
    const runtime = readyRuntime({ openProject });
    const binding = renderBinding(runtime, false, {
      createProjectDirectory: vi.fn(async () => ({
        root: "D:/new-project",
        suggestedName: "new-project",
      })),
      pickProjectDirectory: vi.fn(async () => ({
        root: "D:/existing-project",
        suggestedName: "existing-project",
      })),
      createRequestId: vi.fn(() => "project-request"),
    });

    await binding.actions.openProject();
    expect(openProject).toHaveBeenLastCalledWith({
      id: "project-request",
      name: "existing-project",
      root: "D:/existing-project",
    });

    await binding.actions.openProjectForPlacement();
    expect(openProject).toHaveBeenLastCalledWith({
      id: "project-request",
      name: "existing-project",
      root: "D:/existing-project",
    }, { publishError: false });

    await binding.actions.createProjectForPlacement();
    expect(openProject).toHaveBeenLastCalledWith({
      id: "project-request",
      name: "new-project",
      root: "D:/new-project",
    }, { publishError: false });
  });

  it("preserves the empty-project failure code without opening a project", async () => {
    const openProject = vi.fn();
    const runtime = readyRuntime({ openProject });
    const binding = renderBinding(runtime, true, {
      createEmptyProject: vi.fn(async () => ({
        status: "failed" as const,
        code: "directory_exists",
      })),
    });

    await expect(binding.actions.createEmptyProject("Alpha"))
      .rejects.toMatchObject({ code: "directory_exists" });
    expect(openProject).not.toHaveBeenCalled();
  });

  it("does not relink a project when the directory picker is cancelled", async () => {
    const relinkProject = vi.fn();
    const runtime = readyRuntime({ relinkProject });
    const binding = renderBinding(runtime, false, {
      pickProjectDirectory: vi.fn(async () => null),
    });

    await expect(binding.actions.relinkProject(project())).resolves.toBeUndefined();
    expect(relinkProject).not.toHaveBeenCalled();
  });

  it("sets draft placement without moving a thread, and moves an existing thread", async () => {
    const setDraftPlacement = vi.fn();
    const movePlacement = vi.fn(async () => undefined);
    const draftRuntime = readyRuntime({ movePlacement, setDraftPlacement }, {
      activeThreadId: "thread-existing",
    });
    const draftBinding = renderBinding(draftRuntime, true);

    await draftBinding.actions.setPlacement({
      type: "projectRoot",
      projectId: "project-1",
    });

    expect(setDraftPlacement).toHaveBeenCalledWith({
      type: "projectRoot",
      projectId: "project-1",
    });
    expect(movePlacement).not.toHaveBeenCalled();

    setDraftPlacement.mockClear();
    const existingBinding = renderBinding(draftRuntime, false);
    await existingBinding.actions.setPlacement({
      type: "projectRoot",
      projectId: "project-1",
    });

    expect(setDraftPlacement).not.toHaveBeenCalled();
    expect(movePlacement).toHaveBeenCalledWith("thread-existing", {
      type: "projectRoot",
      projectId: "project-1",
    });
  });

  it("exposes placement movement for the active conversation", () => {
    const runtime = readyRuntime({}, {
      activeThreadId: "thread-existing",
      placementMovingThreadIds: { "thread-existing": true },
    });

    const binding = renderBinding(runtime, false);

    expect(binding.state.placementMovingThreadIds).toEqual({
      "thread-existing": true,
    });
  });

  it("preserves action identity across selected workspace state updates", () => {
    const runtime = readyRuntime({});
    const view = renderHook(() => useWorkspaceBinding(
      runtime.store,
      runtime.commands,
      false,
    ));
    const actions = view.result.current.actions;

    act(() => runtime.store.setState({
      placementFailure: {
        status: 409,
        code: "conflict",
        message: "Placement conflict.",
        action: null,
        retryable: null,
        diagnostic: null,
      },
    }));

    expect(view.result.current.actions).toBe(actions);
  });

  it("delegates show-in-folder to the desktop adapter", async () => {
    const showProjectInFolder = vi.fn(async () => ({ status: "shown" as const }));
    const runtime = readyRuntime({});
    const binding = renderBinding(runtime, false, { showProjectInFolder });
    const selected = project();

    await expect(binding.actions.showProjectInFolder(selected))
      .resolves.toEqual({ status: "shown" });
    expect(showProjectInFolder).toHaveBeenCalledWith(selected);
  });
});

function renderBinding(
  runtime: { commands: WorkspaceCommandPort; store: WorkbenchStore },
  draft: boolean,
  dependencies: Partial<WorkspaceBindingDependencies> = {},
) {
  return renderHook(() => useWorkspaceBinding(
    runtime.store,
    runtime.commands,
    draft,
    dependencies,
  )).result.current;
}

function readyRuntime(
  overrides: Record<string, unknown>,
  state: Record<string, unknown> = {},
) {
  const store = createWorkbenchStore();
  store.setState(state);
  return {
    commands: { ...overrides } as unknown as WorkspaceCommandPort,
    store,
  };
}

function project(): ProjectResource {
  return {
    createdAt: 1,
    id: "project-1",
    name: "Alpha",
    root: "/workspace/alpha",
    updatedAt: 1,
  };
}
