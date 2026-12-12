import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { MeetingController } from "../../state/meeting";
import { createWorkbenchStore } from "../../state/workbench-store";
import { useMeetingBinding } from "./binding";

describe("useMeetingBinding", () => {
  it("subscribes only to the meeting slice", () => {
    const store = createWorkbenchStore();
    const commands = {} as MeetingController;
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useMeetingBinding(store, commands);
    });

    act(() => store.setState((s) => ({ automation: { ...s.automation, refreshing: true } })));
    expect(renderCount).toBe(1);

    act(() => store.setState((state) => ({
      meeting: { ...state.meeting, query: "strategy" },
    })));
    expect(renderCount).toBe(2);
    expect(result.current.state.query).toBe("strategy");
    expect(result.current.actions).toBe(commands);
  });
});
