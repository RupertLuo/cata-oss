import { useMemo } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type {
  FileRootTarget,
  FilePageResource,
  FileSearchResource,
  PlacementTarget,
  ProjectResource,
  TaskArchiveStrategy,
  TaskResource,
} from "../../local-backend/contracts";
import { createRequestId } from "../../local-backend/request-id";
import {
  createEmptyProject as createEmptyProjectOnDesktop,
  type EmptyProjectResult,
} from "../../platform/empty-project";
import { isNativeFailureResult, nativeOperationError } from "../../platform/native-failure";
import {
  createProjectDirectory,
  pickProjectDirectory,
} from "../../platform/project-picker";
import { showProjectInFolder } from "../../platform/project-location";
import type { WorkspaceCommandPort } from "../../state/commands/ports";
import type { WorkbenchState, WorkbenchStore } from "../../state/workbench-store";

export interface WorkspaceBindingDependencies {
  createEmptyProject(name: string): Promise<EmptyProjectResult>;
  createProjectDirectory(): Promise<{
    root: string;
    suggestedName: string;
  } | null>;
  createRequestId(scope: string): string;
  pickProjectDirectory(): Promise<{
    root: string;
    suggestedName: string;
  } | null>;
  showProjectInFolder(project: ProjectResource): Promise<unknown>;
}

export interface WorkspaceBinding {
  state: Pick<
    WorkbenchState,
    | "activeProjectId"
    | "archivedThreadOrder"
    | "archivedThreads"
    | "archivedThreadsFailure"
    | "draftPlacement"
    | "fileInvalidationsByRoot"
    | "filePagesByRoot"
    | "fileRefreshVersionsByRoot"
    | "placements"
    | "placementMovingThreadIds"
    | "placementFailure"
    | "projectOrder"
    | "projects"
    | "tasksByProject"
    | "threadMetadata"
    | "threadOrder"
  >;
  actions: {
    archiveGroup(
      groupId: string,
      strategy: TaskArchiveStrategy,
    ): Promise<unknown> | unknown;
    archiveProject(projectId: string): Promise<unknown> | unknown;
    archiveThread(threadId: string): Promise<unknown> | unknown;
    createEmptyProject(name: string): Promise<{ root: string }>;
    createGroup(
      projectId: string,
      parentGroupId: string | null,
      title: string,
    ): Promise<TaskResource>;
    createProject(): Promise<ProjectResource | null | void>;
    createProjectForPlacement(): Promise<ProjectResource | null | void>;
    loadArchived(): Promise<unknown>;
    loadProjectFiles(
      projectId: string,
      directory: string,
      offset: number,
      limit: number,
    ): Promise<unknown>;
    loadFiles(
      target: FileRootTarget,
      directory: string,
      offset: number,
      limit: number,
    ): Promise<unknown>;
    refreshFiles(target: FileRootTarget, directory: string, loadedCount: number, pageSize?: number, signal?: AbortSignal): Promise<FilePageResource>;
    requestFileRefresh(target: FileRootTarget): void;
    moveThread(
      threadId: string,
      target: PlacementTarget,
    ): Promise<unknown> | unknown;
    openProject(): Promise<ProjectResource | null | void>;
    openProjectForPlacement(): Promise<ProjectResource | null | void>;
    refreshProjectFileInvalidations(projectId: string): Promise<unknown>;
    refreshFileInvalidations(target: FileRootTarget): Promise<unknown>;
    relinkProject(project: ProjectResource): Promise<unknown>;
    removeProject(projectId: string): Promise<unknown>;
    renameGroup(groupId: string, title: string): Promise<unknown>;
    renameProject(projectId: string, name: string): Promise<unknown>;
    renameThread(threadId: string, name: string): Promise<unknown>;
    rollbackLastTurn(threadId: string): Promise<unknown>;
    searchProjectFiles(
      projectId: string,
      query: string,
      limit: number,
    ): Promise<FileSearchResource>;
    searchFiles(
      target: FileRootTarget,
      query: string,
      limit: number,
    ): Promise<FileSearchResource>;
    setPlacement(target: PlacementTarget): Promise<void> | void;
    setThreadPinned(threadId: string, pinned: boolean): Promise<unknown>;
    showProjectInFolder(project: ProjectResource): Promise<unknown>;
    unarchiveThread(threadId: string): Promise<unknown>;
  };
}

const defaultDependencies: WorkspaceBindingDependencies = {
  createEmptyProject: createEmptyProjectOnDesktop,
  createProjectDirectory,
  createRequestId,
  pickProjectDirectory,
  showProjectInFolder,
};

export function useWorkspaceBinding(
  store: WorkbenchStore,
  commands: WorkspaceCommandPort,
  draft: boolean,
  dependencyOverrides: Partial<WorkspaceBindingDependencies> = {},
): WorkspaceBinding {
  const dependencies = useMemo<WorkspaceBindingDependencies>(() => ({
    createEmptyProject:
      dependencyOverrides.createEmptyProject
      ?? defaultDependencies.createEmptyProject,
    createProjectDirectory:
      dependencyOverrides.createProjectDirectory
      ?? defaultDependencies.createProjectDirectory,
    createRequestId:
      dependencyOverrides.createRequestId
      ?? defaultDependencies.createRequestId,
    pickProjectDirectory:
      dependencyOverrides.pickProjectDirectory
      ?? defaultDependencies.pickProjectDirectory,
    showProjectInFolder:
      dependencyOverrides.showProjectInFolder
      ?? defaultDependencies.showProjectInFolder,
  }), [
    dependencyOverrides.createEmptyProject,
    dependencyOverrides.createProjectDirectory,
    dependencyOverrides.createRequestId,
    dependencyOverrides.pickProjectDirectory,
    dependencyOverrides.showProjectInFolder,
  ]);
  const bindingState = useStore(store, useShallow((state) => ({
    activeProjectId: state.activeProjectId,
    archivedThreadOrder: state.archivedThreadOrder,
    archivedThreads: state.archivedThreads,
    archivedThreadsFailure: state.archivedThreadsFailure,
    draftPlacement: state.draftPlacement,
    fileInvalidationsByRoot: state.fileInvalidationsByRoot,
    filePagesByRoot: state.filePagesByRoot,
    fileRefreshVersionsByRoot: state.fileRefreshVersionsByRoot,
    placements: state.placements,
    placementMovingThreadIds: state.placementMovingThreadIds,
    placementFailure: state.placementFailure,
    projectOrder: state.projectOrder,
    projects: state.projects,
    tasksByProject: state.tasksByProject,
    threadMetadata: state.threadMetadata,
    threadOrder: state.threadOrder,
  })));
  const actions = useMemo<WorkspaceBinding["actions"]>(() => ({
    archiveGroup: (groupId, strategy) =>
      commands.archiveGroup(groupId, strategy),
    archiveProject: (projectId) =>
      commands.archiveProjectThreads(projectId),
    archiveThread: (threadId) => commands.archiveThread(threadId),
    createEmptyProject: async (name) => {
      const result = await dependencies.createEmptyProject(name);
      if (result.status !== "created") {
        if (isNativeFailureResult(result)) throw nativeOperationError(result, {
          code: result.code || "empty_project_create_failed",
          message: result.message ?? "The empty project could not be created.",
          action: "Check the project name and Downloads folder, then retry.",
        });
      }
      await commands.openProject({
        id: dependencies.createRequestId("project"),
        name: result.name,
        root: result.root,
      });
      return { root: result.root };
    },
    createGroup: (projectId, parentGroupId, title) =>
      commands.createGroup(projectId, parentGroupId, title),
    createProject: async () => {
      const selected = await dependencies.createProjectDirectory();
      if (!selected) return null;
      return commands.openProject({
        id: dependencies.createRequestId("project"),
        name: selected.suggestedName,
        root: selected.root,
      });
    },
    createProjectForPlacement: async () => {
      const selected = await dependencies.createProjectDirectory();
      if (!selected) return null;
      return commands.openProject({
        id: dependencies.createRequestId("project"),
        name: selected.suggestedName,
        root: selected.root,
      }, { publishError: false });
    },
    loadArchived: () => commands.hydrateArchivedThreads(),
    loadProjectFiles: (projectId, directory, offset, limit) =>
      commands.loadProjectFiles(projectId, directory, offset, limit),
    loadFiles: (target, directory, offset, limit) =>
      commands.loadFiles(target, directory, offset, limit),
    refreshFiles: (target, directory, loadedCount, pageSize, signal) =>
      commands.refreshFiles(target, directory, loadedCount, pageSize, signal),
    requestFileRefresh: (target) => commands.requestFileRefresh(target),
    moveThread: (threadId, target) =>
      commands.movePlacement(threadId, target),
    openProject: async () => {
      const selected = await dependencies.pickProjectDirectory();
      if (!selected) return null;
      return commands.openProject({
        id: dependencies.createRequestId("project"),
        name: selected.suggestedName,
        root: selected.root,
      });
    },
    openProjectForPlacement: async () => {
      const selected = await dependencies.pickProjectDirectory();
      if (!selected) return null;
      return commands.openProject({
        id: dependencies.createRequestId("project"),
        name: selected.suggestedName,
        root: selected.root,
      }, { publishError: false });
    },
    refreshProjectFileInvalidations: (projectId) =>
      commands.refreshProjectFileInvalidations(projectId),
    refreshFileInvalidations: (target) =>
      commands.refreshFileInvalidations(target),
    relinkProject: async (project) => {
      const selected = await dependencies.pickProjectDirectory();
      if (!selected) return;
      await commands.relinkProject(project.id, selected.root);
    },
    removeProject: (projectId) => commands.removeProject(projectId),
    renameGroup: (groupId, title) =>
      commands.renameGroup(groupId, title),
    renameProject: (projectId, name) =>
      commands.renameProject(projectId, name),
    renameThread: (threadId, name) =>
      commands.renameThread(threadId, name),
    rollbackLastTurn: (threadId) =>
      commands.rollbackLastTurn(threadId),
    searchProjectFiles: (projectId, query, limit) =>
      commands.searchProjectFiles(projectId, query, limit),
    searchFiles: (target, query, limit) =>
      commands.searchFiles(target, query, limit),
    setPlacement: async (target) => {
      const threadId = draft ? null : store.getState().activeThreadId;
      if (!threadId) {
        commands.setDraftPlacement(target);
        return;
      }
      await commands.movePlacement(threadId, target);
    },
    setThreadPinned: (threadId, pinned) =>
      commands.setThreadPinned(threadId, pinned),
    showProjectInFolder: (project) =>
      dependencies.showProjectInFolder(project),
    unarchiveThread: (threadId) =>
      commands.unarchiveThread(threadId),
  }), [commands, dependencies, draft, store]);

  return useMemo(
    () => ({ actions, state: bindingState }),
    [actions, bindingState],
  );
}
