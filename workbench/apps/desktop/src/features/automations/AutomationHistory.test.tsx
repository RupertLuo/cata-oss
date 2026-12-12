import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AutomationRun } from "../../local-backend/contracts";
import { AutomationHistory } from "./AutomationHistory";

afterEach(cleanup);

const run: AutomationRun = {
  id: `run_${"a".repeat(32)}`,
  automationId: `automation_${"b".repeat(32)}`,
  definitionRevision: 1,
  attempt: 1,
  state: "completed",
  scheduledForMs: 1,
  threadId: null,
  turnId: null,
  errorCode: null,
  createdAtMs: 1,
  updatedAtMs: 1,
  completedAtMs: 1,
};

describe("AutomationHistory", () => {
  it("keeps uncertain results distinct and opens the original conversation for failed execution", () => {
    const onOpenThread = vi.fn();
    const { rerender } = render(<AutomationHistory
      busy={false} hasMore={false} onCancel={vi.fn()} onLoadMore={vi.fn()}
      onOpenThread={onOpenThread} runs={[{ ...run, state: "reconcileRequired", completedAtMs: null }]}
    />);
    expect(screen.getByText("需核验")).toBeInTheDocument();
    expect(screen.getByText("结果尚未确认，正在查询原运行状态，不会自动重新执行。")).toBeInTheDocument();
    rerender(<AutomationHistory
      busy={false} hasMore={false} onCancel={vi.fn()} onLoadMore={vi.fn()}
      onOpenThread={onOpenThread} runs={[{ ...run, state: "failed", threadId: "original-thread", turnId: "original-turn" }]}
    />);
    expect(screen.getByText("需处理")).toBeInTheDocument();
    expect(screen.getByText("本次运行已开始，可能已有部分结果。请打开原对话核验后处理。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开原对话" }));
    expect(onOpenThread).toHaveBeenCalledWith("original-thread");
  });

  it("keeps the scroll viewport separate from the positioned total-height content", () => {
    const { container } = render(<AutomationHistory
      busy={false}
      hasMore={false}
      onCancel={vi.fn()}
      onLoadMore={vi.fn()}
      onOpenThread={vi.fn()}
      runs={[run]}
    />);

    const viewport = container.querySelector(".automation-history-viewport");
    const content = screen.getByRole("list");
    const row = screen.getByRole("listitem");
    expect(viewport).not.toBeNull();
    expect(content).toHaveClass("automation-history-content");
    expect(content.parentElement).toBe(viewport);
    expect(content).toHaveStyle({ height: "76px" });
    expect(row.parentElement).toBe(content);
    expect(row).toHaveStyle({ position: "absolute", transform: "translateY(0px)" });

    const css = readFileSync(resolve(
      process.cwd(),
      "src/features/automations/automations.css",
    ), "utf8");
    expect(css).toMatch(/\.automation-history-viewport\s*\{[^}]*max-height:\s*420px;[^}]*overflow:\s*auto;/s);
    expect(css).toMatch(/\.automation-history-content\s*\{[^}]*position:\s*relative;/s);
  });
});
