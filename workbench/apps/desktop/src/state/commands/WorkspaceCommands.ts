import { deriveConversationFileRoots } from "../file-roots";
import type {
  EventEnvelope,
  FileInvalidationResource,
  FilePageResource,
  FileRootTarget,
  FileSearchResource,
  PlacementResource,
  PlacementTarget,
  ProjectOpenRequest,
  ProjectResource,
  TaskArchiveStrategy,
  TaskCreateRequest,
  TaskResource,
  ThreadResource,
} from "../../local-backend/contracts";
import type { AppFailure } from "../../local-backend/app-failure";
import { accountAuthorityIdentity, fileRootKey } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import {
  removeArchivedProjectTask,
  upsertProjectTask,
  type WorkbenchState,
} from "../workbench-store";
import type { CommandContext } from "./command-context";
import { toCommandFailure } from "./command-failure";
import { opaqueMutationIntent } from "./mutation-intent";
import {
  recordBestEffortFailureOrNullHandler,
  recordFailureHandler,
} from "../../platform/error-diagnostics";

interface AuthorityToken {
  readonly epoch: object;
  readonly generation: number;
}

interface WorkspaceCommandsOptions {
  archiveThread(threadId: string): Promise<void>;
  isHydrationCurrent?(generation: number): boolean;
}

const PLACEMENT_REFRESH_CONCURRENCY = 8;

export class WorkspaceCommands {
  readonly #pendingProjectRemovals = new Set<string>();
  readonly #removedProjectIds = new Set<string>();
  #workspaceRefresh: Promise<void> | null = null;
  #authorityEpoch: object = {};
  readonly #terminalFileRefreshes = new Map<string, { threadId: string; roots: Set<string>; resolved: boolean; authority: string; service: string | null }>();
  readonly #filePageGenerations = new Map<string, number>();
  readonly #fileSearchGenerations = new Map<string, number>();
  readonly #fileInvalidationGenerations = new Map<string, number>();
  readonly #placementReadGenerations = new Map<string, number>();
  readonly #placementMoveCounts = new Map<string, number>();
  readonly #placementMoveOwners = new Map<string, object>();
  readonly #publishedPlacementFailures = new Map<string, AppFailure>();
  #placementMoveEpoch: object = {};
  #placementMoveGeneration = 0;
  // Hydrate snapshots commit only when no successful local workspace write followed their start.
  #workspaceMutationRevision = 0;
  #workspaceRefreshDirty = false;

  constructor(
    private readonly context: CommandContext,
    private readonly options: WorkspaceCommandsOptions,
  ) {}

  async hydrateWorkspace(hydrateGeneration?: number): Promise<void> {
    const authorityEpoch = this.#authorityEpoch;
    const mutationRevision = this.#workspaceMutationRevision;
    const projects = await this.context.client.listProjects();
    const projectIds = projects.data.map((project) => project.id);
    const threadIds = this.context.store.getState().threadOrder;
    const placementBaselines = new Map(
      threadIds.map((threadId) => [
        threadId,
        this.context.store.getState().placements[threadId],
      ] as const),
    );
    // error-policy: best-effort project hydration preserves each prior task projection when its optional list read fails
    const taskLists = await Promise.all(
      projectIds.map((projectId) => this.context.client.listTasks(projectId).catch(
        recordBestEffortFailureOrNullHandler("local-api.listTasks"),
      )),
    );
    const byId = Object.fromEntries(
      projects.data.map((project) => [project.id, project]),
    );
    if (!this.#isHydrationCurrent(authorityEpoch, hydrateGeneration)) return;
    if (mutationRevision === this.#workspaceMutationRevision) {
      for (const projectId of projectIds) this.#removedProjectIds.delete(projectId);
      this.context.store.setState((state) => ({
        projects: byId,
        projectOrder: projectIds,
        tasksByProject: Object.fromEntries(
          projectIds.map((projectId, index) => [
            projectId,
            taskLists[index]?.data ?? state.tasksByProject[projectId] ?? [],
          ]),
        ),
        activeProjectId: state.activeProjectId && byId[state.activeProjectId]
          ? state.activeProjectId
          : (projectIds[0] ?? null),
      }));
    } else {
      void this.#scheduleWorkspaceRefresh();
    }
    this.reconcileFileRefreshes();
    void this.#refreshPlacements(
      threadIds,
      placementBaselines,
      authorityEpoch,
      hydrateGeneration,
    );
  }

  async loadFiles(
    target: FileRootTarget,
    directory = "",
    offset = 0,
    limit = 200,
  ): Promise<FilePageResource> {
    const rootKey = fileRootKey(target);
    const key = `${rootKey}\0${directory}`;
    const token = this.#nextAuthorityToken(this.#filePageGenerations, key);
    const page = await this.context.client.listFiles(target, {
      directory,
      offset,
      limit,
    });
    if (!this.#isCurrentAuthorityToken(
      this.#filePageGenerations,
      key,
      token,
    )) return page;
    this.context.store.setState((state) => {
      const previous = state.filePagesByRoot[rootKey]?.[directory];
      if (offset > 0 && previous && previous.revision !== page.revision) {
        throw new Error("目录在加载期间发生变化，请再次打开目录。");
      }
      const resource = offset > 0 && previous
        ? mergeFilePages(previous, page)
        : page;
      return {
        filePagesByRoot: {
          ...state.filePagesByRoot,
          [rootKey]: {
            ...state.filePagesByRoot[rootKey],
            [directory]: resource,
          },
        },
      };
    });
    return page;
  }

  async refreshFiles(
    target: FileRootTarget,
    directory = "",
    loadedCount = 0,
    pageSize = 200,
    signal?: AbortSignal,
  ): Promise<FilePageResource> {
    signal?.throwIfAborted();
    const rootKey = fileRootKey(target);
    const key = `${rootKey}\0${directory}`;
    const token = this.#nextAuthorityToken(this.#filePageGenerations, key);
    let result = await this.context.client.listFiles(target, { directory, offset: 0, limit: pageSize });
    while (result.nextOffset !== null && result.nextOffset < loadedCount) {
      signal?.throwIfAborted();
      if (!this.#isCurrentAuthorityToken(this.#filePageGenerations, key, token)) return result;
      const offset = result.nextOffset;
      const page = await this.context.client.listFiles(target, { directory, offset: result.nextOffset, limit: pageSize });
      if (page.revision !== result.revision || (page.nextOffset !== null && page.nextOffset <= offset)) {
        throw new Error("目录在刷新期间发生变化，请再次打开目录。");
      }
      result = mergeFilePages(result, page);
    }
    signal?.throwIfAborted();
    if (this.#isCurrentAuthorityToken(this.#filePageGenerations, key, token)) {
      this.context.store.setState((state) => {
        const pages = { ...state.filePagesByRoot[rootKey] };
        if (result.nextOffset === null) {
          const retained = new Set(result.entries.filter((entry) => entry.kind === "directory").map((entry) => entry.relativePath));
          const removed = (pages[directory]?.entries ?? []).filter((entry) => entry.kind === "directory" && !retained.has(entry.relativePath));
          for (const entry of removed) {
            for (const path of Object.keys(pages)) {
              if (path !== entry.relativePath && !path.startsWith(`${entry.relativePath}/`)) continue;
              delete pages[path];
            }
            for (const key of this.#filePageGenerations.keys()) {
              const prefix = `${rootKey}\0${entry.relativePath}`;
              if (key === prefix || key.startsWith(`${prefix}/`)) this.#nextAuthorityToken(this.#filePageGenerations, key);
            }
          }
        }
        return { filePagesByRoot: { ...state.filePagesByRoot, [rootKey]: { ...pages, [directory]: result } } };
      });
    }
    return result;
  }

  loadProjectFiles(
    projectId: string,
    directory = "",
    offset = 0,
    limit = 200,
  ): Promise<FilePageResource> {
    return this.loadFiles(
      { type: "project", projectId },
      directory,
      offset,
      limit,
    );
  }

  async searchFiles(
    target: FileRootTarget,
    query: string,
    limit = 50,
  ): Promise<FileSearchResource> {
    const rootKey = fileRootKey(target);
    const token = this.#nextAuthorityToken(
      this.#fileSearchGenerations,
      rootKey,
    );
    const result = await this.context.client.searchFiles(
      target,
      query,
      limit,
    );
    if (this.#isCurrentAuthorityToken(
      this.#fileSearchGenerations,
      rootKey,
      token,
    )) {
      this.context.store.setState((state) => ({
        fileSearchByRoot: {
          ...state.fileSearchByRoot,
          [rootKey]: result,
        },
      }));
    }
    return result;
  }

  searchProjectFiles(
    projectId: string,
    query: string,
    limit = 50,
  ): Promise<FileSearchResource> {
    return this.searchFiles({ type: "project", projectId }, query, limit);
  }

  async refreshFileInvalidations(
    target: FileRootTarget,
  ): Promise<FileInvalidationResource> {
    const rootKey = fileRootKey(target);
    const token = this.#nextAuthorityToken(
      this.#fileInvalidationGenerations,
      rootKey,
    );
    const invalidation =
      await this.context.client.readFileInvalidations(target);
    if (this.#isCurrentAuthorityToken(
      this.#fileInvalidationGenerations,
      rootKey,
      token,
    )) {
      this.context.store.setState((state) => {
        const current = state.fileInvalidationsByRoot[rootKey];
        if (current && sameFileInvalidation(current, invalidation)) {
          return state;
        }
        const next = invalidation.fullRescan
          ? clearFileRoot(state, rootKey)
          : state;
        return {
          filePagesByRoot: next.filePagesByRoot,
          fileSearchByRoot: next.fileSearchByRoot,
          fileInvalidationsByRoot: {
            ...state.fileInvalidationsByRoot,
            [rootKey]: invalidation,
          },
        };
      });
    }
    return invalidation;
  }

  refreshProjectFileInvalidations(
    projectId: string,
  ): Promise<FileInvalidationResource> {
    return this.refreshFileInvalidations({ type: "project", projectId });
  }

  async openProject(
    request: ProjectOpenRequest,
    options: { publishError?: boolean } = {},
  ): Promise<ProjectResource> {
    const project = await this.#mutation(
      "project.open",
      "project",
      (requestId) => this.context.client.openProject({
        ...request,
        id: requestId,
      }, requestId),
      () => true,
      options.publishError,
      opaqueMutationIntent([request.name, request.root]),
      "project.open",
      request.id,
    );
    this.#removedProjectIds.delete(project.id);
    this.context.store.setState((state) => ({
      projects: { ...state.projects, [project.id]: project },
      projectOrder: [
        project.id,
        ...state.projectOrder.filter((id) => id !== project.id),
      ],
      tasksByProject: { ...state.tasksByProject, [project.id]: [] },
      activeProjectId: project.id,
    }));
    this.#acceptWorkspaceMutationCommit();
    return project;
  }

  async removeProject(projectId: string): Promise<void> {
    this.#pendingProjectRemovals.add(projectId);
    try {
      await this.#mutation(
        `project.remove:${projectId}`,
        "project-remove",
        (requestId) => this.context.client.removeProject(projectId, requestId),
      );
      this.#removedProjectIds.add(projectId);
      this.invalidateFileRoot({ type: "project", projectId });
      this.context.store.setState((state) => {
        const projects = { ...state.projects };
        const tasksByProject = { ...state.tasksByProject };
        const filePagesByRoot = { ...state.filePagesByRoot };
        const fileSearchByRoot = { ...state.fileSearchByRoot };
        const fileInvalidationsByRoot = {
          ...state.fileInvalidationsByRoot,
        };
        const fileRefreshVersionsByRoot = { ...state.fileRefreshVersionsByRoot };
        delete projects[projectId];
        delete tasksByProject[projectId];
        const rootKey = fileRootKey({ type: "project", projectId });
        delete filePagesByRoot[rootKey];
        delete fileSearchByRoot[rootKey];
        delete fileInvalidationsByRoot[rootKey];
        delete fileRefreshVersionsByRoot[rootKey];
        const projectOrder = state.projectOrder.filter(
          (id) => id !== projectId,
        );
        return {
          projects,
          tasksByProject,
          filePagesByRoot,
          fileSearchByRoot,
          fileInvalidationsByRoot,
          fileRefreshVersionsByRoot,
          projectOrder,
          activeProjectId: state.activeProjectId === projectId
            ? (projectOrder[0] ?? null)
            : state.activeProjectId,
        };
      });
      this.#acceptWorkspaceMutationCommit();
    } finally {
      this.#pendingProjectRemovals.delete(projectId);
    }
  }

  async renameProject(
    projectId: string,
    name: string,
  ): Promise<ProjectResource> {
    const current = this.context.store.getState().projects[projectId];
    const nextName = name.trim();
    if (!current || !nextName) throw new Error("project_not_found");
    const request = { id: current.id, name: nextName, root: current.root };
    const project = await this.#mutation(
      `project.open:${projectId}`,
      "project-rename",
      (requestId) => this.context.client.openProject(request, requestId),
      () => true,
      true,
      opaqueMutationIntent(request),
      `project.open:${projectId}`,
    );
    this.context.store.setState((state) => ({
      projects: { ...state.projects, [project.id]: project },
    }));
    this.#acceptWorkspaceMutationCommit();
    return project;
  }

  async relinkProject(
    projectId: string,
    root: string,
  ): Promise<ProjectResource> {
    const current = this.context.store.getState().projects[projectId];
    const nextRoot = root.trim();
    if (!current || !nextRoot) throw new Error("project_not_found");
    const request = { id: current.id, name: current.name, root: nextRoot };
    const project = await this.#mutation(
      `project.open:${projectId}`,
      "project-relink",
      (requestId) => this.context.client.openProject(request, requestId),
      () => true,
      true,
      opaqueMutationIntent(request),
      `project.open:${projectId}`,
    );
    this.context.store.setState((state) => ({
      projects: { ...state.projects, [project.id]: project },
    }));
    this.#acceptWorkspaceMutationCommit();
    return project;
  }

  async archiveProjectThreads(projectId: string): Promise<void> {
    const state = this.context.store.getState();
    const threadIds = state.threadOrder.filter((threadId) => {
      const target = state.placements[threadId]?.target;
      return target?.type !== "temporary" && target?.projectId === projectId;
    });
    await Promise.all(threadIds.map((threadId) => this.options.archiveThread(threadId)));
  }

  async createTask(
    projectId: string,
    request: TaskCreateRequest,
  ): Promise<TaskResource> {
    const task = await this.#mutation(
      `task.create:${projectId}`,
      "task",
      (requestId) =>
        this.context.client.createTask(projectId, {
          ...request,
          id: requestId,
        }, requestId),
      () => true,
      true,
      opaqueMutationIntent([request.parentTaskId, request.title]),
      `task.create:${projectId}`,
      request.id,
    );
    this.#upsertTask(task);
    this.#acceptWorkspaceMutationCommit();
    return task;
  }

  createGroup(
    projectId: string,
    parentGroupId: string | null,
    title: string,
  ): Promise<TaskResource> {
    return this.createTask(projectId, {
      id: this.context.requestId("group"),
      parentTaskId: parentGroupId,
      title,
    });
  }

  async renameTask(taskId: string, title: string): Promise<TaskResource> {
    const stateBefore = this.context.store.getState();
    const before = Object.values(stateBefore.tasksByProject)
      .flat()
      .find((candidate) => candidate.id === taskId);
    if (before) {
      this.context.store.setState((state) => ({
        tasksByProject: upsertProjectTask(state.tasksByProject, { ...before, title }),
      }));
    }
    try {
      const task = await this.#mutation(
        `task.rename:${taskId}`,
        "task-rename",
        (requestId) =>
          this.context.client.renameTask(taskId, title, requestId),
        () => true,
        true,
        opaqueMutationIntent(title),
      );
      this.#upsertTask(task);
      this.#acceptWorkspaceMutationCommit();
      return task;
    } catch (error) {
      if (before) {
        this.context.store.setState((state) => ({
          tasksByProject: Object.values(state.tasksByProject)
            .flat()
            .some((candidate) => candidate.id === taskId
              && candidate.title === title)
            ? upsertProjectTask(state.tasksByProject, before)
            : state.tasksByProject,
        }));
      }
      throw error;
    }
  }

  renameGroup(groupId: string, title: string): Promise<TaskResource> {
    return this.renameTask(groupId, title);
  }

  async moveTask(
    taskId: string,
    parentTaskId: string | null,
  ): Promise<TaskResource> {
    const task = await this.#mutation(
      `task.move:${taskId}`,
      "task-move",
      (requestId) =>
        this.context.client.moveTask(taskId, parentTaskId, requestId),
      () => true,
      true,
      parentTaskId ?? "root",
    );
    this.#upsertTask(task);
    this.#acceptWorkspaceMutationCommit();
    return task;
  }

  moveGroup(
    groupId: string,
    parentGroupId: string | null,
  ): Promise<TaskResource> {
    return this.moveTask(groupId, parentGroupId);
  }

  async archiveTask(
    taskId: string,
    strategy: TaskArchiveStrategy | null,
  ): Promise<void> {
    const before = this.context.store.getState().tasksByProject;
    this.context.store.setState((state) => ({
      tasksByProject: removeArchivedProjectTask(
        state.tasksByProject,
        taskId,
        strategy,
      ),
    }));
    try {
      await this.#mutation(
        `task.archive:${taskId}`,
        "task-archive",
        (requestId) =>
          this.context.client.archiveTask(taskId, strategy, requestId),
        () => true,
        true,
        JSON.stringify(strategy),
      );
      this.#acceptWorkspaceMutationCommit();
    } catch (error) {
      this.context.store.setState((state) => (
        Object.values(state.tasksByProject).flat().some((task) => task.id === taskId)
          ? {}
          : { tasksByProject: before }
      ));
      throw error;
    }
  }

  archiveGroup(
    groupId: string,
    strategy: TaskArchiveStrategy,
  ): Promise<void> {
    return this.archiveTask(groupId, strategy);
  }

  setDraftPlacement(target: PlacementTarget | null): void {
    this.context.store.setState({ draftPlacement: target });
  }

  async movePlacement(
    threadId: string,
    target: PlacementTarget,
  ): Promise<PlacementResource> {
    const current = this.context.store.getState().placements[threadId];
    const moveEpoch = this.#placementMoveEpoch;
    const owner = {};
    this.#placementMoveOwners.set(threadId, owner);
    this.#clearPlacementFailure(threadId);
    this.#placementMoveCounts.set(
      threadId,
      (this.#placementMoveCounts.get(threadId) ?? 0) + 1,
    );
    this.context.store.setState((state) => ({
      placementMovingThreadIds: {
        ...state.placementMovingThreadIds,
        [threadId]: true,
      },
    }));
    try {
      const placement = await this.#mutation(
        `placement.move:${threadId}`,
        "placement",
        (requestId) => this.context.client.movePlacement(
          threadId,
          { target, expectedRevision: current?.revision ?? 0 },
          requestId,
        ),
        () => this.#isCurrentPlacementMove(threadId, moveEpoch, owner),
        false,
        opaqueMutationIntent([
          this.#placementMoveGeneration,
          target,
          current?.revision ?? 0,
        ]),
      );
      if (this.#isCurrentPlacementMove(threadId, moveEpoch, owner)) {
        this.context.store.setState((state) => ({
          placements: { ...state.placements, [threadId]: placement },
        }));
        this.#acceptWorkspaceMutationCommit();
        this.#clearPlacementFailure(threadId);
      }
      return placement;
    } catch (error) {
      const currentMove = this.#isCurrentPlacementMove(
        threadId,
        moveEpoch,
        owner,
      );
      if (currentMove) this.#publishPlacementFailure(threadId, error);
      if (
        error instanceof LocalApiError
        && error.code === "placement_revision_conflict"
        && currentMove
      ) {
        // error-policy: best-effort placement reconciliation cannot replace the authoritative move failure
        const authoritative = await this.context.client.readPlacement(threadId)
          .catch(recordBestEffortFailureOrNullHandler("local-api.readPlacement"));
        if (
          authoritative
          && this.#isCurrentPlacementMove(threadId, moveEpoch, owner)
        ) {
          this.context.store.setState((state) => ({
            placements: { ...state.placements, [threadId]: authoritative },
          }));
          this.#acceptWorkspaceMutationCommit();
        }
      }
      throw error;
    } finally {
      if (moveEpoch === this.#placementMoveEpoch) {
        const pendingCount = this.#placementMoveCounts.get(threadId);
        if (pendingCount && pendingCount > 1) {
          this.#placementMoveCounts.set(threadId, pendingCount - 1);
        } else if (pendingCount === 1) {
          this.#placementMoveCounts.delete(threadId);
          this.context.store.setState((state) => {
            if (!(threadId in state.placementMovingThreadIds)) return state;
            const placementMovingThreadIds = {
              ...state.placementMovingThreadIds,
            };
            delete placementMovingThreadIds[threadId];
            return { placementMovingThreadIds };
          });
        }
        if (this.#placementMoveOwners.get(threadId) === owner) {
          this.#placementMoveOwners.delete(threadId);
        }
      }
    }
  }

  moveThreadToGroup(
    threadId: string,
    projectId: string,
    groupId: string,
  ): Promise<PlacementResource> {
    return this.movePlacement(threadId, {
      type: "task",
      projectId,
      taskId: groupId,
    });
  }

  projectIdForThread(threadId: string): string | null {
    const state = this.context.store.getState();
    return projectIdForThread(
      threadId,
      state.threads,
      state.placements,
      state.projects,
    );
  }

  acceptPlacementReadFailure(threadId: string, error: unknown): void {
    // error-policy: best-effort placement hydration retains an existing authoritative placement and diagnoses the stale read
    recordBestEffortFailureOrNullHandler("local-api.readPlacement")(error);
    if (!this.context.store.getState().placements[threadId]) {
      this.#publishPlacementFailure(threadId, error);
    }
  }

  acceptPlacementReadSuccess(threadId: string): void {
    this.#clearPlacementFailure(threadId);
    this.reconcileFileRefreshes();
  }

  acceptWorkspaceMutationCommit(): void {
    this.#acceptWorkspaceMutationCommit();
  }

  invalidateAuthority(clearState = false): void {
    this.#authorityEpoch = {};
    this.#filePageGenerations.clear();
    this.#fileSearchGenerations.clear();
    this.#fileInvalidationGenerations.clear();
    this.#placementReadGenerations.clear();
    this.#placementMoveEpoch = {};
    this.#placementMoveGeneration += 1;
    this.#placementMoveCounts.clear();
    this.#placementMoveOwners.clear();
    const placementFailure = this.context.store.getState().placementFailure;
    if (
      placementFailure
      && [...this.#publishedPlacementFailures.values()].includes(
        placementFailure,
      )
    ) this.context.store.setState({ placementFailure: null });
    this.#publishedPlacementFailures.clear();
    this.context.store.setState({ placementMovingThreadIds: {} });
    if (clearState) {
      this.#terminalFileRefreshes.clear();
      this.context.store.setState((state) =>
        workspaceAuthorityFields(clearAuthority(state)));
    }
  }

  requestFileRefresh(target: FileRootTarget): void {
    const key = fileRootKey(target);
    this.context.store.setState((state) => ({
      fileRefreshVersionsByRoot: {
        ...state.fileRefreshVersionsByRoot,
        [key]: (state.fileRefreshVersionsByRoot[key] ?? 0) + 1,
      },
    }));
  }

  requestCachedFileRefresh(): void {
    this.context.store.setState((state) => ({
      fileRefreshVersionsByRoot: Object.fromEntries(
        [...new Set([...Object.keys(state.filePagesByRoot), ...Object.keys(state.fileRefreshVersionsByRoot)])]
          .map((rootKey) => [rootKey, (state.fileRefreshVersionsByRoot[rootKey] ?? 0) + 1]),
      ),
    }));
  }

  reconcileFileRefreshes(): void {
    const state = this.context.store.getState();
    for (const [key, terminal] of this.#terminalFileRefreshes) {
      if (terminal.authority !== accountAuthorityIdentity(state.account) || terminal.service !== state.serviceInstanceId) {
        this.#terminalFileRefreshes.delete(key);
        continue;
      }
      if (terminal.resolved) continue;
      const thread = state.threads[terminal.threadId];
      if (!thread?.cwd) continue;
      const roots = deriveConversationFileRoots({
        thread,
        placement: state.placements[thread.id] ?? null,
        projects: state.projects,
        draftPlacement: null,
      });
      for (const root of roots) {
        if (terminal.roots.has(root.key)) continue;
        terminal.roots.add(root.key);
        this.requestFileRefresh(root.target);
      }
      const placement = state.placements[thread.id];
      terminal.resolved = Boolean(placement && (placement.target.type === "temporary" || state.projects[placement.target.projectId]));
    }
  }

  acceptTerminalTurn(threadId: string, turnId: string): void {
    this.reconcileFileRefreshes();
    const key = `${threadId}\0${turnId}`;
    if (!this.#terminalFileRefreshes.has(key)) {
      const state = this.context.store.getState();
      this.#terminalFileRefreshes.set(key, {
        threadId, roots: new Set(), resolved: false,
        authority: accountAuthorityIdentity(state.account), service: state.serviceInstanceId,
      });
    }
    this.reconcileFileRefreshes();
  }

  acceptAppliedEvents(events: EventEnvelope[]): void {
    if (!events.some((event) => event.kind === "thread.updated" || event.kind === "turn/completed" || event.kind === "error" || event.kind === "workspace.updated" || event.kind === "thread.archived")) return;
    this.reconcileFileRefreshes();
    for (const event of events) {
      if (event.kind === "thread.archived") {
        const { threadId } = event.payload as { threadId: string };
        for (const [key, terminal] of this.#terminalFileRefreshes) {
          if (terminal.threadId === threadId) this.#terminalFileRefreshes.delete(key);
        }
        continue;
      }
      const terminal = terminalFileRefresh(event);
      if (!terminal) continue;
      this.acceptTerminalTurn(terminal.threadId, terminal.turnId);
    }
    this.reconcileFileRefreshes();
    const workspaceEvents = events.filter(
      (event) => event.kind === "workspace.updated",
    );
    if (workspaceEvents.length === 0) return;
    void this.#scheduleWorkspaceRefresh();
    const projectIds = new Set<string>();
    for (const event of workspaceEvents) {
      const projectId = (event.payload as { projectId?: string }).projectId;
      if (
        !projectId
        || this.#pendingProjectRemovals.has(projectId)
        || this.#removedProjectIds.has(projectId)
      ) continue;
      projectIds.add(projectId);
    }
    for (const projectId of projectIds) {
      this.invalidateFileRoot({ type: "project", projectId }, false);
      this.requestFileRefresh({ type: "project", projectId });
    }
  }

  #mutation<T>(
    scope: string,
    prefix: string,
    operation: (requestId: string) => Promise<T>,
    canCommit: () => boolean = () => true,
    publishError = true,
    intent = scope,
    family = scope,
    initialRequestId?: string,
  ): Promise<T> {
    return this.context.mutations.intentMutation({
      family,
      intent,
      initialRequestId,
      prefix,
      operation,
      canCommit,
      publishError,
    });
  }

  #isCurrentPlacementMove(
    threadId: string,
    epoch: object,
    owner: object,
  ): boolean {
    return epoch === this.#placementMoveEpoch
      && this.#placementMoveOwners.get(threadId) === owner;
  }

  #publishPlacementFailure(threadId: string, error: unknown): void {
    const failure = toCommandFailure(error, {
      code: "placement_request_failed",
      message: "The conversation placement could not be updated.",
      action: "Review the current placement and retry.",
    });
    this.#publishedPlacementFailures.set(threadId, failure);
    this.context.store.setState({ placementFailure: failure });
  }

  #clearPlacementFailure(threadId: string): void {
    const published = this.#publishedPlacementFailures.get(threadId);
    if (
      published
      && this.context.store.getState().placementFailure === published
    ) {
      this.context.store.setState({ placementFailure: null });
    }
    this.#publishedPlacementFailures.delete(threadId);
  }

  #nextAuthorityToken(
    generations: Map<string, number>,
    key: string,
  ): AuthorityToken {
    const generation = (generations.get(key) ?? 0) + 1;
    generations.set(key, generation);
    return { epoch: this.#authorityEpoch, generation };
  }

  #isCurrentAuthorityToken(
    generations: Map<string, number>,
    key: string,
    token: AuthorityToken,
  ): boolean {
    return token.epoch === this.#authorityEpoch
      && generations.get(key) === token.generation;
  }

  invalidateFileRoot(target: FileRootTarget, mutateStore = true): void {
    const rootKey = fileRootKey(target);
    for (const key of this.#filePageGenerations.keys()) {
      if (key.startsWith(`${rootKey}\0`)) {
        this.#filePageGenerations.set(
          key,
          (this.#filePageGenerations.get(key) ?? 0) + 1,
        );
      }
    }
    this.#fileSearchGenerations.set(
      rootKey,
      (this.#fileSearchGenerations.get(rootKey) ?? 0) + 1,
    );
    this.#fileInvalidationGenerations.set(
      rootKey,
      (this.#fileInvalidationGenerations.get(rootKey) ?? 0) + 1,
    );
    if (mutateStore) {
      this.context.store.setState((state) =>
        authorityFields(clearFileRoot(state, rootKey)));
    }
  }

  #upsertTask(task: TaskResource): void {
    this.context.store.setState((state) => ({
      tasksByProject: upsertProjectTask(state.tasksByProject, task),
    }));
  }

  #acceptWorkspaceMutationCommit(): void {
    this.#workspaceMutationRevision += 1;
  }

  #isHydrationCurrent(
    authorityEpoch: object,
    hydrateGeneration?: number,
  ): boolean {
    return authorityEpoch === this.#authorityEpoch
      && (
        hydrateGeneration === undefined
        || !this.options.isHydrationCurrent
        || this.options.isHydrationCurrent(hydrateGeneration)
      );
  }

  async #refreshPlacements(
    threadIds: string[],
    baselines: Map<string, PlacementResource | undefined>,
    authorityEpoch: object,
    hydrateGeneration?: number,
  ): Promise<void> {
    let nextIndex = 0;
    const refreshNext = async () => {
      while (nextIndex < threadIds.length) {
        if (!this.#isHydrationCurrent(authorityEpoch, hydrateGeneration)) return;
        const threadId = threadIds[nextIndex++];
        const baseline = baselines.get(threadId);
        const token = this.#nextAuthorityToken(
          this.#placementReadGenerations,
          threadId,
        );
        try {
          const placement = await this.context.client.readPlacement(threadId);
          if (
            !this.#isHydrationCurrent(authorityEpoch, hydrateGeneration)
            || !this.#isCurrentAuthorityToken(
              this.#placementReadGenerations,
              threadId,
              token,
            )
            || this.context.store.getState().placements[threadId] !== baseline
          ) continue;
          this.context.store.setState((state) => ({
            placements: { ...state.placements, [threadId]: placement },
          }));
          this.#clearPlacementFailure(threadId);
          this.reconcileFileRefreshes();
        } catch (error) {
          if (
            !this.#isHydrationCurrent(authorityEpoch, hydrateGeneration)
            || !this.#isCurrentAuthorityToken(
              this.#placementReadGenerations,
              threadId,
              token,
            )
            || this.context.store.getState().placements[threadId] !== baseline
          ) continue;
          // error-policy: best-effort placement hydration retains the baseline and surfaces failure only when no authority exists
          recordBestEffortFailureOrNullHandler("local-api.readPlacement")(error);
          if (!baseline) this.#publishPlacementFailure(threadId, error);
        }
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(PLACEMENT_REFRESH_CONCURRENCY, threadIds.length) },
      refreshNext,
    ));
  }

  #scheduleWorkspaceRefresh(): Promise<void> {
    if (this.#workspaceRefresh) {
      this.#workspaceRefreshDirty = true;
      return this.#workspaceRefresh;
    }
    this.#workspaceRefreshDirty = false;
    this.#workspaceRefresh = this.hydrateWorkspace()
      .catch(recordFailureHandler("workspace.hydrate"))
      .finally(() => {
        this.#workspaceRefresh = null;
        if (this.#workspaceRefreshDirty) {
          this.#workspaceRefreshDirty = false;
          void this.#scheduleWorkspaceRefresh();
        }
      });
    return this.#workspaceRefresh;
  }
}

function mergeFilePages(
  previous: FilePageResource,
  page: FilePageResource,
): FilePageResource {
  const entries = new Map(
    previous.entries.map((entry) => [entry.relativePath, entry]),
  );
  for (const entry of page.entries) entries.set(entry.relativePath, entry);
  return {
    ...page,
    entries: [...entries.values()],
    newEntries: [...new Set([...previous.newEntries, ...page.newEntries])],
  };
}

function clearAuthority(state: WorkbenchState): WorkbenchState {
  return {
    ...state,
    projects: {},
    projectOrder: [],
    tasksByProject: {},
    placements: {},
    activeProjectId: null,
    filePagesByRoot: {},
    fileSearchByRoot: {},
    fileInvalidationsByRoot: {},
    fileRefreshVersionsByRoot: {},
    placementMovingThreadIds: {},
    placementFailure: null,
  };
}

function sameFileInvalidation(
  left: FileInvalidationResource,
  right: FileInvalidationResource,
): boolean {
  if (
    left.rootKey !== right.rootKey
    || left.revision !== right.revision
    || left.fullRescan !== right.fullRescan
  ) return false;
  const leftPaths = new Set(left.changedPaths);
  const rightPaths = new Set(right.changedPaths);
  return leftPaths.size === rightPaths.size
    && [...leftPaths].every((path) => rightPaths.has(path));
}

function clearFileRoot(
  state: WorkbenchState,
  rootKey: string,
): WorkbenchState {
  const filePagesByRoot = { ...state.filePagesByRoot };
  const fileSearchByRoot = { ...state.fileSearchByRoot };
  delete filePagesByRoot[rootKey];
  delete fileSearchByRoot[rootKey];
  return { ...state, filePagesByRoot, fileSearchByRoot };
}

function authorityFields(state: WorkbenchState): Pick<
  WorkbenchState,
  | "filePagesByRoot"
  | "fileSearchByRoot"
  | "fileInvalidationsByRoot"
  | "fileRefreshVersionsByRoot"
  | "placementMovingThreadIds"
> {
  return {
    filePagesByRoot: state.filePagesByRoot,
    fileSearchByRoot: state.fileSearchByRoot,
    fileInvalidationsByRoot: state.fileInvalidationsByRoot,
    fileRefreshVersionsByRoot: state.fileRefreshVersionsByRoot,
    placementMovingThreadIds: state.placementMovingThreadIds,
  };
}

function workspaceAuthorityFields(state: WorkbenchState): Pick<
  WorkbenchState,
  | "projects"
  | "projectOrder"
  | "tasksByProject"
  | "placements"
  | "activeProjectId"
  | "filePagesByRoot"
  | "fileSearchByRoot"
  | "fileInvalidationsByRoot"
  | "fileRefreshVersionsByRoot"
  | "placementMovingThreadIds"
  | "placementFailure"
> {
  return {
    projects: state.projects,
    projectOrder: state.projectOrder,
    tasksByProject: state.tasksByProject,
    placements: state.placements,
    activeProjectId: state.activeProjectId,
    filePagesByRoot: state.filePagesByRoot,
    fileSearchByRoot: state.fileSearchByRoot,
    fileInvalidationsByRoot: state.fileInvalidationsByRoot,
    fileRefreshVersionsByRoot: state.fileRefreshVersionsByRoot,
    placementMovingThreadIds: state.placementMovingThreadIds,
    placementFailure: state.placementFailure,
  };
}

function projectIdForThread(
  threadId: string,
  threads: Record<string, ThreadResource>,
  placements: Record<string, PlacementResource>,
  projects: Record<string, ProjectResource>,
): string | null {
  const target = placements[threadId]?.target;
  if (target && target.type !== "temporary" && projects[target.projectId]) {
    return target.projectId;
  }
  const cwd = threads[threadId]?.cwd;
  if (!cwd) return null;
  const comparableCwd = comparableProjectPath(cwd);
  return Object.values(projects).find(
    (project) => comparableProjectPath(project.root) === comparableCwd,
  )?.id ?? null;
}

function comparableProjectPath(value: string): string {
  let normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("//?/")) normalized = normalized.slice(4);
  normalized = normalized.replace(/\/+$/, "");
  return /^[a-z]:\//i.test(normalized)
    ? normalized.toLocaleLowerCase()
    : normalized;
}

function terminalFileRefresh(event: EventEnvelope): { threadId: string; turnId: string } | null {
  if (!event.payload || typeof event.payload !== "object") return null;
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.threadId !== "string" || !payload.threadId) return null;
  if (event.kind === "thread.updated" && typeof payload.turnId === "string" && payload.turnId) {
    return { threadId: payload.threadId, turnId: payload.turnId };
  }
  if (event.kind === "error" && payload.willRetry === false && typeof payload.turnId === "string" && payload.turnId) {
    return { threadId: payload.threadId, turnId: payload.turnId };
  }
  if (event.kind === "turn/completed" && payload.turn && typeof payload.turn === "object") {
    const turn = payload.turn as Record<string, unknown>;
    if (typeof turn.id === "string" && turn.id && ["completed", "failed", "interrupted"].includes(String(turn.status))) {
      return { threadId: payload.threadId, turnId: turn.id };
    }
  }
  return null;
}
