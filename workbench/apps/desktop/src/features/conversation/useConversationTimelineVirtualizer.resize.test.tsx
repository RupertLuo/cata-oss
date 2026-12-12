import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildConversationTimelineRows } from "./conversation-timeline-view-model";
import { useConversationTimelineVirtualizer } from "./useConversationTimelineVirtualizer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "keeps the reader inside a long reply while an inline chart grows and shrinks (first measurement: %s)",
  async (firstMeasurement) => {
    const observers = new Set<{
      callback: ResizeObserverCallback;
      targets: Set<Element>;
    }>();
    class ControlledResizeObserver {
      targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) {
        observers.add(this);
      }
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        observers.delete(this);
      }
    }
    vi.stubGlobal("ResizeObserver", ControlledResizeObserver);
    const viewport = document.createElement("div");
    document.body.append(viewport);
    let replyHeight = firstMeasurement ? 240 : 2_400;
    const heightOf = (element: Element) =>
      element === viewport
        ? 560
        : (element as HTMLElement).dataset.kind === "segment"
          ? replyHeight
          : (element as HTMLElement).dataset.kind === "user"
            ? 120
            : (element as HTMLElement).dataset.kind === "footer"
              ? 96
              : Number.parseFloat((element as HTMLElement).style.height) || 0;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return heightOf(this);
      },
    );
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    Object.defineProperties(viewport, {
      clientHeight: { value: 560 },
      clientWidth: { value: 800 },
      scrollHeight: {
        get: () =>
          Number.parseFloat(
            (viewport.firstElementChild as HTMLElement)?.style.height,
          ) || 0,
      },
    });
    viewport.scrollTo = vi.fn(
      (options?: ScrollToOptions | number, y?: number) => {
        const top =
          typeof options === "number"
            ? (y ?? options)
            : (options?.top ?? viewport.scrollTop);
        viewport.scrollTop = Math.max(
          0,
          Math.min(top, viewport.scrollHeight - viewport.clientHeight),
        );
        fireEvent.scroll(viewport);
      },
    );
    const rows = buildConversationTimelineRows([
      {
        id: "turn",
        state: "completed",
        items: [
          {
            id: "user",
            kind: "userMessage",
            state: "completed",
            text: "Question",
          },
          {
            id: "reply",
            kind: "agentMessage",
            state: "completed",
            text: "Long final reply",
          },
        ],
      },
      ...Array.from({ length: 10 }, (_, index) => ({
        id: `later-${index}`,
        state: "completed" as const,
        items: [
          {
            id: `later-user-${index}`,
            kind: "userMessage" as const,
            state: "completed" as const,
            text: "Later question",
          },
        ],
      })),
    ]);
    function Harness() {
      const timeline = useConversationTimelineVirtualizer({
        enabled: true,
        rows,
        viewportRef: { current: viewport },
      });
      return (
        <div ref={timeline.containerRef}>
          {timeline.virtualRows.map((virtual) => (
            <div
              key={virtual.key}
              data-index={virtual.index}
              data-kind={rows[virtual.index].kind}
              ref={timeline.measureElement}
            />
          ))}
        </div>
      );
    }
    const notifySizes = async () => {
      await act(async () => {
        for (const observer of observers) {
          const entries = Array.from(
            observer.targets,
            (target) =>
              ({
                target,
                borderBoxSize: [
                  { inlineSize: 800, blockSize: heightOf(target) },
                ],
              }) as unknown as ResizeObserverEntry,
          );
          observer.callback(entries, observer as unknown as ResizeObserver);
        }
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      });
    };
    try {
      render(<Harness />, { container: viewport });
      await notifySizes();
      await act(async () => {
        viewport.scrollTop = 600;
        fireEvent.scroll(viewport);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      });
      expect(viewport.scrollTop).toBe(600);
      for (const height of [2_100, 2_580, 2_240, 2_400]) {
        replyHeight = height;
        await notifySizes();
        expect(viewport.scrollTop).toBe(600);
        expect(
          viewport.querySelector<HTMLElement>('[data-kind="segment"]')?.style
            .top,
        ).toBe("140px");
      }
    } finally {
      viewport.remove();
    }
  },
);
