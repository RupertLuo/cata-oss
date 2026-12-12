import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useModalOverlayPresent } from "../../overlay/modal-overlay-presence";
import { CatalystDrawer } from "./CatalystDrawer";

afterEach(cleanup);

function OverlayState() {
  const present = useModalOverlayPresent();
  return <output>{present ? "overlay-present" : "overlay-absent"}</output>;
}

function ControlledDrawer({ onOpenChange = vi.fn() }: {
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button data-testid="outside" type="button">外部操作</button>
      <OverlayState />
      <CatalystDrawer.Root
        onOpenChange={(nextOpen) => {
          onOpenChange(nextOpen);
          setOpen(nextOpen);
        }}
        open={open}
      >
        <CatalystDrawer.Portal>
          <CatalystDrawer.Backdrop />
          <CatalystDrawer.Viewport>
            <CatalystDrawer.Popup>
              <CatalystDrawer.Content>
                <CatalystDrawer.Title>测试抽屉</CatalystDrawer.Title>
                <CatalystDrawer.Description>测试抽屉说明</CatalystDrawer.Description>
                <button type="button">抽屉操作</button>
              </CatalystDrawer.Content>
            </CatalystDrawer.Popup>
          </CatalystDrawer.Viewport>
        </CatalystDrawer.Portal>
      </CatalystDrawer.Root>
    </>
  );
}

describe("CatalystDrawer", () => {
  it("is an accessible rightward modal and contains focus", async () => {
    render(<ControlledDrawer />);

    const drawer = screen.getByRole("dialog", { name: "测试抽屉" });
    const outside = screen.getByTestId("outside");
    await waitFor(() => expect(drawer).toHaveFocus());
    expect(drawer).toHaveAccessibleDescription("测试抽屉说明");
    expect(drawer).toHaveAttribute("data-swipe-direction", "right");
    expect(screen.getByText("overlay-present")).toBeVisible();
    expect(outside.parentElement).toHaveAttribute("data-base-ui-inert");
    expect(outside.parentElement).toHaveAttribute("aria-hidden", "true");
  });

  it("dismisses on Escape, ignores outside pointers, and reports controlled close", async () => {
    const onOpenChange = vi.fn();
    render(<ControlledDrawer onOpenChange={onOpenChange} />);
    const drawer = screen.getByRole("dialog", { name: "测试抽屉" });
    await waitFor(() => expect(screen.getByText("overlay-present")).toBeVisible());

    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "测试抽屉" })).not.toBeInTheDocument();
      expect(screen.getByText("overlay-absent")).toBeVisible();
    });
  });
});
