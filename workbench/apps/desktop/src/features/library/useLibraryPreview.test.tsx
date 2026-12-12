import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DraftInsert,
  TransferStationItem,
} from "../../local-backend/transfer-station";
import { useLibraryPreview } from "./useLibraryPreview";

afterEach(cleanup);

const item: TransferStationItem = {
  id: "first",
  sourceKind: "rss",
  sourceKey: "rss:first",
  title: "First",
  createdAt: 1,
  updatedAt: 1,
  status: "ready",
  error: null,
  inReadlist: true,
  favoritedAt: null,
};
const quote: DraftInsert = { kind: "quote", title: "Quote", text: "Content" };

function deferred() {
  let resolve!: (value: DraftInsert) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<DraftInsert>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("library preview requests", () => {
  it("keeps the latest preview when an older request fails", async () => {
    const older = deferred();
    const newer = deferred();
    const second = { ...item, id: "second" };
    const resolve = vi
      .fn()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const failure = vi.fn();
    const { result } = renderHook(() =>
      useLibraryPreview([item, second], resolve, failure),
    );
    const trigger = document.createElement("button");
    act(() => {
      void result.current.openPreview(item, trigger);
    });
    act(() => {
      void result.current.openPreview(second, trigger);
    });
    await act(async () => newer.resolve(quote));
    expect(result.current.preview?.item.id).toBe("second");
    await act(async () => older.reject(new Error("late failure")));
    expect(result.current.preview?.item.id).toBe("second");
    expect(failure.mock.calls.every(([value]) => value === null)).toBe(true);
  });

  it("does not reopen a closed preview when loading completes", async () => {
    const pending = deferred();
    const resolve = vi.fn(() => pending.promise);
    const failure = vi.fn();
    const { result } = renderHook(() =>
      useLibraryPreview([item], resolve, failure),
    );
    const trigger = document.createElement("button");
    const focus = vi.spyOn(trigger, "focus");
    act(() => {
      void result.current.openPreview(item, trigger);
    });
    act(() => result.current.closePreview());
    expect(focus).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(quote));
    expect(result.current.preview).toBeNull();
    expect(result.current.previewLoading).toBeNull();
  });
});
