import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystAlertDialog } from "./CatalystAlertDialog";
import { CatalystDialog } from "./CatalystDialog";

afterEach(cleanup);

describe("CatalystDialog", () => {
  it("is modal, refuses outside pointer dismissal, and reports Escape", async () => {
    const onOpenChange = vi.fn();
    render(
      <CatalystDialog.Root onOpenChange={onOpenChange} open>
        <CatalystDialog.Portal>
          <CatalystDialog.Viewport data-testid="viewport">
            <CatalystDialog.Popup>
              <CatalystDialog.Title>测试对话框</CatalystDialog.Title>
              <CatalystDialog.Description>测试说明</CatalystDialog.Description>
              <button type="button">确定</button>
            </CatalystDialog.Popup>
          </CatalystDialog.Viewport>
        </CatalystDialog.Portal>
      </CatalystDialog.Root>,
    );

    const dialog = screen.getByRole("dialog", { name: "测试对话框" });
    await waitFor(() => expect(screen.getByRole("button", { name: "确定" })).toHaveFocus());
    expect(dialog).toHaveAccessibleDescription("测试说明");
    expect(dialog).toHaveAttribute("data-catalyst-dialog-popup");
    expect(screen.getByTestId("viewport")).toHaveAttribute("data-catalyst-dialog-viewport");

    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("uses alertdialog semantics and never dismisses on an outside pointer", () => {
    const onOpenChange = vi.fn();
    render(
      <CatalystAlertDialog.Root onOpenChange={onOpenChange} open>
        <CatalystAlertDialog.Portal>
          <CatalystAlertDialog.Viewport data-testid="alert-viewport">
            <CatalystAlertDialog.Popup>
              <CatalystAlertDialog.Title>危险操作</CatalystAlertDialog.Title>
              <button type="button">确认</button>
            </CatalystAlertDialog.Popup>
          </CatalystAlertDialog.Viewport>
        </CatalystAlertDialog.Portal>
      </CatalystAlertDialog.Root>,
    );

    const alertDialog = screen.getByRole("alertdialog", { name: "危险操作" });
    expect(alertDialog).toBeVisible();
    expect(alertDialog).toHaveAttribute("data-catalyst-dialog-popup");
    expect(screen.getByTestId("alert-viewport")).toHaveAttribute(
      "data-catalyst-dialog-viewport",
    );
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
