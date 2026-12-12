// Boundary: Renderer tests for the active flat Runtime tool presentation.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToolCard } from "./ToolActivity";

afterEach(cleanup);

describe("active ToolActivity", () => {
  it("presents running and completed tool status through the cx owner", () => {
    const view = render(
      <ToolCard
        item={{
          id: "command-running",
          kind: "commandExecution",
          state: "streaming",
          command: "pnpm test",
        }}
      />,
    );

    expect(screen.getByLabelText("状态：进行中")).toBeVisible();
    expect(document.querySelector(".cx-tool")).toHaveAttribute(
      "data-status",
      "inProgress",
    );

    view.rerender(
      <ToolCard
        item={{
          id: "command-complete",
          kind: "commandExecution",
          state: "completed",
          command: "pnpm test",
          output: "42 tests passed",
        }}
      />,
    );
    expect(screen.getByLabelText("状态：已完成")).toBeVisible();
    expect(document.querySelector(".cx-tool")).toHaveAttribute(
      "data-status",
      "completed",
    );
  });

  it("keeps failed output and errors in its expandable tool details", () => {
    render(
      <ToolCard
        item={{
          id: "command-failed",
          kind: "commandExecution",
          state: "completed",
          activityStatus: "failed",
          command: "pnpm test",
          output: "one\0 failure",
          errorMessage: "Command failed",
        }}
      />,
    );

    const trigger = screen.getByRole("button", { name: /命令执行/ });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("one failure")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("工具执行未完成。");
    expect(screen.queryByText("Command failed")).not.toBeInTheDocument();
    expect(screen.queryByText("查看技术信息")).not.toBeInTheDocument();
  });

  it("keeps secrets, paths, and URLs out of displayed and copied tool errors", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(
      <ToolCard
        item={{
          id: "command-private-failure",
          kind: "commandExecution",
          state: "completed",
          activityStatus: "failed",
          errorMessage: "token=synthetic-secret https://private.example /Users/customer/private.db",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /命令执行/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("工具执行未完成。");
    expect(screen.queryByText(/token=/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/synthetic-secret/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/private\.example/u)).not.toBeInTheDocument();
    expect(screen.queryByText(/Users\/customer/u)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("请先查看本轮后续回复");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0][0]).toContain("错误代码：tool_execution_failed");
    expect(writeText.mock.calls[0][0]).not.toMatch(/synthetic-secret|private\.example|Users\/customer/u);
  });

  it("keeps an automatically retried tool error as a status", () => {
    render(<ToolCard item={{
      id: "tool-retrying",
      kind: "commandExecution",
      state: "streaming",
      errorMessage: "private upstream failure",
      willRetry: true,
    }} />);
    fireEvent.click(screen.getByRole("button", { name: /命令执行/ }));
    expect(screen.getByRole("status")).toHaveTextContent("正在重试");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "复制问题详情" })).not.toBeInTheDocument();
  });

  it("keeps collaboration routing details while hiding model internals", () => {
    render(
      <ToolCard
        item={{
          id: "collab-1",
          kind: "collabAgentToolCall",
          state: "completed",
          activityStatus: "completed",
          toolName: "spawnAgent",
          inputSummary: "Execute a bounded research task",
          details: [
            { label: "Sender", value: "thread-parent" },
            { label: "Receivers", value: "thread-child" },
            { label: "Model", value: "openai/gpt-5.6-sol" },
            { label: "Reasoning effort", value: "xhigh" },
            { label: "Agent thread-child", value: "completed · done" },
          ],
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("thread-parent")).toBeInTheDocument();
    expect(screen.getByText("thread-child")).toBeInTheDocument();
    expect(screen.getByText("completed · done")).toBeInTheDocument();
    expect(screen.queryByText("openai/gpt-5.6-sol")).not.toBeInTheDocument();
    expect(screen.queryByText("xhigh")).not.toBeInTheDocument();
  });
});
