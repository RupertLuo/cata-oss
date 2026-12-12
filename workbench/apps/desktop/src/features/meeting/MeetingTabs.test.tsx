import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MeetingTabs } from "./MeetingTabs";

afterEach(cleanup);

describe("MeetingTabs", () => {
  it("exposes only the approved live and minutes products with keyboard navigation", () => {
    const onTabChange = vi.fn();
    render(
      <MeetingTabs activeTab="live" onTabChange={onTabChange}>
        <div>当前会议内容</div>
      </MeetingTabs>,
    );

    expect(screen.getByRole("banner", { name: "会议导航" }))
      .toHaveClass("product-titlebar", "meeting-titlebar");
    const tablist = screen.getByRole("tablist", { name: "会议功能" });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs.map((tab) => tab.textContent)).toEqual(["现场会议", "会议纪要"]);

    fireEvent.keyDown(screen.getByRole("tab", { name: "现场会议" }), { key: "End" });
    expect(onTabChange).toHaveBeenCalledWith("minutes");
  });
});
