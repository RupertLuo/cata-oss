// Core UI regression: structured evidence links, plain-text rendering and card heat sizing.
// Synthetic fixture; does not prove live analysis or real source accuracy.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FeedDetail } from "./FeedDetail";
import { FeedCard } from "./FeedCard";
import { sampleEvent } from "./home-feed.test-fixtures";
afterEach(cleanup);

it("renders analysis sections with traceable evidence and returns focus to the caller", () => {
  const onBack = vi.fn();
  const event = sampleEvent();
  render(<FeedDetail event={event} saved={false} busy={false} onBack={onBack} onSave={vi.fn()} onTodo={vi.fn()} onResearch={vi.fn()} />);
  expect(screen.getByRole("heading", { name: "来源中的事实" })).toBeVisible();
  expect(screen.getByRole("heading", { name: "不同来源的分歧" })).toBeVisible();
  expect(screen.getAllByRole("link", { name: "来源 1：产业观察（样例）" })[0]).toHaveAttribute("href", "#home-source-0");
  expect(screen.getByRole("button", { name: "返回推荐" })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole("region", { name: "事件详情" }), { key: "Escape" });
  expect(onBack).toHaveBeenCalledOnce();
});

it("treats model prose as plain text and respects heat independent of featured position", () => {
  const event = sampleEvent();
  if (!event.analysis) throw new Error("fixture requires analysis");
  event.analysis.summary = "<img src=x onerror=alert(1)>";
  event.analysis.implications = [];
  event.heat = 30;
  const { container } = render(<FeedCard event={event} featured={false} saved={false} saving={false} onOpen={vi.fn()} onSave={vi.fn()} />);
  expect(container.querySelector("article")).toHaveClass("is-small");
  expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
  expect(container.querySelectorAll("img")).toHaveLength(0);
  expect(container.querySelector("[onerror]")).toBeNull();
});

it("tries each source image before using a solid background without substitute artwork", () => {
  const event=sampleEvent();event.sources[0].imageUrl="https://news.example/cover.jpg";event.sources[1].imageUrl="https://media.example/article.jpg";
  const {container}=render(<FeedCard event={event} featured={false} saved={false} saving={false} onOpen={vi.fn()} onSave={vi.fn()} />);
  expect(container.querySelector("img")).toHaveAttribute("src","https://news.example/cover.jpg");
  expect(container.querySelector("img")).toHaveAttribute("referrerpolicy","no-referrer");
  fireEvent.error(container.querySelector("img")!);
  expect(container.querySelector("img")).toHaveAttribute("src","https://media.example/article.jpg");
  fireEvent.error(container.querySelector("img")!);
  expect(container.querySelector("img")).toBeNull();
  const background = container.querySelector<HTMLElement>(".home-source-background");
  expect(background?.style.backgroundColor).toBeTruthy();
  expect(background).toBeEmptyDOMElement();
  expect(screen.queryByRole("group", { name: "原文配图轮播" })).toBeNull();
  expect(container.querySelector(".home-event-credit")).toBeNull();
});

it("rotates original photos without opening the card and pauses on interaction", async () => {
  vi.useFakeTimers();
  const event=sampleEvent();event.sources[0].imageUrl="https://news.example/one.jpg";event.sources[1].imageUrl="https://news.example/two.jpg";
  const onOpen=vi.fn();
  const {container}=render(<FeedCard event={event} featured saved={false} saving={false} onOpen={onOpen} onSave={vi.fn()} />);
  const {act}=await import("@testing-library/react");
  act(()=>vi.advanceTimersByTime(8000));
  expect(container.querySelector("img")).toHaveAttribute("src","https://news.example/two.jpg");
  fireEvent.mouseEnter(container.querySelector("article")!);
  act(()=>vi.advanceTimersByTime(16000));
  expect(container.querySelector("img")).toHaveAttribute("src","https://news.example/two.jpg");
  fireEvent.click(screen.getByRole("button",{name:"上一张配图"}));
  expect(container.querySelector("img")).toHaveAttribute("src","https://news.example/one.jpg");
  expect(onOpen).not.toHaveBeenCalled();
  expect(container.querySelector("button button")).toBeNull();
  fireEvent.mouseLeave(container.querySelector("article")!);
  act(()=>vi.advanceTimersByTime(16000));
  expect(container.querySelector("img")).toHaveAttribute("src","https://news.example/one.jpg");
  vi.useRealTimers();
});

it("keeps source material usable without inventing analysis progress or empty sections", () => {
  const event = { ...sampleEvent(), analysis: null, summary: "已取得的来源摘要" };
  const onResearch = vi.fn(), onTodo = vi.fn(), onSave = vi.fn();
  render(<FeedDetail event={event} saved={false} busy={false} onBack={vi.fn()} onSave={onSave} onTodo={onTodo} onResearch={onResearch} />);
  expect(screen.getByText("已取得的来源摘要")).toBeVisible();
  expect(screen.getByRole("heading", { name: /相关报道/ })).toBeVisible();
  expect(screen.queryByText(/生成中|硅基流动|Qwen|API 分析/)).toBeNull();
  expect(screen.queryByRole("heading", { name: "这件事意味着什么" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "还需要验证什么" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "继续研究" }));
  fireEvent.click(screen.getByRole("button", { name: "加入待办" }));
  fireEvent.click(screen.getByRole("button", { name: "收藏集合" }));
  expect(onResearch).toHaveBeenCalledOnce(); expect(onTodo).toHaveBeenCalledOnce(); expect(onSave).toHaveBeenCalledOnce();
});
