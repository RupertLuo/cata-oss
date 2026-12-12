import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DockedPanelLayout,
  DockedPanelMain,
  DockedSidePanel,
} from "./DockedPanel";

afterEach(cleanup);

describe("DockedPanel", () => {
  it("keeps main content and an open side panel as layout siblings", () => {
    render(
      <DockedPanelLayout aria-label="工作区">
        <DockedPanelMain>主内容</DockedPanelMain>
        <DockedSidePanel
          aria-label="侧边预览"
          defaultWidth={360}
          maxWidth={520}
          minWidth={280}
          open
        >
          预览
        </DockedSidePanel>
      </DockedPanelLayout>,
    );

    const layout = screen.getByLabelText("工作区");
    const main = screen.getByText("主内容");
    const panel = screen.getByRole("complementary", { name: "侧边预览" });
    expect(main.parentElement).toBe(layout);
    expect(panel.parentElement).toBe(layout);
    expect(panel).toHaveStyle({ "--catalyst-docked-panel-width": "360px" });
  });

  it("clamps pointer resizing and retains the width across content changes", () => {
    const onWidthChange = vi.fn();
    const { rerender } = render(
      <DockedPanelLayout>
        <DockedPanelMain>主内容</DockedPanelMain>
        <DockedSidePanel
          aria-label="侧边预览"
          defaultWidth={360}
          maxWidth={500}
          minWidth={300}
          onWidthChange={onWidthChange}
          open
        >
          第一份预览
        </DockedSidePanel>
      </DockedPanelLayout>,
    );

    const resize = screen.getByRole("separator", { name: "调整侧边预览宽度" });
    fireEvent.pointerDown(resize, { clientX: 640, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 400, pointerId: 1 });
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "500px",
    });
    expect(onWidthChange).toHaveBeenLastCalledWith(500);
    fireEvent.pointerMove(window, { clientX: 900, pointerId: 1 });
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "300px",
    });
    fireEvent.pointerUp(window, { pointerId: 1 });

    rerender(
      <DockedPanelLayout>
        <DockedPanelMain>主内容</DockedPanelMain>
        <DockedSidePanel
          aria-label="侧边预览"
          defaultWidth={360}
          maxWidth={500}
          minWidth={300}
          onWidthChange={onWidthChange}
          open
        >
          第二份预览
        </DockedSidePanel>
      </DockedPanelLayout>,
    );
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "300px",
    });
  });

  it("re-clamps and persists width when responsive bounds shrink", () => {
    const onWidthChange = vi.fn();
    const view = render(
      <DockedSidePanel
        defaultWidth={480}
        maxWidth={520}
        minWidth={300}
        onWidthChange={onWidthChange}
        open
      >
        panel
      </DockedSidePanel>,
    );

    view.rerender(
      <DockedSidePanel
        defaultWidth={480}
        maxWidth={380}
        minWidth={300}
        onWidthChange={onWidthChange}
        open
      >
        panel
      </DockedSidePanel>,
    );

    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "380px",
    });
    expect(onWidthChange).toHaveBeenLastCalledWith(380);
  });

  it("supports keyboard resizing on the separator", () => {
    const onWidthChange = vi.fn();
    render(
      <DockedPanelLayout>
        <DockedPanelMain>主内容</DockedPanelMain>
        <DockedSidePanel
          aria-label="侧边预览"
          defaultWidth={360}
          maxWidth={500}
          minWidth={300}
          onWidthChange={onWidthChange}
          open
        >
          预览
        </DockedSidePanel>
      </DockedPanelLayout>,
    );

    const resize = screen.getByRole("separator", { name: "调整侧边预览宽度" });
    fireEvent.keyDown(resize, { key: "ArrowLeft" });
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "376px",
    });
    fireEvent.keyDown(resize, { key: "Home" });
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "300px",
    });
    fireEvent.keyDown(resize, { key: "End" });
    expect(screen.getByRole("complementary")).toHaveStyle({
      "--catalyst-docked-panel-width": "500px",
    });
    expect(onWidthChange).toHaveBeenLastCalledWith(500);
  });

  it("removes the closed panel from layout and accessibility trees", () => {
    render(
      <DockedPanelLayout>
        <DockedPanelMain>主内容</DockedPanelMain>
        <DockedSidePanel
          aria-label="侧边预览"
          defaultWidth={360}
          maxWidth={500}
          minWidth={300}
          open={false}
        >
          预览
        </DockedSidePanel>
      </DockedPanelLayout>,
    );

    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
    expect(screen.getByText("主内容")).toBeVisible();
  });
});
