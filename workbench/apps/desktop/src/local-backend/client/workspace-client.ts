import type {
  FileInvalidationResource,
  FileListQuery,
  FilePageResource,
  FileRootTarget,
  FileSearchResource,
  PlacementMoveRequest,
  PlacementResource,
  ProjectListResource,
  ProjectOpenRequest,
  ProjectResource,
  TaskArchiveRequest,
  TaskArchiveStrategy,
  TaskCreateRequest,
  TaskListResource,
  TaskMoveRequest,
  TaskRenameRequest,
  TaskResource,
} from "../contracts/workspace";
import { fileRootKey } from "../contracts/workspace";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface WorkspaceClient {
  listProjects(): Promise<ProjectListResource>;
  openProject(
    request: ProjectOpenRequest,
    requestId: string,
  ): Promise<ProjectResource>;
  removeProject(projectId: string, requestId: string): Promise<void>;
  listTasks(projectId: string): Promise<TaskListResource>;
  createTask(
    projectId: string,
    request: TaskCreateRequest,
    requestId: string,
  ): Promise<TaskResource>;
  renameTask(
    taskId: string,
    title: string,
    requestId: string,
  ): Promise<TaskResource>;
  moveTask(
    taskId: string,
    parentTaskId: string | null,
    requestId: string,
  ): Promise<TaskResource>;
  archiveTask(
    taskId: string,
    strategy: TaskArchiveStrategy | null,
    requestId: string,
  ): Promise<void>;
  readPlacement(threadId: string): Promise<PlacementResource>;
  movePlacement(
    threadId: string,
    request: PlacementMoveRequest,
    requestId: string,
  ): Promise<PlacementResource>;
  listFiles(
    target: FileRootTarget,
    query?: FileListQuery,
  ): Promise<FilePageResource>;
  readFileInvalidations(
    target: FileRootTarget,
  ): Promise<FileInvalidationResource>;
  searchFiles(
    target: FileRootTarget,
    query: string,
    limit?: number,
  ): Promise<FileSearchResource>;
}

export function createWorkspaceClient(
  transport: LocalApiTransport,
): WorkspaceClient {
  const { mutation, request } = transport;
  const listFiles = (target: FileRootTarget, query: FileListQuery = {}) => {
    const directory = query.directory ?? "";
    if (!validRelativePath(directory, true)) {
      return Promise.reject(invalidResponseError());
    }
    return request(
      `${fileRootPath(target)}/files${fileQueryString(query)}`,
      {},
      (value) => decodeFilePage(value, target, directory),
    );
  };
  const readFileInvalidations = (target: FileRootTarget) =>
    request(
      `${fileRootPath(target)}/file-invalidations`,
      {},
      (value) => decodeFileInvalidation(value, target),
    );
  const searchFiles = (
    target: FileRootTarget,
    query: string,
    limit = 50,
  ) => {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return request(
      `${fileRootPath(target)}/file-search?${params}`,
      {},
      (value) => decodeFileSearch(value, target, query),
    );
  };
  return {
    listProjects: () => request("/v1/projects"),
    openProject: (body, requestId) =>
      mutation("/v1/projects", "POST", requestId, body),
    removeProject: async (projectId, requestId) => {
      await mutation(`/v1/projects/${segment(projectId)}`, "DELETE", requestId);
    },
    listTasks: (projectId) =>
      request(`/v1/projects/${segment(projectId)}/tasks`),
    createTask: (projectId, body, requestId) =>
      mutation(
        `/v1/projects/${segment(projectId)}/tasks`,
        "POST",
        requestId,
        body,
      ),
    renameTask: (taskId, title, requestId) =>
      mutation(`/v1/tasks/${segment(taskId)}/rename`, "POST", requestId, {
        title,
      } satisfies TaskRenameRequest),
    moveTask: (taskId, parentTaskId, requestId) =>
      mutation(`/v1/tasks/${segment(taskId)}/move`, "POST", requestId, {
        parentTaskId,
      } satisfies TaskMoveRequest),
    archiveTask: async (taskId, strategy, requestId) => {
      await mutation(
        `/v1/tasks/${segment(taskId)}/archive`,
        "POST",
        requestId,
        { strategy } satisfies TaskArchiveRequest,
      );
    },
    readPlacement: (threadId) =>
      request(`/v1/threads/${segment(threadId)}/placement`),
    movePlacement: (threadId, body, requestId) =>
      mutation(
        `/v1/threads/${segment(threadId)}/placement`,
        "POST",
        requestId,
        body,
      ),
    listFiles,
    readFileInvalidations,
    searchFiles,
  };
}

function fileRootPath(target: FileRootTarget): string {
  return target.type === "threadWorkspace"
    ? `/v1/file-roots/thread/${segment(target.threadId)}`
    : `/v1/file-roots/project/${segment(target.projectId)}`;
}

function fileQueryString(query: FileListQuery): string {
  const params = new URLSearchParams();
  if (query.directory !== undefined) params.set("directory", query.directory);
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const value = params.toString();
  return value ? `?${value}` : "";
}

function decodeFilePage(
  value: unknown,
  target: FileRootTarget,
  directory: string,
): FilePageResource {
  const expectedRootKey = fileRootKey(target);
  const record = exactWorkspaceRecord(value, [
    "rootKey",
    "directory",
    "entries",
    "newEntries",
    "nextOffset",
    "revision",
  ]);
  if (
    record.rootKey !== expectedRootKey
    || record.directory !== directory
    || !validRelativePath(record.directory, true)
    || !Array.isArray(record.entries)
    || record.entries.length > 200
    || !Array.isArray(record.newEntries)
    || record.newEntries.some((path) => !validRelativePath(path, false))
    || !(record.nextOffset === null || nonNegativeInteger(record.nextOffset))
    || typeof record.revision !== "string"
    || record.revision.length === 0
    || record.revision.length > 4096
  ) invalidWorkspaceResponse();
  return {
    rootKey: expectedRootKey,
    directory,
    entries: record.entries.map((entry) => decodeFileEntry(entry, expectedRootKey)),
    newEntries: record.newEntries as string[],
    nextOffset: record.nextOffset as number | null,
    revision: record.revision as string,
  };
}

function decodeFileEntry(
  value: unknown,
  expectedRootKey: string,
): FilePageResource["entries"][number] {
  const record = exactWorkspaceRecord(value, [
    "rootKey",
    "relativePath",
    "name",
    "kind",
    "size",
    "modifiedAt",
  ]);
  if (
    record.rootKey !== expectedRootKey
    || !validRelativePath(record.relativePath, false)
    || typeof record.name !== "string"
    || record.name.length === 0
    || record.name.includes("/")
    || record.name.includes("\\")
    || record.name.includes("\0")
    || record.name !== (record.relativePath as string).split("/").at(-1)
    || !entryKind(record.kind)
    || !nonNegativeInteger(record.size)
    || !(record.modifiedAt === null || nonNegativeInteger(record.modifiedAt))
  ) invalidWorkspaceResponse();
  return record as unknown as FilePageResource["entries"][number];
}

function decodeFileInvalidation(
  value: unknown,
  target: FileRootTarget,
): FileInvalidationResource {
  const expectedRootKey = fileRootKey(target);
  const record = exactWorkspaceRecord(value, [
    "rootKey",
    "revision",
    "changedPaths",
    "fullRescan",
  ]);
  if (
    record.rootKey !== expectedRootKey
    || !nonNegativeInteger(record.revision)
    || !Array.isArray(record.changedPaths)
    || record.changedPaths.length > 10_000
    || record.changedPaths.some((path) => !validRelativePath(path, false))
    || typeof record.fullRescan !== "boolean"
  ) invalidWorkspaceResponse();
  return record as unknown as FileInvalidationResource;
}

function decodeFileSearch(
  value: unknown,
  target: FileRootTarget,
  query: string,
): FileSearchResource {
  const expectedRootKey = fileRootKey(target);
  const record = exactWorkspaceRecord(value, ["query", "matches"]);
  if (
    record.query !== query
    || !Array.isArray(record.matches)
    || record.matches.length > 200
  ) invalidWorkspaceResponse();
  return {
    query,
    matches: record.matches.map((match) => {
      const candidate = exactWorkspaceRecord(match, [
        "rootKey",
        "relativePath",
        "name",
        "kind",
        "score",
        "indices",
      ]);
      if (
        candidate.rootKey !== expectedRootKey
        || !validRelativePath(candidate.relativePath, false)
        || typeof candidate.name !== "string"
        || candidate.name.length === 0
        || candidate.name.includes("/")
        || candidate.name.includes("\\")
        || candidate.name.includes("\0")
        || candidate.name !== (candidate.relativePath as string).split("/").at(-1)
        || !entryKind(candidate.kind)
        || typeof candidate.score !== "number"
        || !Number.isFinite(candidate.score)
        || !(candidate.indices === null || (
          Array.isArray(candidate.indices)
          && candidate.indices.every(nonNegativeInteger)
        ))
      ) invalidWorkspaceResponse();
      return candidate as unknown as FileSearchResource["matches"][number];
    }),
  };
}

function exactWorkspaceRecord(
  value: unknown,
  keys: string[],
): Record<string, unknown> {
  if (!isRecord(value)) invalidWorkspaceResponse();
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some((key) => !(key in value))) {
    invalidWorkspaceResponse();
  }
  return value;
}

function validRelativePath(value: unknown, allowEmpty: boolean): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0) return allowEmpty;
  if (
    value.length > 4096
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
    || value.includes("\0")
    || value.charAt(1) === ":"
  ) return false;
  return value.split("/").every((part) => (
    part.length > 0
    && part !== "."
    && part !== ".."
    && !part.startsWith(".")
  ));
}

function entryKind(value: unknown): value is "file" | "directory" {
  return value === "file" || value === "directory";
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function invalidWorkspaceResponse(): never {
  throw invalidResponseError();
}

function invalidResponseError(): LocalApiError {
  return new LocalApiError(200, {
    code: "invalid_response",
    message: "Cata Local Backend returned an invalid response.",
    action: "Reconnect the desktop service.",
  });
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
