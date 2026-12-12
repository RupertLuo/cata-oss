import type { RefObject } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import { RssArticleList } from "./RssArticleList";

interface ObserverRecord {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
}

let observerRecords: ObserverRecord[] = [];

beforeEach(() => {
  observerRecords = [];
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const article: RssArticleResource = {
  articleId: "rss-1",
  sourceId: "source-a",
  sourceName: "来源甲",
  category: "宏观",
  originalUrl: "https://news.example/1",
  title: "行业标题",
  author: null,
  publishedAtMs: null,
  firstSeenAtMs: 1_700_000_000_000,
};

describe("RssArticleList", () => {
  it("uses the RSS viewport and preloads one page once near the bottom", async () => {
    const pending = deferred<void>();
    const onLoadMore = vi.fn(() => pending.promise);
    const { scrollRoot } = renderList({ category: "半导体与电子", onLoadMore });

    expect(observerRecords).toHaveLength(1);
    expect(observerRecords[0]?.options).toEqual({
      root: scrollRoot,
      rootMargin: "100% 0px",
    });
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];
    act(() => {
      observerRecords[0]!.callback(intersection, {} as IntersectionObserver);
      observerRecords[0]!.callback(intersection, {} as IntersectionObserver);
    });
    expect(onLoadMore).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(onLoadMore).toHaveBeenCalledOnce();

    await act(async () => pending.resolve());
    act(() => observerRecords[0]!.callback(intersection, {} as IntersectionObserver));
    expect(onLoadMore).toHaveBeenCalledOnce();
  });

  it("leaves a failed automatic offset for manual retry", async () => {
    const pending = deferred<void>();
    const onLoadMore = vi.fn(() => pending.promise);
    renderList({ onLoadMore });
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];

    act(() => observerRecords[0]!.callback(intersection, {} as IntersectionObserver));
    await act(async () => pending.reject(new Error("offline")));
    act(() => observerRecords[0]!.callback(intersection, {} as IntersectionObserver));
    expect(onLoadMore).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it("re-arms automatic loading for a new offset or category", async () => {
    const onLoadMore = vi.fn().mockResolvedValue(undefined);
    const { scrollRootRef, view } = renderList({ category: null, nextOffset: 50, onLoadMore });
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];

    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    await act(async () => Promise.resolve());
    view.rerender(
      <RssArticleList
        articles={[article]}
        category={null}
        loading={false}
        nextOffset={100}
        onLoadMore={onLoadMore}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup={null}
      />,
    );
    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    expect(onLoadMore).toHaveBeenCalledTimes(2);

    await act(async () => Promise.resolve());
    view.rerender(
      <RssArticleList
        articles={[article]}
        category="人工智能与计算"
        loading={false}
        nextOffset={50}
        onLoadMore={onLoadMore}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup={null}
      />,
    );
    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    expect(onLoadMore).toHaveBeenCalledTimes(3);
  });

  it("re-arms automatic loading when the source group changes", async () => {
    const onLoadMore = vi.fn().mockResolvedValue(undefined);
    const { scrollRootRef, view } = renderList({
      category: "半导体与电子",
      nextOffset: 50,
      onLoadMore,
      sourceGroup: "CHINA",
    });
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];

    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    await act(async () => Promise.resolve());
    view.rerender(
      <RssArticleList
        articles={[article]}
        category="半导体与电子"
        loading={false}
        nextOffset={50}
        onLoadMore={onLoadMore}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup="GLOBAL"
      />,
    );
    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));

    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it("clears a failed automatic marker when the category changes", async () => {
    const pending = deferred<void>();
    const onLoadMore = vi.fn(() => pending.promise);
    const { scrollRootRef, view } = renderList({
      category: "半导体与电子",
      nextOffset: 50,
      onLoadMore,
    });
    const intersection = [{ isIntersecting: true }] as IntersectionObserverEntry[];

    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    await act(async () => pending.reject(new Error("offline")));
    view.rerender(
      <RssArticleList
        articles={[article]}
        category="空分类"
        loading={false}
        nextOffset={null}
        onLoadMore={onLoadMore}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup={null}
      />,
    );
    view.rerender(
      <RssArticleList
        articles={[article]}
        category="半导体与电子"
        loading={false}
        nextOffset={50}
        onLoadMore={onLoadMore}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup={null}
      />,
    );
    act(() => observerRecords.at(-1)!.callback(intersection, {} as IntersectionObserver));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it("shows Broker Reports-style loading feedback and removes paging at the end", () => {
    const { scrollRootRef, view } = renderList({ loading: true });
    const loadingButton = screen.getByRole("button", { name: "加载中" });
    expect(loadingButton).toBeDisabled();
    expect(loadingButton.querySelector(".cw-spinner")).not.toBeNull();

    view.rerender(
      <RssArticleList
        articles={[article]}
        category={null}
        loading={false}
        nextOffset={null}
        onLoadMore={vi.fn()}
        onOpenArticle={vi.fn()}
        scrollRootRef={scrollRootRef}
        sourceGroup={null}
      />,
    );
    expect(screen.queryByRole("button", { name: /加载/u })).toBeNull();
    expect(document.querySelector(".rss-pagination-sentinel")).toBeNull();
  });
});

function renderList({
  category = null,
  loading = false,
  nextOffset = 50,
  onLoadMore = vi.fn(),
  sourceGroup = null,
}: {
  category?: string | null;
  loading?: boolean;
  nextOffset?: number | null;
  onLoadMore?: () => Promise<unknown> | unknown;
  sourceGroup?: "CHINA" | "GLOBAL" | null;
} = {}) {
  const scrollRoot = document.createElement("div");
  const scrollRootRef = { current: scrollRoot } as RefObject<HTMLDivElement | null>;
  const view = render(
    <RssArticleList
      articles={[article]}
      category={category}
      loading={loading}
      nextOffset={nextOffset}
      onLoadMore={onLoadMore}
      onOpenArticle={vi.fn()}
      scrollRootRef={scrollRootRef}
      sourceGroup={sourceGroup}
    />,
  );
  return { scrollRoot, scrollRootRef, view };
}

function deferred<T>() {
  let reject!: (reason?: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, reject, resolve };
}

class IntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    observerRecords.push({ callback, options });
  }

  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  unobserve(): void {}
}
