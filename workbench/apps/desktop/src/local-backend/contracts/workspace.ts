// Boundary: workspace contracts for authenticated Cata Local Backend resources.

export interface ProjectResource {
  id: string;
  name: string;
  root: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectListResource {
  data: ProjectResource[];
}

export interface ProjectOpenRequest {
  id: string;
  name: string;
  root: string;
}

export type FileEntryKind = "file" | "directory";

export type FileRootTarget =
  | { type: "threadWorkspace"; threadId: string }
  | { type: "project"; projectId: string };

export interface FileRootDescriptor {
  key: string;
  kind: "taskWorkspace" | "project";
  label: string;
  target: FileRootTarget;
  displayPath: string;
}

export function fileRootKey(target: FileRootTarget): string {
  return target.type === "threadWorkspace"
    ? `thread:${target.threadId}`
    : `project:${target.projectId}`;
}

export interface FileEntryResource {
  rootKey: string;
  relativePath: string;
  name: string;
  kind: FileEntryKind;
  size: number;
  modifiedAt: number | null;
}

export interface FilePageResource {
  rootKey: string;
  directory: string;
  entries: FileEntryResource[];
  newEntries: string[];
  nextOffset: number | null;
  revision: string;
}

export interface FileListQuery {
  directory?: string;
  offset?: number;
  limit?: number;
}

export interface FileInvalidationResource {
  rootKey: string;
  revision: number;
  changedPaths: string[];
  fullRescan: boolean;
}

export interface FileSearchMatchResource {
  rootKey: string;
  relativePath: string;
  name: string;
  kind: FileEntryKind;
  score: number;
  indices: number[] | null;
}

export interface FileSearchResource {
  query: string;
  matches: FileSearchMatchResource[];
}

export interface TaskResource {
  id: string;
  projectId: string;
  parentTaskId: string | null;
  title: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ConversationGroupNode {
  task: TaskResource;
  children: ConversationGroupNode[];
  threadIds: string[];
}

export interface TaskListResource {
  data: TaskResource[];
}

export interface TaskCreateRequest {
  id: string;
  parentTaskId: string | null;
  title: string;
}

export interface TaskRenameRequest {
  title: string;
}

export interface TaskMoveRequest {
  parentTaskId: string | null;
}

export type TaskArchiveStrategy = "reparentChildren" | "archiveSubtree";

export interface TaskArchiveRequest {
  strategy: TaskArchiveStrategy | null;
}

export type PlacementTarget =
  | { type: "temporary" }
  | { type: "projectRoot"; projectId: string }
  | { type: "task"; projectId: string; taskId: string };

export interface PlacementResource {
  threadId: string;
  target: PlacementTarget;
  revision: number;
  updatedAt: number;
}

export interface PlacementMoveRequest {
  target: PlacementTarget;
  expectedRevision: number;
}
