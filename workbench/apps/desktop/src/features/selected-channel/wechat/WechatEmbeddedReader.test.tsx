// Boundary: Workbench Renderer embedded WeChat reader tests; verifies online and downloaded presentation modes.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WechatArticleResource } from "../../../local-backend/selected-channel/wechat";
import { WechatEmbeddedReader } from "./WechatEmbeddedReader";

vi.mock("../../../platform/NativeWebviewSurface", () => ({
  NativeWebviewSurface: (props: Record<string, unknown>) => (
    <div
      aria-label="在线原文内容"
      data-active={String(props.active)}
      data-props={JSON.stringify(props)}
    />
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const online: WechatArticleResource = {
  articleId: "article-1",
  accountId: "account-1",
  originalUrl: "https://mp.weixin.qq.com/s/article-1",
  title: "嵌入阅读文章",
  summary: null,
  publishedAtMs: 1,
  discoveredAtMs: 1,
  parseStatus: "ready",
  parseError: null,
  downloadState: "notDownloaded",
};
const downloaded: WechatArticleResource = { ...online, downloadState: "downloaded" };

describe("WechatEmbeddedReader", () => {
  it("passes tab activity to the online native surface", () => {
    const callbacks = {
      downloading: false,
      onBack: vi.fn(),
      onDownload: vi.fn(async () => downloaded),
      onLoadContent: vi.fn(async () => ({ html: "" })),
    };
    const view = render(<WechatEmbeddedReader active={false} article={online} {...callbacks} />);

    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "false");
    view.rerender(<WechatEmbeddedReader active article={online} {...callbacks} />);
    expect(screen.getByLabelText("在线原文内容")).toHaveAttribute("data-active", "true");
  });

  it("owns back, online, explicit download and offline modes", async () => {
    const createObjectURL = vi.fn(() => "blob:article-1");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const callbacks = {
      downloading: false,
      onBack: vi.fn(),
      onDownload: vi.fn(async () => downloaded),
      onLoadContent: vi.fn(async () => ({ html: "<p>offline</p>" })),
    };
    const view = render(<WechatEmbeddedReader active article={online} {...callbacks} />);

    expect(screen.getByRole("button", { name: "返回文章列表" })).toBeVisible();
    expect(JSON.parse(
      screen.getByLabelText("在线原文内容").getAttribute("data-props") ?? "{}",
    )).toMatchObject({
      active: true,
      logicalSessionId: "article:article-1",
      owner: "selected-channel-wechat",
      reloadToken: 0,
      url: online.originalUrl,
    });
    fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
    expect(JSON.parse(
      screen.getByLabelText("在线原文内容").getAttribute("data-props") ?? "{}",
    ).reloadToken).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "下载文章" }));
    await waitFor(() => expect(callbacks.onDownload).toHaveBeenCalledWith(online.articleId));

    view.rerender(<WechatEmbeddedReader active article={downloaded} {...callbacks} />);
    expect(await screen.findByTitle("公众号原文离线快照")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看在线原文" }));
    expect(await screen.findByLabelText("在线原文内容")).toBeVisible();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:article-1");
    fireEvent.click(screen.getByRole("button", { name: "查看离线版本" }));
    expect(await screen.findByTitle("公众号原文离线快照")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新加载" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "返回文章列表" }));
    expect(callbacks.onBack).toHaveBeenCalledOnce();
  });

  it("keeps online mode and exposes a retryable error after download failure", async () => {
    const onDownload = vi.fn(async () => { throw new Error("network"); });
    render(
      <WechatEmbeddedReader
        active
        article={online}
        downloading={false}
        onBack={vi.fn()}
        onDownload={onDownload}
        onLoadContent={vi.fn(async () => ({ html: "" }))}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "下载文章" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("下载失败");
    expect(screen.getByLabelText("在线原文内容")).toBeVisible();
    expect(screen.getByRole("button", { name: "下载文章" })).toBeEnabled();
  });
});
