import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CatalystTooltip } from "./CatalystTooltip";

describe("CatalystTooltip", () => {
  afterEach(cleanup);

  it("connects a focused trigger to a portaled tooltip", async () => {
    render(
      <CatalystTooltip.Root>
        <CatalystTooltip.Trigger delay={0}>设置</CatalystTooltip.Trigger>
        <CatalystTooltip.Portal>
          <CatalystTooltip.Positioner side="top">
            <CatalystTooltip.Popup>打开设置</CatalystTooltip.Popup>
          </CatalystTooltip.Positioner>
        </CatalystTooltip.Portal>
      </CatalystTooltip.Root>,
    );

    fireEvent.focus(screen.getByRole("button", { name: "设置" }));

    await waitFor(() => {
      expect(screen.getByRole("tooltip", { name: "打开设置" })).toBeVisible();
    });
    expect(screen.getByRole("tooltip")).toHaveAttribute("data-catalyst-tooltip-popup");
  });
});
