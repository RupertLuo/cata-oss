import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { FollowUpItem } from "./follow-up-queue";
import { FollowUpQueue } from "./FollowUpQueue";

function item(id: string, prompt: string, attachments = 0): FollowUpItem {
  return {
    id,
    draft: {
      prompt,
      skills: [],
      attachments: Array.from({ length: attachments }, (_, index) => ({
        name: `file-${index}.pdf`,
        path: `/tmp/file-${index}.pdf`,
        kind: "file" as const,
      })),
      reasoningEffort: "high",
      permissionMode: "auto",
    },
  };
}

describe("FollowUpQueue", () => {
  it("renders FIFO follow-ups with guide and delete actions", () => {
    const onGuide = vi.fn();
    const onDelete = vi.fn();
    render(
      <FollowUpQueue
        items={[item("one", "先改结论"), item("two", "再补数据")]}
        onDelete={onDelete}
        onGuide={onGuide}
      />,
    );

    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("先改结论");
    expect(rows[1]).toHaveTextContent("再补数据");
    fireEvent.click(screen.getByRole("button", { name: "引导：先改结论" }));
    expect(onGuide).toHaveBeenCalledWith("one");
    fireEvent.click(screen.getByRole("button", { name: "删除：再补数据" }));
    expect(onDelete).toHaveBeenCalledWith("two");
  });

  it("disables guide when the follow-up contains unsupported attachments", () => {
    render(
      <FollowUpQueue items={[item("one", "查看附件", 1)]} onDelete={vi.fn()} onGuide={vi.fn()} />,
    );

    expect(screen.getByRole("button", { name: "引导：查看附件" })).toBeDisabled();
    expect(screen.getByText("含附件或 Skill，将在下一轮执行")).toBeVisible();
  });
});
