// Boundary: Renderer tests for the selected-channel toolbar.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WechatListToolbar } from "./WechatListToolbar";

afterEach(cleanup);

describe("WechatListToolbar", () => {
  it("owns article filters and the WeChat list actions", () => {
    const onConfigure = vi.fn();
    const onFiltersChange = vi.fn();
    render(
      <WechatListToolbar
        accounts={[]}
        catchingUp={false}
        categories={[]}
        configurationDisabled={false}
        filters={{ categoryId: "category-1" }}
        lastUpdate={null}
        onConfigure={onConfigure}
        onFiltersChange={onFiltersChange}
        refreshStatus={{
          status: "idle", phase: null, completed: 0, total: 0,
          summary: null, errorCode: null,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "按下载状态筛选" }));
    const downloaded = screen.getByRole("option", { name: "已下载" });
    fireEvent.pointerDown(downloaded, { pointerType: "mouse" });
    fireEvent.click(downloaded);
    fireEvent.click(screen.getByRole("button", { name: "订阅公众号" }));

    expect(onFiltersChange).toHaveBeenCalledWith({
      categoryId: "category-1",
      downloadState: "downloaded",
    });
    expect(onConfigure).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "同步状态：尚未同步" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "更新文章" })).not.toBeInTheDocument();
  });
});
