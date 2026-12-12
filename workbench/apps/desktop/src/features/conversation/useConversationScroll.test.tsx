import { useLayoutEffect } from "react";

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  useConversationScroll,
  type ConversationVirtualScrollController,
} from "./useConversationScroll";

function Harness({
  revision,
  scrollKey,
  virtualController,
}: {
  revision: number;
  scrollKey?: string;
  virtualController?: ConversationVirtualScrollController;
}) {
  const {
    bottomAnchorRef, isAtBottom, scrollToBottom, virtualScrollControllerRef, viewportRef,
  } =
    useConversationScroll(scrollKey);
  useLayoutEffect(() => {
    virtualScrollControllerRef.current = virtualController ?? null;
    return () => {
      virtualScrollControllerRef.current = null;
    };
  }, [virtualController, virtualScrollControllerRef]);
  return (
    <div data-revision={revision}>
      <div data-testid="viewport" ref={viewportRef}>
        <div ref={bottomAnchorRef} />
      </div>
      <output>{isAtBottom ? "bottom" : "reading"}</output>
      <button onClick={() => scrollToBottom("smooth")} type="button">
        latest
      </button>
    </div>
  );
}

describe("useConversationScroll", () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    scrollIntoView.mockReset();
    Element.prototype.scrollIntoView = scrollIntoView;
  });

  afterEach(cleanup);

  it("leaves conversation content growth to the timeline virtualizer", () => {
    const { rerender } = render(<Harness revision={1} />);
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "auto",
      block: "end",
    });

    rerender(<Harness revision={2} />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("does not pull the reader away from older messages and supports jumping back", () => {
    const { rerender } = render(<Harness revision={1} />);
    const viewport = screen.getByTestId("viewport");
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 1200 },
      scrollTop: { configurable: true, value: 100, writable: true },
    });

    act(() => fireEvent.scroll(viewport));
    expect(screen.getByText("reading")).toBeVisible();
    rerender(<Harness revision={2} />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "latest" }));
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "smooth",
      block: "end",
    });
  });

  it("restores each conversation's saved scroll position after switching", () => {
    const { rerender } = render(
      <Harness revision={1} scrollKey="thread-a" />,
    );
    const viewport = screen.getByTestId("viewport");
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 1200 },
      scrollTop: { configurable: true, value: 320, writable: true },
    });

    act(() => fireEvent.scroll(viewport));
    rerender(<Harness revision={1} scrollKey="thread-b" />);
    expect(scrollIntoView).toHaveBeenLastCalledWith({
      behavior: "auto",
      block: "end",
    });

    viewport.scrollTop = 40;
    act(() => fireEvent.scroll(viewport));
    rerender(<Harness revision={1} scrollKey="thread-a" />);

    expect(viewport.scrollTop).toBe(320);
  });

  it("routes explicit jumps through the timeline virtualizer", () => {
    const virtualController: ConversationVirtualScrollController = {
      scrollToBottom: vi.fn(),
      scrollToOffset: vi.fn(),
    };
    render(<Harness revision={1} virtualController={virtualController} />);
    scrollIntoView.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "latest" }));

    expect(virtualController.scrollToBottom).toHaveBeenCalledWith("smooth");
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
