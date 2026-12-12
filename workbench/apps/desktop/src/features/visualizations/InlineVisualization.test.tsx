import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { InlineVisualization } from "./InlineVisualization";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps the guest height through repeated viewport exits while releasing each guest", async () => {
  let intersect: IntersectionObserverCallback;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const close = vi.fn(async () => {});
  let sequence = 0;
  const open = vi.fn(async () => ({
    id: String(++sequence),
    url: "about:blank",
    partition: "test",
  }));
  const previous = window.catalystDesktop;
  Object.defineProperty(window, "catalystDesktop", {
    configurable: true,
    value: {
      visualizations: { open, close, theme: async () => {} },
    },
  });
  try {
    const view = render(
      <InlineVisualization
        threadId="thread"
        ready
        reference={{
          version: 1,
          path: "chart.html",
          digest: "a".repeat(64),
          title: "Chart",
        }}
      />,
    );
    const visibility = async (visible: boolean) =>
      act(async () => {
        intersect(
          [{ isIntersecting: visible } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
    expect(screen.getByRole("status").style.height).toBe("400px");
    for (let cycle = 0; cycle < 3; cycle++) {
      await visibility(true);
      const guest = view.container.querySelector("webview")!;
      expect(guest).not.toBeNull();
      const event = new Event("ipc-message");
      Object.assign(event, {
        channel: "cata-visualization",
        args: [{ version: 1, kind: "resize", value: 612 }],
      });
      act(() => guest.dispatchEvent(event));
      expect((guest as HTMLElement).style.height).toBe("612px");
      await visibility(false);
      expect(view.container.querySelector("webview")).toBeNull();
      expect(screen.getByRole("status").style.height).toBe("612px");
      expect(close).toHaveBeenCalledWith(String(cycle + 1));
    }
    // Only an explicit close collapses the content; visibility alone never does.
    fireEvent.click(screen.getByRole("button", { name: "关闭图表" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "重新打开图表" })).not.toBeNull();
  } finally {
    Object.defineProperty(window, "catalystDesktop", {
      configurable: true,
      value: previous,
    });
  }
});
