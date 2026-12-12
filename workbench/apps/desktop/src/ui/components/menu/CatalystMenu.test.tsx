import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useNativeSurfaceOccluded } from "../../overlay/native-surface-occlusion";
import { CatalystContextMenu } from "./CatalystContextMenu";
import { CatalystMenu } from "./CatalystMenu";

afterEach(cleanup);

describe("CatalystMenu", () => {
  it("owns keyboard navigation, typeahead, dismissal, and focus return", async () => {
    const choose = vi.fn();
    render(
      <>
        <CatalystMenu.Root>
          <CatalystMenu.Trigger aria-label="打开操作">操作</CatalystMenu.Trigger>
          <CatalystMenu.Portal>
            <CatalystMenu.Positioner>
              <CatalystMenu.Popup aria-label="操作">
                <CatalystMenu.Item onClick={() => choose("alpha")}>甲操作</CatalystMenu.Item>
                <CatalystMenu.Item disabled>禁用项</CatalystMenu.Item>
                <CatalystMenu.Item onClick={() => choose("beta")}>乙操作</CatalystMenu.Item>
              </CatalystMenu.Popup>
            </CatalystMenu.Positioner>
          </CatalystMenu.Portal>
        </CatalystMenu.Root>
        <button type="button">背景操作</button>
      </>,
    );

    const trigger = screen.getByRole("button", { name: "打开操作" });
    fireEvent.click(trigger);
    expect(screen.getByRole("button", { name: "背景操作" })).not.toHaveAttribute("data-base-ui-inert");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    expect(screen.getByRole("menuitem", { name: "乙操作" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "甲操作" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "乙" });
    expect(screen.getByRole("menuitem", { name: "乙操作" })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(choose).not.toHaveBeenCalled();
  });

  it("dismisses on outside press without making the page inert", () => {
    render(
      <CatalystMenu.Root defaultOpen>
        <CatalystMenu.Trigger>操作</CatalystMenu.Trigger>
        <CatalystMenu.Portal>
          <CatalystMenu.Positioner>
            <CatalystMenu.Popup aria-label="操作">
              <CatalystMenu.Item>甲操作</CatalystMenu.Item>
            </CatalystMenu.Popup>
          </CatalystMenu.Positioner>
        </CatalystMenu.Portal>
        <button type="button">背景操作</button>
      </CatalystMenu.Root>,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "背景操作" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("owns radio checked state, keyboard selection, and close-on-click", async () => {
    function RadioMenu() {
      const [value, setValue] = useState("alpha");
      return (
        <>
          <CatalystMenu.Root>
            <CatalystMenu.Trigger>选择模式</CatalystMenu.Trigger>
            <CatalystMenu.Portal>
              <CatalystMenu.Positioner>
                <CatalystMenu.Popup aria-label="模式">
                  <CatalystMenu.RadioGroup onValueChange={setValue} value={value}>
                    <CatalystMenu.RadioItem closeOnClick value="alpha">
                      甲模式
                    </CatalystMenu.RadioItem>
                    <CatalystMenu.RadioItem closeOnClick value="beta">
                      乙模式
                    </CatalystMenu.RadioItem>
                  </CatalystMenu.RadioGroup>
                </CatalystMenu.Popup>
              </CatalystMenu.Positioner>
            </CatalystMenu.Portal>
          </CatalystMenu.Root>
          <output aria-label="当前模式">{value}</output>
        </>
      );
    }
    render(<RadioMenu />);

    const trigger = screen.getByRole("button", { name: "选择模式" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitemradio", { name: "甲模式" }))
      .toHaveAttribute("data-checked");
    expect(screen.getByRole("menuitemradio", { name: "乙模式" }))
      .toHaveAttribute("data-unchecked");

    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    const beta = screen.getByRole("menuitemradio", { name: "乙模式" });
    expect(beta).toHaveFocus();
    fireEvent.keyDown(beta, { key: "Enter" });

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.getByRole("status", { name: "当前模式" })).toHaveTextContent("beta");
    expect(trigger).toHaveFocus();
  });
});

describe("CatalystContextMenu", () => {
  it("opens at a genuine secondary-click trigger and invokes a command", () => {
    const choose = vi.fn();
    render(
      <CatalystContextMenu.Root>
        <CatalystContextMenu.Trigger aria-label="消息">消息</CatalystContextMenu.Trigger>
        <CatalystContextMenu.Portal>
          <CatalystContextMenu.Positioner>
            <CatalystContextMenu.Popup aria-label="消息操作">
              <CatalystContextMenu.Item onClick={choose}>复制</CatalystContextMenu.Item>
            </CatalystContextMenu.Popup>
          </CatalystContextMenu.Positioner>
        </CatalystContextMenu.Portal>
      </CatalystContextMenu.Root>,
    );

    fireEvent.contextMenu(screen.getByLabelText("消息"), { clientX: 24, clientY: 36 });
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    expect(choose).toHaveBeenCalledOnce();
  });

  it("registers native surface occlusion when a menu popup overlaps a native surface", async () => {
    function SurfaceProbe() {
      const occluded = useNativeSurfaceOccluded();
      return (
        <>
          <div data-catalyst-native-surface="true" data-testid="native-surface" />
          <output aria-label="原生视图状态">{occluded ? "occluded" : "visible"}</output>
        </>
      );
    }

    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-catalyst-native-surface")) {
        return DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 600 });
      }
      if (this.hasAttribute("data-catalyst-menu-popup")) {
        return DOMRect.fromRect({ x: 520, y: 120, width: 180, height: 200 });
      }
      return originalRect.call(this);
    });

    try {
      render(
        <>
          <SurfaceProbe />
          <CatalystMenu.Root defaultOpen>
            <CatalystMenu.Trigger>操作</CatalystMenu.Trigger>
            <CatalystMenu.Portal>
              <CatalystMenu.Positioner>
                <CatalystMenu.Popup aria-label="文件操作">
                  <CatalystMenu.Item>打开</CatalystMenu.Item>
                </CatalystMenu.Popup>
              </CatalystMenu.Positioner>
            </CatalystMenu.Portal>
          </CatalystMenu.Root>
        </>,
      );

      await waitFor(() =>
        expect(screen.getByRole("status", { name: "原生视图状态" })).toHaveTextContent("occluded"),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
