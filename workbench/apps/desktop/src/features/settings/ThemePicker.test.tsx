import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ThemePicker } from "./ThemePicker";

afterEach(cleanup);

describe("ThemePicker", () => {
  it("renders the Cata themes as one accessible radio group", () => {
    render(<ThemePicker onChange={vi.fn()} value="catalyst" />);

    expect(screen.getByRole("radiogroup", { name: "主题" })).toBeVisible();
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: /Cata 浅色/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Cata 深色/ })).not.toBeChecked();
  });

  it("reports the selected canonical theme", () => {
    const onChange = vi.fn();
    render(<ThemePicker onChange={onChange} value="catalyst" />);

    fireEvent.click(screen.getByRole("radio", { name: /Cata 深色/ }));

    expect(onChange).toHaveBeenCalledWith("catalyst-dark");
  });
});
