import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorkProcessSection } from "./WorkProcess";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("active WorkProcess", () => {
  it("keeps work history while waiting, then resumes the native turn clock after answering", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-14T00:00:00Z"));
    const props = {
      agentIsLatestEvent: true,
      items: [
        {
          id: "read",
          kind: "commandExecution" as const,
          state: "completed" as const,
        },
      ],
      showReasoning: true,
      startedAt: Date.now() - 5_000,
      turnState: "inProgress" as const,
    };
    const view = render(<WorkProcessSection {...props} waitingForUserInput />);
    expect(screen.getByRole("status")).toHaveTextContent("等待你回答");
    expect(view.container.querySelector("time")).toBeNull();
    expect(view.container.querySelector(".cx-shimmer")).toBeNull();
    expect(
      screen.getByRole("button", { name: /已完成 1 个操作/ }),
    ).toBeVisible();
    act(() => vi.advanceTimersByTime(60_000));
    expect(view.container.querySelector("time")).toBeNull();
    view.rerender(
      <WorkProcessSection {...props} waitingForUserInput={false} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("正在输出");
    expect(view.container.querySelector("time")).toHaveTextContent("1m 5s");
    act(() => vi.advanceTimersByTime(1_000));
    expect(view.container.querySelector("time")).toHaveTextContent("1m 6s");
    view.rerender(
      <WorkProcessSection
        {...props}
        turnState="completed"
        waitingForUserInput
      />,
    );
    expect(screen.queryByText("等待你回答")).toBeNull();
    expect(
      screen.getByRole("button", { name: /已完成 · 1 个操作/ }),
    ).toBeVisible();
  });
  it("presents the authoritative running stage", () => {
    render(
      <WorkProcessSection
        items={[
          {
            id: "command-running",
            kind: "commandExecution",
            state: "streaming",
          },
        ]}
        showReasoning
        turnState="inProgress"
      />,
    );

    expect(screen.getByRole("region", { name: "工作过程" })).toHaveClass(
      "cx-process",
    );
    expect(screen.getByRole("status")).toHaveTextContent("正在运行命令");
  });

  it("presents a completed process as a collapsed summary", () => {
    render(
      <WorkProcessSection
        items={[
          {
            id: "command-complete",
            kind: "commandExecution",
            state: "completed",
          },
        ]}
        showReasoning
        turnState="completed"
      />,
    );

    expect(
      screen.getByRole("button", { name: /已完成 · 1 个操作/ }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("presents failed work and exposes its failed event", () => {
    render(
      <WorkProcessSection
        items={[
          {
            id: "command-failed",
            kind: "commandExecution",
            state: "completed",
            activityStatus: "failed",
          },
        ]}
        showReasoning
        turnState="failed"
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /处理失败 · 1 个操作/ }),
    );
    expect(screen.getByText("失败")).toBeVisible();
    expect(screen.getByText(/命令执行失败/)).toBeVisible();
  });
});
