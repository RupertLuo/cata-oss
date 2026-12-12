import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import { RssArticleRow } from "./RssArticleRow";
import { readTransferSource } from "../../../platform/transfer-station-drag";

afterEach(cleanup);

const article: RssArticleResource = {
  articleId: "rss-1",
  sourceId: "source-a",
  sourceName: "来源甲",
  category: "宏观",
  originalUrl: "https://news.example/1",
  title: "行业标题",
  author: "不在列表展示的作者",
  publishedAtMs: 1_700_000_000_000,
  firstSeenAtMs: 1_700_000_000_100,
};

describe("RssArticleRow", () => {
  it("shows only scan-friendly metadata and opens the exact article", () => {
    const onOpen = vi.fn();
    render(<RssArticleRow article={article} onOpen={onOpen} />);
    const row = screen.getByRole("article");
    expect(row).toHaveTextContent("行业标题");
    expect(row).toHaveTextContent("来源甲");
    expect(row).not.toHaveTextContent(article.author!);
    expect(row.querySelector("time")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "行业标题，来源甲" }));
    expect(onOpen).toHaveBeenCalledWith(article);
  });

  it("drags only the stable local article reference", () => {
    const values = new Map<string, string>();
    const setDragImage = vi.fn();
    const dataTransfer = {
      effectAllowed: "uninitialized",
      get types() { return [...values.keys()]; },
      getData: (type: string) => values.get(type) ?? "",
      setData: (type: string, value: string) => values.set(type, value),
      setDragImage,
    } as unknown as DataTransfer;
    render(<RssArticleRow article={article} onOpen={vi.fn()} />);

    const row = screen.getByRole("article");
    expect(row).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(row, { dataTransfer });
    expect(readTransferSource(dataTransfer)).toEqual({
      kind: "rss",
      articleId: article.articleId,
      canonicalUrl: article.originalUrl,
    });
    expect(setDragImage).toHaveBeenCalledTimes(1);
    expect(setDragImage.mock.calls[0]?.[0]).toHaveTextContent("行业标题来源甲");
  });
});
