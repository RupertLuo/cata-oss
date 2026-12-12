import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { LocalApiError } from "../../../local-backend/local-api-client";
import { WechatOfflineReader } from "./WechatOfflineReader";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("retains and renders the safe exact offline-content failure", async () => {
  const error = new LocalApiError(503, {
    action: "Retry reading the saved article.",
    code: "wechat_content_cache_corrupt",
    diagnostic: {
      source: "local-core",
      rawAction: null,
      rawCode: "raw_wechat_content_cache_corrupt",
      rawMessage: "Saved article checksum mismatch.",
    },
    message: "Saved article is unavailable.",
    retryable: true,
  });
  render(
    <WechatOfflineReader
      articleId="article-1"
      onLoadContent={vi.fn(async () => { throw error; })}
    />,
  );

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("已保存的文章暂时无法读取。");
  expect(alert).not.toHaveTextContent("Saved article is unavailable.");
  expect(alert).not.toHaveTextContent("Saved article checksum mismatch.");
  expect(screen.getByText("raw_wechat_content_cache_corrupt")).not.toBeVisible();
});

it("retries a transient offline-content failure in place", async () => {
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:article-1"),
    revokeObjectURL: vi.fn(),
  });
  const onLoadContent = vi.fn()
    .mockRejectedValueOnce(new Error("temporary read failure"))
    .mockResolvedValueOnce({ articleId: "article-1", html: "<p>saved</p>" });
  render(<WechatOfflineReader articleId="article-1" onLoadContent={onLoadContent} />);

  expect(await screen.findByRole("alert")).toHaveTextContent("离线快照无法读取。");
  fireEvent.click(screen.getAllByRole("button", { name: "重试" }).at(-1)!);

  expect(await screen.findByTitle("公众号原文离线快照")).toBeInTheDocument();
  expect(onLoadContent).toHaveBeenCalledTimes(2);
});

it("renders sanitized HTML through an owned Blob URL and revokes it on switch", async () => {
  const createObjectURL = vi.fn()
    .mockReturnValueOnce("blob:article-1")
    .mockReturnValueOnce("blob:article-2");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const onLoadContent = vi.fn(async (articleId: string) => ({
    articleId,
    html: `<html><body><script>unsafe()</script><p>${articleId}</p></body></html>`,
  }));
  const view = render(<WechatOfflineReader articleId="article-1" onLoadContent={onLoadContent} />);

  expect(await screen.findByTitle("公众号原文离线快照")).toHaveAttribute("src", "blob:article-1");
  expect(screen.getByTitle("公众号原文离线快照")).not.toHaveAttribute("srcdoc");
  view.rerender(<WechatOfflineReader articleId="article-2" onLoadContent={onLoadContent} />);
  expect(await screen.findByTitle("公众号原文离线快照")).toHaveAttribute("src", "blob:article-2");
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:article-1");

  view.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:article-2");
});

it("revokes a Blob URL created by content that arrives after unmount", async () => {
  const pending = deferred<{ articleId: string; html: string }>();
  const createObjectURL = vi.fn(() => "blob:late");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const view = render(
    <WechatOfflineReader articleId="article-late" onLoadContent={() => pending.promise} />,
  );
  view.unmount();

  await act(async () => pending.resolve({ articleId: "article-late", html: "<p>late</p>" }));
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:late");
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}
