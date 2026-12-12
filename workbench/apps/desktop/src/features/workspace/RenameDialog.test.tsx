import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppFailure } from "../../local-backend/app-failure";
import { RenameDialog } from "./RenameDialog";

afterEach(cleanup);

const failure: AppFailure = {
  status: null,
  code: "rename_failed",
  message: "The name could not be saved.",
  action: "Retry.",
  retryable: true,
  diagnostic: null,
};

function renderDialog(overrides: {
  onClose?: () => void;
  onConfirm?: (value: string) => Promise<unknown> | unknown;
} = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  const onConfirm = overrides.onConfirm ?? vi.fn();
  render(
    <RenameDialog
      failureContext="重命名失败"
      fieldLabel="名称"
      initialValue="原名称"
      onClose={onClose}
      onConfirm={onConfirm}
      title="重命名"
      toFailure={() => failure}
    />,
  );
  return { onClose, onConfirm };
}

describe("RenameDialog", () => {
  it("focuses the name, validates it, and closes after one successful submit", async () => {
    const { onClose, onConfirm } = renderDialog();
    const input = screen.getByRole("textbox", { name: "名称" });
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByRole("button", { name: "保存名称" })).toBeDisabled();

    fireEvent.change(input, { target: { value: "  新名称  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith("新名称"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft open after failure and allows retry", async () => {
    const onConfirm = vi.fn()
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce(undefined);
    const { onClose } = renderDialog({ onConfirm });
    const input = screen.getByRole("textbox", { name: "名称" });
    fireEvent.change(input, { target: { value: "新名称" } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));

    expect(await screen.findByRole("alert")).toHaveAttribute("data-error-code", "rename_failed");
    expect(input).toHaveValue("新名称");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
