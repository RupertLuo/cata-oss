import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { row } = vi.hoisted(() => ({ row: vi.fn() }));

vi.mock("./WechatArticleRow", () => ({
  WechatArticleRow: (props: unknown) => {
    row(props);
    return <article />;
  },
}));

import { WechatArticleList } from "./WechatArticleList";

afterEach(() => {
  cleanup();
  row.mockClear();
});

describe("WechatArticleList rendering", () => {
  it("does not rebuild rows for a pure loading-state change", () => {
    const props = {
      articleMutations: {},
      accounts: [],
      articles: [
        {
          articleId: "article-1", accountId: "account-1",
          originalUrl: "https://mp.weixin.qq.com/s/1", title: "文章一",
          summary: null,
          publishedAtMs: 2, discoveredAtMs: 2, parseStatus: "ready" as const,
          parseError: null, downloadState: "notDownloaded" as const,
        },
        {
          articleId: "article-2", accountId: "account-1",
          originalUrl: "https://mp.weixin.qq.com/s/2", title: "文章二",
          summary: null,
          publishedAtMs: 1, discoveredAtMs: 1, parseStatus: "ready" as const,
          parseError: null, downloadState: "downloaded" as const,
        },
      ],
      emptyState: "empty" as const,
      nextOffset: null,
      onLoadMore: vi.fn(),
    };
    const view = render(<WechatArticleList {...props} loading={false} />);
    expect(row).toHaveBeenCalledTimes(2);

    view.rerender(<WechatArticleList {...props} loading />);

    expect(row).toHaveBeenCalledTimes(2);
  });
});
