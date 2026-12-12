// Boundary: PPT Pro Renderer file-ownership regressions; proves overflow and unmount cleanup.

import { StrictMode, type PropsWithChildren } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  mergePptProFileSelection,
  usePptProFileOwnership,
} from "./usePptProFileOwnership";

describe("PPT Pro file ownership", () => {
  it("separates the 33rd unique handle without rejecting an already-owned duplicate", () => {
    const current = Array.from({ length: 31 }, (_, index) => file(index));
    const duplicate = current[0];
    const next = file(31);
    const overflow = file(32);

    const merged = mergePptProFileSelection(
      current,
      [duplicate, next, overflow],
      32,
    );

    expect(merged.accepted).toHaveLength(32);
    expect(merged.accepted.at(-1)).toEqual(next);
    expect(merged.rejected).toEqual([overflow]);
  });

  it("releases only handles still owned by the UI when the workflow unmounts", async () => {
    const releaseFile = vi.fn(async () => undefined);
    const { result, unmount } = renderHook(() => usePptProFileOwnership(releaseFile));
    result.current.track([file(1), file(2), file(3)]);
    result.current.transfer([file(2).id]);
    result.current.release([file(1).id]);

    await waitFor(() => expect(releaseFile).toHaveBeenCalledWith(file(1).id));
    unmount();
    await waitFor(() => expect(releaseFile).toHaveBeenCalledWith(file(3).id));
    expect(releaseFile).not.toHaveBeenCalledWith(file(2).id);
    expect(releaseFile).toHaveBeenCalledTimes(2);
  });

  it("immediately releases a handle that arrives after the workflow unmounts", async () => {
    const releaseFile = vi.fn(async () => undefined);
    const { result, unmount } = renderHook(() => usePptProFileOwnership(releaseFile));
    unmount();

    result.current.track([file(4)]);

    await waitFor(() => expect(releaseFile).toHaveBeenCalledWith(file(4).id));
  });

  it("keeps handles selected after the StrictMode effect replay", async () => {
    const releaseFile = vi.fn(async () => undefined);
    const wrapper = ({ children }: PropsWithChildren) => (
      <StrictMode>{children}</StrictMode>
    );
    const { result, unmount } = renderHook(
      () => usePptProFileOwnership(releaseFile),
      { wrapper },
    );

    result.current.track([file(5)]);
    await Promise.resolve();
    expect(releaseFile).not.toHaveBeenCalled();

    unmount();
    await waitFor(() => expect(releaseFile).toHaveBeenCalledWith(file(5).id));
    expect(releaseFile).toHaveBeenCalledTimes(1);
  });
});

function file(index: number) {
  const digest = index.toString(16).padStart(64, "0");
  return { id: `file-${digest}` };
}
