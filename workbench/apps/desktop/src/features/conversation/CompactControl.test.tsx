import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CompactControl } from "./CompactControl";

afterEach(cleanup);

describe("CompactControl", () => {
  it("enables manual compact only for a loaded idle thread", () => {
    const onCompact = vi.fn();
    const { rerender } = render(
      <CompactControl
        compacting={false}
        loaded={false}
        onCompact={onCompact}
        running={false}
      />,
    );
    expect(screen.getByRole("button", { name: "压缩上下文" })).toBeDisabled();

    rerender(
      <CompactControl
        compacting={false}
        loaded
        onCompact={onCompact}
        running
      />,
    );
    expect(screen.getByRole("button", { name: "压缩上下文" })).toBeDisabled();

    rerender(
      <CompactControl
        compacting={false}
        loaded
        onCompact={onCompact}
        running={false}
      />,
    );
    const button = screen.getByRole("button", { name: "压缩上下文" });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("title");
    expect(button.textContent).toBe("");
    fireEvent.mouseEnter(button);
    expect(screen.getByRole("tooltip")).toHaveTextContent("压缩上下文");
    fireEvent.click(button);
    expect(onCompact).toHaveBeenCalledTimes(1);
  });

  it("shows immediate compacting feedback and suppresses duplicate clicks", () => {
    const onCompact = vi.fn();
    render(
      <CompactControl compacting loaded onCompact={onCompact} running={false} />,
    );

    const status = screen.getByRole("status", { name: "正在压缩上下文" });
    expect(status).toBeVisible();
    const button = screen.getByRole("button", { name: "正在压缩上下文" });
    expect(button).toBeDisabled();
    fireEvent.mouseEnter(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(button);
    expect(onCompact).not.toHaveBeenCalled();
  });
});
