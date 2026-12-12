import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { useTransferStationComposerFeedback } from "./useTransferStationComposerFeedback";

describe("useTransferStationComposerFeedback", () => {
  it("associates, clears, dismisses, and removes item-specific errors", () => {
    const { result, rerender } = renderHook(
      ({ ids }) => useTransferStationComposerFeedback(ids),
      { initialProps: { ids: ["item-1", "item-2"] } },
    );

    act(() => result.current.report("item-1", "这个文件已在当前对话中。"));
    expect(result.current.errors).toEqual({
      "item-1": "这个文件已在当前对话中。",
    });

    act(() => result.current.report("item-1", null));
    expect(result.current.errors["item-1"]).toBeUndefined();

    act(() => result.current.report("item-2", "请重新拖入。"));
    act(() => result.current.dismiss("item-2"));
    expect(result.current.errors).toEqual({});

    act(() => result.current.report("item-1", "旧目标错误"));
    rerender({ ids: ["item-2"] });
    expect(result.current.errors).toEqual({});
  });

  it("does not rerun cleanup when the same item IDs arrive in a new order", () => {
    const { result, rerender } = renderHook(
      ({ ids }) => useTransferStationComposerFeedback(ids),
      { initialProps: { ids: ["item-2", "item-1"] } },
    );
    act(() => result.current.report("item-1", "保留"));

    rerender({ ids: ["item-1", "item-2"] });

    expect(result.current.errors["item-1"]).toBe("保留");
  });
});
