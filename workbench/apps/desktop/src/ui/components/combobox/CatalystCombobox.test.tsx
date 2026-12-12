import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystCombobox } from "./CatalystCombobox";

afterEach(cleanup);

const options = [
  { value: "alpha", label: "甲公众号", searchText: "jia alpha" },
  { value: "beta", label: "乙公众号", searchText: "yi beta" },
  { value: "disabled", label: "停用公众号", disabled: true },
] as const;

describe("CatalystCombobox", () => {
  it("filters supplied options, selects by keyboard, and restores trigger focus", async () => {
    const onValueChange = vi.fn();
    render(
      <CatalystCombobox
        ariaLabel="按公众号筛选"
        emptyText="没有匹配公众号"
        onValueChange={onValueChange}
        options={options}
        value={null}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "按公众号筛选" });
    fireEvent.click(trigger);
    const search = screen.getByRole("searchbox", { name: "搜索按公众号筛选" });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: "beta" } });
    expect(screen.queryByRole("option", { name: "甲公众号" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "乙公众号" })).toBeVisible();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onValueChange).toHaveBeenCalledWith("beta");
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("shows an empty state, closes with Escape, and never chooses disabled items", async () => {
    const onValueChange = vi.fn();
    render(
      <CatalystCombobox
        ariaLabel="按公众号筛选"
        emptyText="没有匹配公众号"
        onValueChange={onValueChange}
        options={options}
        value="alpha"
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "按公众号筛选" });
    fireEvent.click(trigger);
    const search = screen.getByRole("searchbox", { name: "搜索按公众号筛选" });
    fireEvent.change(search, { target: { value: "missing" } });
    await waitFor(() => expect(screen.getByText("没有匹配公众号")).toBeVisible());
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());

    fireEvent.click(trigger);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "停用" } });
    fireEvent.click(screen.getByRole("option", { name: "停用公众号" }));
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("keeps the label in the text column for unselected options", () => {
    render(
      <CatalystCombobox
        ariaLabel="按公众号筛选"
        emptyText="没有匹配公众号"
        onValueChange={vi.fn()}
        options={options}
        value="alpha"
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "按公众号筛选" }));
    const unselected = screen.getByRole("option", { name: "乙公众号" });

    expect(unselected.firstElementChild).toHaveClass("catalyst-ui-combobox-indicator");
    expect(unselected.lastElementChild).toHaveTextContent("乙公众号");
  });

  it("supports an inline externally-filtered result list with keyboard selection", () => {
    const onValueChange = vi.fn();
    const matches = [
      { id: "guide", label: "docs/guide.md" },
      { id: "readme", label: "README.md" },
    ];
    render(
      <CatalystCombobox.Root
        filter={null}
        inline
        itemToStringLabel={(item) => item.label}
        items={matches}
        onValueChange={onValueChange}
        open
      >
        <CatalystCombobox.Input aria-label="搜索项目文件" />
        <CatalystCombobox.List aria-label="文件搜索结果">
          {(item: (typeof matches)[number]) => (
            <CatalystCombobox.Item key={item.id} value={item}>
              {item.label}
            </CatalystCombobox.Item>
          )}
        </CatalystCombobox.List>
      </CatalystCombobox.Root>,
    );

    const input = screen.getByRole("combobox", { name: "搜索项目文件" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: "docs/guide.md" }))
      .toHaveAttribute("data-highlighted");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith(
      matches[0],
      expect.objectContaining({ reason: "item-press" }),
    );
  });
});
