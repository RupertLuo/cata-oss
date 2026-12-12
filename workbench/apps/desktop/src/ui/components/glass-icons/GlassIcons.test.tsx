import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef, type ButtonHTMLAttributes } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GlassIcons } from "./GlassIcons";

afterEach(cleanup);

describe("GlassIcons", () => {
  it("preserves the selected layers and forwards standard button events", () => {
    const onClick = vi.fn();
    const onDrop = vi.fn();
    render(<GlassIcons items={[{
      icon: <span>图标</span>,
      color: "orange",
      label: "中转站",
      buttonProps: {
        onClick,
        onDrop,
        "data-testid": "station-glass",
      } as ButtonHTMLAttributes<HTMLButtonElement>,
    }]} />);

    const button = screen.getByTestId("station-glass");
    expect(button).toHaveAccessibleName("中转站");
    expect(button).not.toHaveClass("is-active");
    expect(button.style.fontSize).toBe("");
    expect(button.querySelector(".catalyst-glass-icon__front")).not.toBeNull();
    const back = button.querySelector<HTMLElement>(".catalyst-glass-icon__back");
    expect(back).not.toBeNull();
    expect(back).toHaveStyle({
      background: "linear-gradient(hsl(43, 90%, 50%), hsl(28, 90%, 50%))",
    });
    expect(button.querySelector(".catalyst-glass-icon__label"))
      .toHaveTextContent("中转站");

    fireEvent.click(button);
    fireEvent.drop(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it("keeps the generated label, class, and button type authoritative", () => {
    render(<GlassIcons items={[{
      icon: <span />,
      color: "#111",
      label: "可靠标签",
      customClass: "station-class",
      buttonProps: {
        "aria-label": "错误标签",
        type: "submit",
      } as never,
    }]} />);

    const button = screen.getByRole("button", { name: "可靠标签" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveClass("catalyst-glass-icon", "station-class");
  });

  it("supports compact neutral active presentation without exposing a visual label", () => {
    render(<GlassIcons
      items={[{
        active: true,
        color: "neutral",
        icon: <span>图标</span>,
        label: "中转站，1 个条目",
      }]}
      showLabels={false}
      size={44}
    />);

    const button = screen.getByRole("button", { name: "中转站，1 个条目" });
    expect(button).toHaveClass("is-active");
    expect(button).toHaveStyle({ fontSize: `${44 / 4.5}px` });
    expect(button.querySelector(".catalyst-glass-icon__label")).toBeNull();
    expect(
      button.querySelector<HTMLElement>(".catalyst-glass-icon__back")
        ?.getAttribute("style"),
    ).toContain(
      "linear-gradient(145deg, var(--cw-surface-subtle, #f7f7f6), var(--cw-surface-muted, #ececeb))",
    );
  });

  it("supports an opt-in semantic contrast treatment and button ref", () => {
    const ref = createRef<HTMLButtonElement>();
    render(<GlassIcons
      items={[{
        buttonProps: { ref },
        color: "contrast",
        icon: <span>图标</span>,
        label: "中转站",
      }]}
    />);

    const button = screen.getByRole("button", { name: "中转站" });
    expect(ref.current).toBe(button);
    expect(
      button.querySelector<HTMLElement>(".catalyst-glass-icon__back")
        ?.getAttribute("style"),
    ).toContain(
      "color-mix(in srgb, var(--cw-accent) 72%, var(--cw-surface))",
    );
    expect(
      button.querySelector<HTMLElement>(".catalyst-glass-icon__back")
        ?.getAttribute("style"),
    ).toContain(
      "color-mix(in srgb, var(--cw-accent) 84%, var(--cw-surface))",
    );
  });
});
