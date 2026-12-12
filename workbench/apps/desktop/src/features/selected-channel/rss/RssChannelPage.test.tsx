import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import type { AppFailure } from "../../../local-backend/app-failure";
import { initialRssChannelState } from "../../../state/selected-channel/rss/state";
import { RssChannelPage } from "./RssChannelPage";

const rssCss = readFileSync(
  resolve(process.cwd(), "src/features/selected-channel/rss/rss.css"),
  "utf8",
);

vi.mock("../../../platform/NativeWebviewSurface", () => ({
  NativeWebviewSurface: ({ url }: { url: string }) => (
    <div aria-label="行业信息原文" data-url={url} />
  ),
}));

let observerOptions: IntersectionObserverInit[] = [];

beforeEach(() => {
  observerOptions = [];
  vi.stubGlobal("IntersectionObserver", PageIntersectionObserverStub);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function article(index: number): RssArticleResource {
  return {
    articleId: `rss-${index}`,
    sourceId: index % 2 === 0 ? "source-a" : "source-b",
    sourceName: index % 2 === 0 ? "来源甲" : "来源乙",
    category: index % 2 === 0 ? "宏观" : "产业",
    originalUrl: `https://news.example/${index}`,
    title: `行业文章 ${index}`,
    author: `作者 ${index}`,
    publishedAtMs: 1_700_000_000_000 + index,
    firstSeenAtMs: 1_700_000_000_100 + index,
  };
}

function fixture() {
  const categoryRequest = deferred<void>();
  const sourceGroupRequest = deferred<void>();
  const actions = {
    load: vi.fn(),
    loadMore: vi.fn(),
    setCategory: vi.fn(() => categoryRequest.promise),
    setSourceGroup: vi.fn(() => sourceGroupRequest.promise),
  };
  const channel = {
    ...initialRssChannelState(),
    catalog: {
      categories: [
        { category: "宏观", sortOrder: 0, sourceCount: 2 },
        { category: "产业", sortOrder: 1, sourceCount: 1 },
        { category: "海外独有", sortOrder: 2, sourceCount: 1 },
      ],
      sources: [
        source("source-cn-macro", "宏观", "CHINA", 0),
        source("source-cn-industry", "产业", "CHINA", 1),
        source("source-global-macro", "宏观", "GLOBAL", 0),
        source("source-global-only", "海外独有", "GLOBAL", 2),
      ],
    },
    articles: Array.from({ length: 50 }, (_, index) => article(index + 1)),
    nextOffset: 50,
    catalogStatus: "ready" as const,
    articlesStatus: "ready" as const,
  };
  return { actions, categoryRequest, channel, sourceGroupRequest };
}

describe("RssChannelPage", () => {
  it("shows localized RSS unavailability without exposing diagnostics and retains local rows", () => {
    const { actions, channel } = fixture();
    channel.articlesFailure = {
      ...failure("rss_unavailable"),
      message: "行业信息功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    };
    render(<RssChannelPage actions={actions} active channel={channel} />);

    expect(screen.getAllByRole("article")).toHaveLength(50);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("行业信息功能暂时不可用。");
    expect(alert).toHaveTextContent("请重启 Cata 后重试。");
    expect(alert).not.toHaveTextContent("rss_unavailable raw detail");
    expect(alert).not.toHaveTextContent("raw_rss_unavailable");
  });

  it("deduplicates shared RSS capability failures across all read lanes", () => {
    const { actions, channel } = fixture();
    const unavailable = {
      ...failure("rss_unavailable"),
      message: "行业信息功能暂时不可用。",
      action: "请重启 Cata 后重试。",
    };
    channel.catalogFailure = unavailable;
    channel.articlesFailure = unavailable;
    channel.syncStatusFailure = unavailable;
    render(<RssChannelPage actions={actions} active channel={channel} />);

    expect(screen.getAllByRole("article")).toHaveLength(50);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveAttribute("data-error-code", "rss_unavailable");
    fireEvent.click(screen.getByRole("button", { name: "重新加载行业信息" }));
    expect(actions.load).toHaveBeenCalledOnce();
  });

  it("keeps distinct simultaneous RSS lane failures visible", () => {
    const { actions, channel } = fixture();
    channel.catalogFailure = failure("rss_catalog_failed");
    channel.articlesFailure = failure("rss_articles_failed");
    channel.syncStatusFailure = failure("rss_sync_status_failed");
    render(<RssChannelPage actions={actions} active channel={channel} />);

    expect(screen.getAllByRole("alert").map((alert) => alert.dataset.errorCode)).toEqual([
      "rss_catalog_failed",
      "rss_articles_failed",
      "rss_sync_status_failed",
    ]);
  });

  it("renders fixed category order, compact rows, local paging, and no management controls", async () => {
    const { actions, categoryRequest, channel } = fixture();
    render(<RssChannelPage actions={actions} active channel={channel} />);

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent))
      .toEqual(["全部行业", "宏观", "产业", "海外独有"]);
    expect(screen.getAllByRole("article")).toHaveLength(50);
    const first = screen.getAllByRole("article")[0]!;
    expect(first).toHaveTextContent("行业文章 1");
    expect(first).toHaveTextContent("来源乙");
    expect(first).not.toHaveTextContent("作者 1");
    expect(screen.getByRole("button", { name: "加载更多" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(actions.loadMore).toHaveBeenCalledOnce();

    const scroller = screen.getByTestId("rss-list-scroller");
    expect(observerOptions).toContainEqual({ root: scroller, rootMargin: "100% 0px" });
    scroller.scrollTop = 320;
    fireEvent.click(screen.getByRole("tab", { name: "产业" }));
    expect(scroller.scrollTop).toBe(320);
    categoryRequest.resolve();
    await waitFor(() => expect(scroller.scrollTop).toBe(0));
    expect(actions.setCategory).toHaveBeenCalledWith("产业");

    for (const name of ["搜索", "筛选", "排序", "配置", "订阅", "手动刷新", "下载"]) {
      expect(screen.queryByRole("button", { name: new RegExp(name) })).toBeNull();
      expect(screen.queryByLabelText(new RegExp(name))).toBeNull();
    }
  });

  it("shows region-specific industries and resets scroll only after a successful change", async () => {
    const { actions, channel, sourceGroupRequest } = fixture();
    channel.sourceGroup = "CHINA";
    const rendered = render(<RssChannelPage actions={actions} active channel={channel} />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent))
      .toEqual(["全部行业", "宏观", "产业"]);

    rendered.rerender(
      <RssChannelPage actions={actions} active channel={{ ...channel, sourceGroup: "GLOBAL" }} />,
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent))
      .toEqual(["全部行业", "宏观", "海外独有"]);

    rendered.rerender(
      <RssChannelPage actions={actions} active channel={{ ...channel, sourceGroup: null }} />,
    );
    const scroller = screen.getByTestId("rss-list-scroller");
    scroller.scrollTop = 360;
    fireEvent.click(screen.getByRole("button", { name: "中国" }));
    expect(scroller.scrollTop).toBe(360);
    sourceGroupRequest.resolve();
    await waitFor(() => expect(scroller.scrollTop).toBe(0));
    expect(actions.setSourceGroup).toHaveBeenCalledWith("CHINA");
  });

  it("preserves scroll when a region change fails", async () => {
    const { actions, channel } = fixture();
    actions.setSourceGroup = vi.fn().mockRejectedValue(new Error("offline"));
    render(<RssChannelPage actions={actions} active channel={channel} />);
    const scroller = screen.getByTestId("rss-list-scroller");
    scroller.scrollTop = 280;

    fireEvent.click(screen.getByRole("button", { name: "海外" }));

    await waitFor(() => expect(actions.setSourceGroup).toHaveBeenCalledWith("GLOBAL"));
    expect(scroller.scrollTop).toBe(280);
  });

  it("pins the filters without exposing article rows above them", () => {
    const { actions, channel } = fixture();
    const styles = document.createElement("style");
    styles.textContent = rssCss.replaceAll("clamp(20px, 4vw, 56px)", "20px");
    document.head.append(styles);
    render(<RssChannelPage actions={actions} active channel={channel} />);

    const scroller = screen.getByTestId("rss-list-scroller");
    const section = screen.getByRole("region", { name: "行业信息文章" });
    const filterBar = section.querySelector<HTMLElement>(".rss-filter-bar");

    expect(filterBar).not.toBeNull();
    expect(getComputedStyle(scroller).paddingTop).toBe("0px");
    expect(getComputedStyle(section).marginTop).toBe("20px");
    expect(getComputedStyle(section).overflow).not.toBe("hidden");
    expect(getComputedStyle(filterBar!).position).toBe("sticky");
    expect(getComputedStyle(filterBar!).top).toBe("0px");
    styles.remove();
  });

  it("replaces the list with a reader and restores list scroll", () => {
    const { actions, channel } = fixture();
    render(<RssChannelPage actions={actions} active channel={channel} />);
    const scroller = screen.getByTestId("rss-list-scroller");
    scroller.scrollTop = 420;
    fireEvent.scroll(scroller);
    fireEvent.click(screen.getByRole("button", { name: /^行业文章 1，/ }));
    expect(screen.getByRole("region", { name: "行业信息文章阅读器" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "行业信息文章" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回行业信息列表" }));
    expect(screen.getByRole("region", { name: "行业信息文章" })).toBeVisible();
    expect(screen.getByTestId("rss-list-scroller").scrollTop).toBe(420);
  });

  it("keeps the selected article snapshot open when refreshed rows are replaced", () => {
    const { actions, channel } = fixture();
    const view = render(<RssChannelPage actions={actions} active channel={channel} />);
    fireEvent.click(screen.getByRole("button", { name: /^行业文章 1，/ }));

    view.rerender(<RssChannelPage
      actions={actions}
      active
      channel={{ ...channel, articles: channel.articles.slice(1) }}
    />);

    expect(screen.getByRole("region", { name: "行业信息文章阅读器" })).toBeVisible();
    expect(screen.getByText("行业文章 1")).toBeVisible();
  });

  it("lets the user retry after the initial channel load failed", () => {
    const { actions, channel } = fixture();
    channel.catalogFailure = failure("offline");
    render(<RssChannelPage actions={actions} active channel={channel} />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载行业信息" }));

    expect(actions.load).toHaveBeenCalledOnce();
  });

  it("reloads the latest page after the retained-page cap", () => {
    const { actions, channel } = fixture();
    render(<RssChannelPage
      actions={actions}
      active
      channel={{ ...channel, articlesCapped: true, nextOffset: null }}
    />);

    fireEvent.click(screen.getByRole("button", { name: "重新加载最新文章" }));
    expect(actions.load).toHaveBeenCalledOnce();
  });
});

function failure(code: string): AppFailure {
  return {
    status: 503,
    code,
    message: `${code} message`,
    action: `Retry ${code}.`,
    retryable: true,
    diagnostic: {
      source: "local-core",
      rawCode: `raw_${code}`,
      rawMessage: `${code} raw detail`,
      rawAction: null,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function source(
  sourceId: string,
  category: string,
  sourceGroup: "CHINA" | "GLOBAL",
  sortOrder: number,
) {
  return {
    sourceId,
    name: sourceId,
    category,
    sourceGroup,
    sortOrder,
    active: true,
    lastSuccessAtMs: null,
    lastErrorCode: null,
  };
}

class PageIntersectionObserverStub implements IntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];

  constructor(_callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    observerOptions.push(options);
  }

  disconnect(): void {}
  observe(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  unobserve(): void {}
}
