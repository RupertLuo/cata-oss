import { describe, expect, it, vi } from "vitest";

import { draggedThreadId, THREAD_DRAG_TYPE } from "./group-dnd";

describe("draggedThreadId", () => {
  it("reads the shared conversation drag payload", () => {
    const getData = vi.fn(() => "thread-1");
    expect(draggedThreadId({ dataTransfer: { getData } as unknown as DataTransfer }))
      .toBe("thread-1");
    expect(getData).toHaveBeenCalledWith(THREAD_DRAG_TYPE);
  });
});
