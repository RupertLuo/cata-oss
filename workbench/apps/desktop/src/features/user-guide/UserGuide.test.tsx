// Renderer proof: optional onboarding, account-scoped preference and navigation-only actions.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UserGuide } from "./UserGuide";
import { guideTopics, type GuideDestination } from "./guide-topics";

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

function fixture(accountId = "alice", disabled = false, destinations: Partial<Record<GuideDestination, () => void>> = {}) {
  return <UserGuide accountId={accountId} welcome disabled={disabled} destinations={destinations}>
    {(welcome, open) => <>{welcome}<button onClick={() => open()}>使用指引</button><button onClick={() => open("feed")}>订阅帮助</button></>}
  </UserGuide>;
}

it("starts with a nonmodal welcome and preserves skipping across remounts for this account only", () => {
  const view = render(fixture());
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "暂时跳过" }));
  expect(screen.queryByRole("region", { name: "新用户入门" })).not.toBeInTheDocument();
  view.unmount();
  const next = render(fixture());
  expect(screen.queryByRole("region", { name: "新用户入门" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
  expect(screen.getByRole("dialog", { name: "使用指引" })).toBeVisible();
  next.rerender(fixture("bob"));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "新用户入门" })).toBeVisible();
});

it("opens the requested topic and only navigates after an explicit action", () => {
  const rss = vi.fn();
  render(fixture("alice", false, { rss }));
  fireEvent.click(screen.getByRole("button", { name: "订阅帮助" }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByRole("navigation", { name: "指引主题" })).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "订阅与推荐" })).toHaveAttribute("aria-current", "step");
  expect(rss).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "先浏览行业信息" }));
  expect(rss).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps every topic readable when its destination is unavailable or updates freeze navigation", () => {
  const navigate = vi.fn();
  const destinations = Object.fromEntries(guideTopics.map(topic => [topic.destination, navigate]));
  const view = render(fixture("alice", true, destinations));
  fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
  for (const topic of guideTopics) {
    fireEvent.click(screen.getByRole("button", { name: topic.label }));
    expect(screen.getByRole("heading", { name: topic.title })).toBeVisible();
    expect(screen.getByRole("button", { name: topic.action })).toBeDisabled();
  }
  expect(navigate).not.toHaveBeenCalled();
  view.rerender(fixture("alice", false));
  expect(screen.getByRole("button", { name: "打开设置" })).toBeDisabled();
  expect(screen.getByText("当前工作台暂未提供此功能，可以先阅读指引。")).toBeVisible();
});

it("still allows dismissing and reopening help when storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("unavailable"); });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("unavailable"); });
  render(fixture());
  fireEvent.click(screen.getByRole("button", { name: "暂时跳过" }));
  fireEvent.click(screen.getByRole("button", { name: "使用指引" }));
  fireEvent.click(screen.getByRole("button", { name: "我知道了" }));
  expect(screen.queryByRole("region", { name: "新用户入门" })).not.toBeInTheDocument();
});
