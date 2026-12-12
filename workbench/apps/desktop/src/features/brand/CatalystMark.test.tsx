import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CatalystMark } from "./CatalystMark";

afterEach(cleanup);

describe("CatalystMark", () => {
  it("renders the Workbench-owned silver Cata mark as decorative branding", () => {
    const { container } = render(<CatalystMark />);
    const mark = container.querySelector("[data-catalyst-mark]");

    expect(mark).toBeInTheDocument();
    expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(mark?.getAttribute("src")).toMatch(/^(?:data:image\/png|.*icon.*\.png)/);
  });
});
