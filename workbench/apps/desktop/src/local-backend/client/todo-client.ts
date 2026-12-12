import type {
  TodoAiCreateRequest,
  TodoItemResource,
  TodoListResource,
  TodoListUpdateRequest,
  TodoPriority,
} from "../contracts/todos";
import { LocalApiError } from "../local-api-error";
import type { LocalApiTransport } from "./local-api-transport";

export interface TodoClient {
  readTodos(): Promise<TodoListResource>;
  updateTodos(request: TodoListUpdateRequest, requestId: string): Promise<TodoListResource>;
  aiCreateTodos(request: TodoAiCreateRequest, requestId: string): Promise<TodoListResource>;
}

export function createTodoClient(transport: LocalApiTransport): TodoClient {
  return {
    readTodos: async () => decodeTodoList(await transport.request("/v1/todos")),
    updateTodos: async (body, requestId) => decodeTodoList(
      await transport.mutation("/v1/todos", "PUT", requestId, body),
    ),
    aiCreateTodos: async (body, requestId) => decodeTodoList(
      await transport.mutation("/v1/todos/ai-create", "POST", requestId, body),
    ),
  };
}

export function decodeTodoList(value: unknown): TodoListResource {
  const root = exactRecord(value, ["revision", "items"]);
  if (!root || !positiveInteger(root.revision) || !Array.isArray(root.items)) {
    throw LocalApiError.contract();
  }
  return { revision: root.revision, items: root.items.map(decodeTodoItem) };
}

function decodeTodoItem(value: unknown): TodoItemResource {
  const item = exactRecord(value, [
    "id", "title", "notes", "completed", "completedAt", "project", "tags", "parentTodoId", "priority", "startAt", "endAt", "dueAt",
    "allDay", "createdAt", "updatedAt",
  ]);
  if (
    !item
    || !text(item.id)
    || !text(item.title)
    || !(item.notes === null || typeof item.notes === "string")
    || typeof item.completed !== "boolean"
    || !nullableTimestamp(item.completedAt)
    || !(item.project === null || typeof item.project === "string")
    || !Array.isArray(item.tags)
    || item.tags.some((tag) => !text(tag))
    || !(item.parentTodoId === null || text(item.parentTodoId))
    || !priority(item.priority)
    || !nullableTimestamp(item.startAt)
    || !nullableTimestamp(item.endAt)
    || !nullableTimestamp(item.dueAt)
    || typeof item.allDay !== "boolean"
    || !timestamp(item.createdAt)
    || !timestamp(item.updatedAt)
  ) {
    throw LocalApiError.contract();
  }
  return item as unknown as TodoItemResource;
}

function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => key in record) ? record : null;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function priority(value: unknown): value is TodoPriority {
  return value === "low" || value === "medium" || value === "high";
}

function nullableTimestamp(value: unknown): value is string | null {
  return value === null || timestamp(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
