import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystSelect } from "./CatalystSelect";

afterEach(cleanup);

const options = [
  { value: "a", label: "甲选项" },
  { value: "b", label: "乙选项" },
  { value: "c", label: "禁用选项", disabled: true },
] as const;

describe("CatalystSelect", () => {
  it("selects a finite option and returns focus to the trigger", async () => {
    const onValueChange = vi.fn();
    render(
      <CatalystSelect
        ariaLabel="测试选择"
        onValueChange={onValueChange}
        options={options}
        value="a"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "测试选择" });
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole("option", { name: "乙选项" }));
    fireEvent.click(screen.getByRole("option", { name: "乙选项" }));

    expect(onValueChange).toHaveBeenCalledWith("b");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("supports Home, End, Escape, and disabled options", async () => {
    const onValueChange = vi.fn();
    render(
      <CatalystSelect
        ariaLabel="测试选择"
        onValueChange={onValueChange}
        options={options}
        value="b"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "测试选择" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Home" });
    fireEvent.keyDown(document.activeElement ?? screen.getByRole("listbox"), { key: "Enter" });
    expect(onValueChange).toHaveBeenLastCalledWith("a");

    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "End" });
    fireEvent.keyDown(document.activeElement ?? screen.getByRole("listbox"), { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("does not open while disabled", () => {
    render(
      <CatalystSelect
        ariaLabel="测试选择"
        disabled
        onValueChange={vi.fn()}
        options={options}
        value="a"
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "测试选择" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
