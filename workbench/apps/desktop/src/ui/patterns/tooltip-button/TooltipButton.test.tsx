import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TooltipButton } from "./TooltipButton";

afterEach(cleanup);

describe("TooltipButton", () => {
  it("keeps the accessible name without a native title", () => {
    render(
      <TooltipButton aria-label="设置" label="设置">
        <span aria-hidden="true">i</span>
      </TooltipButton>,
    );

    const button = screen.getByRole("button", { name: "设置" });
    expect(button).not.toHaveAttribute("title");
    expect(button).toHaveAttribute("data-catalyst-icon-button");
  });

  it("shows a zero-delay portaled tooltip on hover and focus", async () => {
    render(
      <TooltipButton aria-label="退出登录" label="退出登录" placement="bottom">
        <span aria-hidden="true">i</span>
      </TooltipButton>,
    );
    const button = screen.getByRole("button", { name: "退出登录" });

    fireEvent.mouseEnter(button);
    expect(screen.getByRole("tooltip")).toHaveTextContent("退出登录");
    expect(screen.getByTestId("tooltip-button-positioner")).toHaveAttribute(
      "data-side",
      "bottom",
    );
    fireEvent.mouseLeave(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.focus(button);
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveTextContent("退出登录");
    });
  });

  it("does not show or invoke a disabled tooltip action", () => {
    const onClick = vi.fn();
    render(
      <TooltipButton
        aria-label="已归档"
        disabled
        label="已归档"
        onClick={onClick}
      >
        <span aria-hidden="true">i</span>
      </TooltipButton>,
    );

    const button = screen.getByRole("button", { name: "已归档" });
    fireEvent.mouseEnter(button);
    fireEvent.click(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(onClick).not.toHaveBeenCalled();
  });
});
