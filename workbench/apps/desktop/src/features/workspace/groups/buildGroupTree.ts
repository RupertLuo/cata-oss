import type { ConversationGroupNode, PlacementResource, TaskResource } from "../../../local-backend/contracts";

export interface FlatConversationGroup {
  task: TaskResource;
  threadIds: string[];
}

export interface ConversationGroupProjection {
  groups: FlatConversationGroup[];
  ungroupedThreadIds: string[];
}

export function buildGroupTree(input: {
  projectId: string;
  tasks: TaskResource[];
  placements: Record<string, PlacementResource>;
  threadOrder: string[];
}): ConversationGroupProjection {
  const tasks = input.tasks.filter(
    (task) => task.projectId === input.projectId && task.archivedAt === null,
  );
  const taskMap = new Map(tasks.map((task) => [task.id, task]));
  const visitation = new Map<string, "visiting" | "visited">();
  const cycleIds = new Set<string>();
  const stack: string[] = [];

  const visit = (taskId: string): void => {
    const state = visitation.get(taskId);
    if (state === "visited") return;
    if (state === "visiting") {
      const cycleStart = stack.lastIndexOf(taskId);
      for (const id of stack.slice(cycleStart)) cycleIds.add(id);
      return;
    }

    visitation.set(taskId, "visiting");
    stack.push(taskId);
    const parentId = taskMap.get(taskId)?.parentTaskId;
    if (parentId && parentId !== taskId && taskMap.has(parentId)) visit(parentId);
    if (parentId === taskId) cycleIds.add(taskId);
    stack.pop();
    visitation.set(taskId, "visited");
  };

  for (const task of tasks) visit(task.id);

  const nodes = new Map<string, ConversationGroupNode>(
    tasks.map((task) => [task.id, { task, children: [], threadIds: [] }]),
  );
  const roots: ConversationGroupNode[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id)!;
    const parent = task.parentTaskId ? nodes.get(task.parentTaskId) : undefined;
    if (!parent || cycleIds.has(task.id)) roots.push(node);
    else parent.children.push(node);
  }

  const ungroupedThreadIds: string[] = [];
  for (const threadId of input.threadOrder) {
    const target = input.placements[threadId]?.target;
    if (target?.type === "task" && target.projectId === input.projectId) {
      const node = nodes.get(target.taskId);
      if (node) node.threadIds.push(threadId);
      else ungroupedThreadIds.push(threadId);
    } else if (target?.type === "projectRoot" && target.projectId === input.projectId) {
      ungroupedThreadIds.push(threadId);
    }
  }

  const groups: FlatConversationGroup[] = [];
  const flattened = new Set<string>();
  const flatten = (node: ConversationGroupNode) => {
    if (flattened.has(node.task.id)) return;
    flattened.add(node.task.id);
    groups.push({ task: node.task, threadIds: node.threadIds });
    for (const child of node.children) flatten(child);
  };
  for (const root of roots) flatten(root);
  for (const task of tasks) {
    const node = nodes.get(task.id);
    if (node) flatten(node);
  }

  return { groups, ungroupedThreadIds };
}
