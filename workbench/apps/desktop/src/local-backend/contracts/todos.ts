// Boundary: authenticated Local Backend todo resources.

export type TodoPriority = "low" | "medium" | "high";

export interface TodoItemResource {
  id: string;
  title: string;
  notes: string | null;
  completed: boolean;
  completedAt: string | null;
  project: string | null;
  tags: string[];
  parentTodoId: string | null;
  priority: TodoPriority;
  startAt: string | null;
  endAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TodoListResource {
  revision: number;
  items: TodoItemResource[];
}

export interface TodoListUpdateRequest {
  expectedRevision: number;
  items: TodoItemResource[];
}

export interface TodoAiCreateRequest {
  expectedRevision: number;
  text: string;
  imageDataUrl: string | null;
  now: string;
  timezone: string;
}
