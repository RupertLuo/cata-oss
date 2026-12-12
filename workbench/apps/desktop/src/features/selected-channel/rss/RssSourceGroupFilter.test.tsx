import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RssSourceGroupFilter } from "./RssSourceGroupFilter";

afterEach(cleanup);

describe("RssSourceGroupFilter", () => {
  it("renders an accessible three-option region segment without a visible label", () => {
    const onChange = vi.fn();
    render(
      <RssSourceGroupFilter
        available={new Set(["CHINA"])}
        onChange={onChange}
        value={null}
      />,
    );

    expect(screen.getByRole("group", { name: "信息区域" })).toBeVisible();
    expect(screen.queryByText("区域")).toBeNull();
    expect(screen.getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "中国" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "海外" })).toBeDisabled();
    for (const button of screen.getAllByRole("button")) {
      expect(button).toHaveAttribute("type", "button");
    }

    fireEvent.click(screen.getByRole("button", { name: "中国" }));
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    expect(onChange.mock.calls).toEqual([["CHINA"], [null]]);
  });
});
