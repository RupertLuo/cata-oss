export const THREAD_DRAG_TYPE = "application/x-catalyst-conversation-thread";

export function draggedThreadId(event: Pick<DragEvent, "dataTransfer">): string {
  return event.dataTransfer?.getData(THREAD_DRAG_TYPE) ?? "";
}
