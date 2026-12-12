import { useCallback, useEffect, useRef, useState } from "react";
import type {
  TodoAiCreateRequest,
  TodoItemResource,
  TodoListResource,
  TodoListUpdateRequest,
} from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { recordFailure } from "../../platform/error-diagnostics";

export interface TodoCommands {
  readTodos(): Promise<TodoListResource>;
  updateTodos(request: TodoListUpdateRequest): Promise<TodoListResource>;
  aiCreateTodos(request: TodoAiCreateRequest): Promise<TodoListResource>;
}

// One queue and revision projection serve manual edits and AI-created tasks.
export function useTodoResource(
  commands: TodoCommands,
  onOpenCountChange: (count: number) => void,
  active = true,
) {
  const resourceRef = useRef<TodoListResource | null>(null);
  const mutationTailRef = useRef<Promise<void>>(Promise.resolve());
  const [resource, setResource] = useState<TodoListResource | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const acceptResource = useCallback(
    (next: TodoListResource) => {
      resourceRef.current = next;
      setResource(next);
      onOpenCountChange(next.items.filter((item) => !item.completed).length);
      return next;
    },
    [onOpenCountChange],
  );

  const refresh = useCallback(async (background = false) => {
    // An unrequested reread must not replace a list the user can still use.
    const keepCurrent = background && resourceRef.current !== null;
    try {
      if (!keepCurrent) setFailure(null);
      acceptResource(await commands.readTodos());
      if (keepCurrent) setFailure(null);
    } catch (error) {
      recordFailure("todos.read", error);
      if (!keepCurrent) setFailure("待办暂时无法加载，请重试。");
    }
  }, [acceptResource, commands]);

  const enqueueMutation = useCallback(<T>(operation: () => Promise<T>) => {
    const queued = mutationTailRef.current.then(operation, operation);
    mutationTailRef.current = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }, []);

  // A kept-alive host rereads on every activation; queueing keeps this read
  // from landing after a newer mutation result.
  useEffect(() => {
    if (active) void enqueueMutation(() => refresh(true));
  }, [active, enqueueMutation, refresh]);

  const persist = useCallback(
    (change: (items: TodoItemResource[]) => TodoItemResource[]) => {
      const run = async () => {
        const current = resourceRef.current;
        if (!current) return null;
        try {
          setFailure(null);
          return acceptResource(
            await commands.updateTodos({
              expectedRevision: current.revision,
              items: change(current.items),
            }),
          );
        } catch (error) {
          recordFailure("todos.update", error);
          if (
            error instanceof LocalApiError &&
            error.code === "todo_revision_conflict"
          ) {
            await refresh();
          }
          setFailure("待办没有保存成功，请重试。");
          return null;
        }
      };
      return enqueueMutation(run);
    },
    [acceptResource, commands, enqueueMutation, refresh],
  );

  return {
    resource,
    resourceRef,
    failure,
    setFailure,
    acceptResource,
    refresh,
    enqueueMutation,
    persist,
  };
}
