import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HistoryRerunDialog } from "./HistoryRerunDialog";

describe("HistoryRerunDialog", () => {
  afterEach(cleanup);

  it("edits exact text, validates blank input, and submits with Ctrl+Enter", async () => {
    const onSubmit = vi.fn();
    render(
      <HistoryRerunDialog
        initialPrompt={"first line\nsecond line"}
        mode="edit"
        onCancel={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    const textbox = screen.getByRole("textbox", { name: "消息内容" });
    await waitFor(() => expect(textbox).toHaveFocus());
    expect(textbox).toHaveValue("first line\nsecond line");
    fireEvent.change(textbox, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "创建副本并执行" })).toBeDisabled();
    fireEvent.change(textbox, { target: { value: "edited" } });
    fireEvent.keyDown(textbox, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledWith("edited");
  });

  it("confirms an unchanged rerun and cancels with Escape", async () => {
    const onCancel = vi.fn();
    const onSubmit = vi.fn();
    render(
      <HistoryRerunDialog
        initialPrompt="unchanged"
        mode="rerun"
        onCancel={onCancel}
        onSubmit={onSubmit}
      />,
    );

    expect(screen.getByText("将在新对话中从此处继续，原对话不会改变")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "确认重新执行" }));
    expect(onSubmit).toHaveBeenCalledWith("unchanged");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("exposes its title and description through dialog semantics", () => {
    render(
      <HistoryRerunDialog
        initialPrompt="unchanged"
        mode="rerun"
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByRole("dialog", { name: "从此处重新执行" })).toHaveAccessibleDescription(
      "将在新对话中从此处继续，原对话不会改变",
    );
  });
});
