import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystButton } from "./CatalystButton";
import { CatalystIconButton } from "./CatalystIconButton";

afterEach(cleanup);

describe("Cata actions", () => {
  it("forwards a button ref and preserves variant and caller classes", () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <CatalystButton className="caller-class" ref={ref} variant="primary">
        保存
      </CatalystButton>,
    );

    const button = screen.getByRole("button", { name: "保存" });
    expect(ref.current).toBe(button);
    expect(button).toHaveAttribute("data-catalyst-button");
    expect(button).toHaveAttribute("data-variant", "primary");
    expect(button).toHaveClass("primary-button", "caller-class");
  });

  it("does not invoke a disabled action", () => {
    const onClick = vi.fn();
    render(
      <CatalystButton disabled onClick={onClick} variant="secondary">
        已停用
      </CatalystButton>,
    );

    const button = screen.getByRole("button", { name: "已停用" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("gives icon actions a required accessible name", () => {
    render(
      <CatalystIconButton aria-label="关闭">
        <span aria-hidden="true">×</span>
      </CatalystIconButton>,
    );

    const button = screen.getByRole("button", { name: "关闭" });
    expect(button).toHaveAttribute("data-catalyst-icon-button");
    expect(button).toHaveAttribute("data-variant", "icon");
  });
});
