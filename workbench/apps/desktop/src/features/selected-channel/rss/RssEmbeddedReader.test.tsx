import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RssArticleResource } from "../../../local-backend/selected-channel/rss/contracts";
import { RssEmbeddedReader } from "./RssEmbeddedReader";

vi.mock("../../../platform/NativeWebviewSurface", () => ({
  NativeWebviewSurface: (props: Record<string, unknown>) => (
    <div aria-label="行业信息原文" data-props={JSON.stringify(props)} />
  ),
}));

afterEach(cleanup);

const article: RssArticleResource = {
  articleId: "rss-1",
  sourceId: "source-a",
  sourceName: "来源甲",
  category: "宏观",
  originalUrl: "https://news.example/1",
  title: "文章一",
  author: null,
  publishedAtMs: 10,
  firstSeenAtMs: 11,
};

describe("RssEmbeddedReader", () => {
  it("opens safe URLs in the isolated RSS owner and returns", () => {
    const onBack = vi.fn();
    render(<RssEmbeddedReader active article={article} onBack={onBack} />);
    const surface = screen.getByLabelText("行业信息原文");
    const initialProps = JSON.parse(surface.getAttribute("data-props") ?? "{}");
    expect(initialProps).toMatchObject({
      active: true,
      logicalSessionId: "article:rss-1",
      owner: "selected-channel-rss",
      reloadToken: 0,
      url: article.originalUrl,
    });
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    const reloadedProps = JSON.parse(
      screen.getByLabelText("行业信息原文").getAttribute("data-props") ?? "{}",
    );
    expect(reloadedProps.reloadToken).toBe(1);
    expect(reloadedProps.url).toBe(article.originalUrl);
    fireEvent.click(screen.getByRole("button", { name: "返回行业信息列表" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("rejects unsafe URLs before mounting a native surface", () => {
    render(
      <RssEmbeddedReader
        active
        article={{ ...article, originalUrl: "file:///tmp/private" }}
        onBack={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("原文地址不可用");
    expect(screen.getByRole("button", { name: "重新加载" })).toBeDisabled();
    expect(screen.queryByLabelText("行业信息原文")).toBeNull();
  });
});
