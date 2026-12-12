import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadResource } from "../../local-backend/contracts";
import { ConversationTimeline } from "./ConversationTimeline";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("opens a long virtualized process at its first row, restores collapse focus, and leaves subsequent history updates in place", async () => {
  const viewport = document.createElement("div");
  document.body.append(viewport);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this === viewport) return 560;
      if (this.dataset.rowKey?.startsWith("user:")) return 120;
      if (this.dataset.rowKey?.startsWith("segment:")) return 240;
      if (this.dataset.rowKey?.startsWith("footer:")) return 96;
      return 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  Object.defineProperties(viewport, {
    clientHeight: { value: 560 },
    clientWidth: { value: 800 },
    scrollHeight: {
      get: () =>
        Number.parseFloat(
          viewport.querySelector<HTMLElement>(".conversation-virtual-content")
            ?.style.height ?? "0",
        ),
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
  const thread: ThreadResource = {
    id: "process-navigation",
    name: null,
    preview: "",
    ephemeral: false,
    modelProvider: "catalyst",
    cwd: "",
    turns: [
      {
        id: "long-turn",
        state: "completed",
        items: [
          {
            id: "user",
            kind: "userMessage",
            state: "completed",
            text: "检查资料",
          },
          ...Array.from({ length: 620 }, (_, index) => ({
            id: `tool-${index}`,
            kind: "commandExecution" as const,
            state: "completed" as const,
            command: `inspect ${index}`,
          })),
          {
            id: "final",
            kind: "agentMessage",
            state: "completed",
            text: "检查已完成",
          },
        ],
      },
    ],
  };
  const props = {
    interactions: [],
    onRespond: vi.fn(),
    surface: "main" as const,
    thread,
    viewportRef: { current: viewport },
  };
  const view = render(<ConversationTimeline {...props} />, {
    container: viewport,
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: /查看执行过程/ }));
    await waitFor(() => {
      const start = viewport.querySelector<HTMLButtonElement>(
        '[data-process-position="start"]',
      );
      expect(start).toHaveFocus();
      expect(
        start?.closest<HTMLElement>(".conversation-timeline-row")?.dataset
          .index,
      ).toBe("1");
      expect(viewport.scrollTop).toBe(140);
    });
    expect(
      viewport.querySelectorAll(".conversation-timeline-row").length,
    ).toBeLessThan(15);
    expect(screen.queryByText("检查已完成")).not.toBeInTheDocument();

    const externalInput = document.createElement("input");
    document.body.append(externalInput);
    externalInput.focus();
    view.rerender(
      <ConversationTimeline
        {...props}
        thread={{
          ...thread,
          turns: [
            ...thread.turns,
            {
              id: "new-turn",
              state: "inProgress",
              items: [
                {
                  id: "new-user",
                  kind: "userMessage",
                  state: "completed",
                  text: "后续任务",
                },
              ],
            },
          ],
        }}
      />,
    );
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(viewport.scrollTop).toBe(140);
    expect(externalInput).toHaveFocus();
    externalInput.remove();

    fireEvent.click(
      viewport.querySelector<HTMLButtonElement>(
        '[data-process-position="start"]',
      )!,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /查看执行过程/ }),
      ).toHaveFocus();
      expect(screen.getByText("检查已完成")).toBeVisible();
    });
    expect(
      viewport.querySelector('[data-process-position="start"]'),
    ).toBeNull();
  } finally {
    view.unmount();
    viewport.remove();
  }
});
