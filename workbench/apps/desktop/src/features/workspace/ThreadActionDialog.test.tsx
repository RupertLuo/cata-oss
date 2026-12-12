import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ThreadActionDialog } from "./ThreadActionDialog";

afterEach(cleanup);

describe("ThreadActionDialog", () => {
  it("confirms archive and returns focus after Escape", async () => {
    const cancel = vi.fn();
    const confirm = vi.fn();
    render(
      <ThreadActionDialog
        action="archive"
        label="研究报告"
        onCancel={cancel}
        onConfirm={confirm}
      />,
    );

    const dialog = screen.getByRole("alertdialog", { name: "归档 研究报告" });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "确认归档" })).toHaveFocus();
    });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("warns that rollback changes history but not local files", () => {
    const confirm = vi.fn();
    render(
      <ThreadActionDialog
        action="rollback"
        label="研究报告"
        onCancel={vi.fn()}
        onConfirm={confirm}
      />,
    );

    expect(screen.getByText(/不会撤销本地文件修改/)).toBeVisible();
    expect(screen.getByText(/原生回滚接口已弃用/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "回滚上一轮" }));
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("passes the remembered confirmation preference explicitly", () => {
    const confirm = vi.fn();
    render(
      <ThreadActionDialog
        action="archive"
        label="研究报告"
        onCancel={vi.fn()}
        onConfirm={confirm}
      />,
    );

    const remember = screen.getByRole("checkbox", { name: /以后不再询问/ });
    expect(remember).toHaveAttribute("data-catalyst-checkbox");
    fireEvent.click(remember);
    fireEvent.click(screen.getByRole("button", { name: "确认归档" }));

    expect(confirm).toHaveBeenCalledWith(true);
  });

  it("keeps the background inert and restores the opening control after closing", async () => {
    const opener = document.createElement("button");
    opener.textContent = "打开确认框";
    document.body.append(opener);
    opener.focus();
    const cancel = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      return open ? (
        <ThreadActionDialog
          action="pin"
          label="研究报告"
          onCancel={() => {
            cancel();
            setOpen(false);
          }}
          onConfirm={vi.fn()}
        />
      ) : null;
    }
    render(<Harness />);

    const confirmButton = screen.getByRole("button", { name: "确认置顶" });
    await waitFor(() => expect(confirmButton).toHaveFocus());
    expect(opener).toHaveAttribute("aria-hidden", "true");

    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(cancel).toHaveBeenCalledOnce();
    await waitFor(() => expect(opener).toHaveFocus());
    opener.remove();
  });
});
