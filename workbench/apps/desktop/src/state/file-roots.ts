// Boundary: derives the file roots shown for a conversation without touching the filesystem.

import type {
  FileRootDescriptor,
  PlacementResource,
  PlacementTarget,
  ProjectResource,
  ThreadResource,
} from "../local-backend/contracts";

export interface ConversationFileRootInput {
  draftPlacement: PlacementTarget | null;
  placement: PlacementResource | null;
  projects: Record<string, ProjectResource>;
  thread: ConversationFileRootThread | null;
}

export type ConversationFileRootThread = Pick<
  ThreadResource,
  "id" | "cwd" | "name"
>;

export function deriveConversationFileRoots(
  input: ConversationFileRootInput,
): FileRootDescriptor[] {
  if (!input.thread) {
    const project = projectForTarget(input.draftPlacement, input.projects);
    return project
      ? [projectRoot(project, `主工作区 · ${project.name}`)]
      : [];
  }

  const sourceProject = Object.values(input.projects).find(
    (project) => sameWorkspacePath(project.root, input.thread?.cwd ?? ""),
  );
  const placedProject = projectForTarget(
    input.placement?.target ?? null,
    input.projects,
  );
  if (!placedProject) {
    return [sourceProject
      ? projectRoot(sourceProject, `主工作区 · ${sourceProject.name}`)
      : taskRoot(input.thread, "任务文件")];
  }

  const primary = projectRoot(
    placedProject,
    `主工作区 · ${placedProject.name}`,
  );
  if (sameWorkspacePath(placedProject.root, input.thread.cwd)) {
    return [primary];
  }
  const additional = sourceProject
    ? projectRoot(sourceProject, `附加文件夹 · ${sourceProject.name}`)
    : taskRoot(
        input.thread,
        `附加文件夹 · ${input.thread.name ?? "原工作目录"}`,
      );
  return [primary, additional];
}

export function comparableWorkspacePath(value: string): string {
  let normalized = value.trim().replaceAll("\\", "/");
  if (normalized.toLowerCase().startsWith("//?/unc/")) {
    normalized = `//${normalized.slice(8)}`;
  } else if (normalized.startsWith("//?/")) {
    normalized = normalized.slice(4);
  }
  const unc = normalized.startsWith("//");
  const path = normalized.slice(unc ? 2 : 0).replace(/\/{2,}/g, "/");
  normalized = `${unc ? "//" : ""}${path}`;
  if (unc || /^[a-z]:\//i.test(normalized)) {
    normalized = normalized.toLowerCase();
  }
  const root = normalized === "/" || /^[a-z]:\/$/i.test(normalized);
  return root ? normalized : normalized.replace(/\/+$/, "");
}

function sameWorkspacePath(left: string, right: string): boolean {
  return comparableWorkspacePath(left) === comparableWorkspacePath(right);
}

function projectForTarget(
  target: PlacementTarget | null,
  projects: Record<string, ProjectResource>,
): ProjectResource | null {
  return target && target.type !== "temporary"
    ? projects[target.projectId] ?? null
    : null;
}

function taskRoot(
  thread: ConversationFileRootThread,
  label: string,
): FileRootDescriptor {
  return {
    key: `thread:${thread.id}`,
    kind: "taskWorkspace",
    label,
    target: { type: "threadWorkspace", threadId: thread.id },
    displayPath: thread.cwd,
  };
}

function projectRoot(
  project: ProjectResource,
  label: string,
): FileRootDescriptor {
  return {
    key: `project:${project.id}`,
    kind: "project",
    label,
    target: { type: "project", projectId: project.id },
    displayPath: project.root,
  };
}
