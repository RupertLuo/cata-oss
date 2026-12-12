import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { CatalystPopover } from "./CatalystPopover";

afterEach(cleanup);

describe("CatalystPopover", () => {
  it("is labelled, non-modal, dismissible, and restores trigger focus", async () => {
    render(
      <>
        <CatalystPopover.Root>
          <CatalystPopover.Trigger>查看状态</CatalystPopover.Trigger>
          <CatalystPopover.Portal>
            <CatalystPopover.Positioner>
              <CatalystPopover.Popup>
                <CatalystPopover.Title>同步状态</CatalystPopover.Title>
                <CatalystPopover.Description>最近一次同步成功</CatalystPopover.Description>
              </CatalystPopover.Popup>
            </CatalystPopover.Positioner>
          </CatalystPopover.Portal>
        </CatalystPopover.Root>
        <button type="button">背景操作</button>
      </>,
    );

    const trigger = screen.getByRole("button", { name: "查看状态" });
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "同步状态" })).toBeVisible();
    });
    expect(screen.getByRole("button", { name: "背景操作" })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole("region"), { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});
