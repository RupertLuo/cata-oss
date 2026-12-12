// Boundary: real WeChat rows and virtualizer inside the parent-owned scroll container.
import { useRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WechatArticleList } from "./WechatArticleList";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([108, 112])("keeps cached articles visible after mounting and returning to a feed (row height %i)", async (rowHeight) => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === "feed-scroll" ? 600 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const scrollTop = document.querySelector<HTMLElement>('[data-testid="feed-scroll"]')?.scrollTop ?? 0;
    const top = this.classList.contains("wechat-article-list") ? 100 - scrollTop : 0;
    const height = this.classList.contains("wechat-article-row") ? rowHeight : 600;
    return { x: 0, y: top, top, bottom: top + height, left: 0, right: 800, width: 800, height, toJSON() {} };
  });
  const articles = Array.from({ length: 100 }, (_, index) => ({
    articleId: `article-${index}`, accountId: "account-1",
    originalUrl: `https://mp.weixin.qq.com/s/${index}`, title: `文章 ${index}`,
    summary: null, publishedAtMs: 1, discoveredAtMs: 1,
    parseStatus: "ready" as const, parseError: null,
    downloadState: "notDownloaded" as const,
  }));
  function Feed({ visible = true }: { visible?: boolean }) {
    const scrollRootRef = useRef<HTMLDivElement>(null);
    return visible ? <div data-testid="feed-scroll" ref={scrollRootRef}>
      <WechatArticleList accounts={[]} articleMutations={{}} articles={articles}
        emptyState="empty" loading={false} nextOffset={null} onLoadMore={() => {}}
        scrollRootRef={scrollRootRef} />
    </div> : null;
  }
  const view = render(<Feed />);
  for (const returning of [false, true]) {
    if (returning) {
      view.rerender(<Feed visible={false} />);
      view.rerender(<Feed />);
    }
    await act(async () => {});
    expect(screen.getAllByRole("button", { name: /^打开文章：/ }).length).toBeLessThan(20);

    fireEvent.scroll(screen.getByTestId("feed-scroll"), { target: { scrollTop: 100 + 20 * rowHeight } });
    await act(async () => {});
    expect(screen.getByRole("button", { name: "打开文章：文章 21" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开文章：文章 0" })).not.toBeInTheDocument();

    fireEvent.scroll(screen.getByTestId("feed-scroll"), { target: { scrollTop: 0 } });
    await act(async () => {});
    expect(screen.getByRole("button", { name: "打开文章：文章 0" })).toBeInTheDocument();
  }
});
