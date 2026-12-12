import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CatalystTabs } from "./CatalystTabs";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CatalystTabs", () => {
  it("moves focus with arrows and Home/End without activating until requested", async () => {
    const change = vi.fn();
    render(
      <CatalystTabs.Root onValueChange={change} value="first">
        <CatalystTabs.List aria-label="内容视图">
          <CatalystTabs.Tab value="first">第一项</CatalystTabs.Tab>
          <CatalystTabs.Tab disabled value="disabled">禁用项</CatalystTabs.Tab>
          <CatalystTabs.Tab value="last">最后一项</CatalystTabs.Tab>
        </CatalystTabs.List>
        <CatalystTabs.Panel value="first">第一项内容</CatalystTabs.Panel>
        <CatalystTabs.Panel value="last">最后一项内容</CatalystTabs.Panel>
      </CatalystTabs.Root>,
    );

    const first = screen.getByRole("tab", { name: "第一项" });
    const last = screen.getByRole("tab", { name: "最后一项" });
    await waitFor(() => expect(first).toHaveAttribute("tabindex", "0"));
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    await waitFor(() => expect(last).toHaveFocus());
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyDown(last, { key: "Enter" });
    expect(change).toHaveBeenCalledWith("last");
    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "End" });
    expect(last).toHaveFocus();
  });

  it("links the selected tab to its visible panel", () => {
    render(
      <CatalystTabs.Root onValueChange={() => undefined} value="details">
        <CatalystTabs.List aria-label="预览视图">
          <CatalystTabs.Tab value="summary">摘要</CatalystTabs.Tab>
          <CatalystTabs.Tab value="details">详情</CatalystTabs.Tab>
        </CatalystTabs.List>
        <CatalystTabs.Panel value="summary">摘要内容</CatalystTabs.Panel>
        <CatalystTabs.Panel value="details">详情内容</CatalystTabs.Panel>
      </CatalystTabs.Root>,
    );

    const tab = screen.getByRole("tab", { name: "详情" });
    const panel = screen.getByRole("tabpanel");
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(tab).toHaveAttribute("aria-controls", panel.id);
    expect(panel).toHaveAttribute("aria-labelledby", tab.id);
    expect(screen.queryByText("摘要内容")).not.toBeInTheDocument();
  });

  it("exposes the active tab geometry through the shared indicator", async () => {
    mockTabGeometry();

    function Example() {
      const [value, setValue] = useState("first");
      return (
        <CatalystTabs.Root onValueChange={setValue} value={value}>
          <CatalystTabs.List aria-label="内容视图">
            <CatalystTabs.Indicator className="test-pill" />
            <CatalystTabs.Tab value="first">第一项</CatalystTabs.Tab>
            <CatalystTabs.Tab value="second">第二项</CatalystTabs.Tab>
          </CatalystTabs.List>
        </CatalystTabs.Root>
      );
    }

    render(<Example />);

    const indicator = document.querySelector<HTMLElement>(".test-pill");
    expect(indicator).toHaveAttribute("data-catalyst-tabs-indicator");
    await waitFor(() => {
      expect(indicator).toHaveStyle({
        "--active-tab-left": "0px",
        "--active-tab-width": "80px",
      });
    });

    fireEvent.click(screen.getByRole("tab", { name: "第二项" }));
    await waitFor(() => {
      expect(indicator).toHaveStyle({
        "--active-tab-left": "80px",
        "--active-tab-width": "96px",
      });
    });
  });
});

function mockTabGeometry(): void {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.getAttribute("role") === "tab") {
        return this.textContent === "第一项" ? 80 : 96;
      }
      return this.getAttribute("role") === "tablist" ? 176 : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return ["tab", "tablist"].includes(this.getAttribute("role") ?? "")
        ? 28
        : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const role = this.getAttribute("role");
      const left = role === "tab" && this.textContent === "第二项" ? 80 : 0;
      const width = role === "tab"
        ? this.textContent === "第一项" ? 80 : 96
        : role === "tablist" ? 176 : 0;
      const height = ["tab", "tablist"].includes(role ?? "") ? 28 : 0;
      return {
        bottom: height,
        height,
        left,
        right: left + width,
        top: 0,
        width,
        x: left,
        y: 0,
        toJSON: () => ({}),
      };
    },
  );
}
