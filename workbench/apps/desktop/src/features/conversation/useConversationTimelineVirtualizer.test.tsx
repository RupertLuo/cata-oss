import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VirtualizerOptions } from "@tanstack/react-virtual";
import type { ThreadResource } from "../../local-backend/contracts";
import { buildConversationTimelineRows } from "./conversation-timeline-view-model";
import { useConversationTimelineVirtualizer } from "./useConversationTimelineVirtualizer";

const captured = vi.hoisted(() => ({
  options: null as VirtualizerOptions<HTMLDivElement, HTMLDivElement> | null,
}));
vi.mock("@tanstack/react-virtual", () => ({
  measureElement: vi.fn(),
  useVirtualizer: (
    options: VirtualizerOptions<HTMLDivElement, HTMLDivElement>,
  ) => {
    captured.options = options;
    return {
      getVirtualItems: () => [],
      isAtEnd: () => false,
      containerRef: vi.fn(),
      measureElement: vi.fn(),
      scrollToIndex: vi.fn(),
    };
  },
}));
afterEach(cleanup);

function setup(scrollTop = 0) {
  const viewport = document.createElement("div");
  Object.defineProperty(viewport, "clientHeight", { value: 400 });
  viewport.scrollTop = scrollTop;
  const turns: ThreadResource["turns"] = [
    {
      id: "turn",
      state: "inProgress",
      items: [
        { id: "user", kind: "userMessage", state: "completed", text: "问题" },
        {
          id: "agent",
          kind: "agentMessage",
          state: "completed",
          text: "请确认",
        },
      ],
    },
  ];
  return {
    enabled: true,
    rows: buildConversationTimelineRows(turns),
    viewportRef: { current: viewport },
  };
}
function initialOffset() {
  const value = captured.options!.initialOffset;
  return typeof value === "function" ? value() : value;
}

describe("timeline question spacing", () => {
  it("uses the same reduced padding in virtual geometry and initial positioning without changing row keys or positions", () => {
    const props = setup();
    const view = renderHook(
      ({ trailingContent }) =>
        useConversationTimelineVirtualizer({ ...props, trailingContent }),
      { initialProps: { trailingContent: false } },
    );
    const before = view.result.current.virtualRows;
    expect(captured.options!.paddingEnd).toBe(56);
    expect(initialOffset()).toBe(132);
    view.rerender({ trailingContent: true });
    expect(captured.options!.paddingEnd).toBe(8);
    expect(initialOffset()).toBe(84);
    expect(view.result.current.virtualRows).toEqual(before);
    expect(captured.options!.anchorTo).toBe("end");
    view.rerender({ trailingContent: false });
    expect(captured.options!.paddingEnd).toBe(56);
    expect(initialOffset()).toBe(132);
  });
  it("preserves an existing reader offset when a question appears", () => {
    const props = setup(75);
    const view = renderHook(
      ({ trailingContent }) =>
        useConversationTimelineVirtualizer({ ...props, trailingContent }),
      { initialProps: { trailingContent: false } },
    );
    expect(initialOffset()).toBe(75);
    view.rerender({ trailingContent: true });
    expect(initialOffset()).toBe(75);
  });
});
