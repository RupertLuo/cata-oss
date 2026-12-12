import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RssArticleResource } from "../../local-backend/selected-channel/rss/contracts";
import { RssArticleRow } from "../selected-channel/rss/RssArticleRow";
import { useOverlayOcclusionPresent } from "../../ui/overlay/overlay-occlusion-presence";
import type { TransferStationBinding } from "./types";
import type { AppFailure } from "../../local-backend/app-failure";
import { TransferStation } from "./TransferStation";
import { initialTransferStationState } from "../../state/transfer-station/state";
import {
  readTransferStationItem,
} from "../../platform/transfer-station-drag";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function transfer(): DataTransfer {
  const values = new Map<string, string>();
  return {
    effectAllowed: "uninitialized",
    get types() { return [...values.keys()]; },
    getData: (type: string) => values.get(type) ?? "",
    setData: (type: string, value: string) => { values.set(type, value); },
    setDragImage: vi.fn(),
  } as unknown as DataTransfer;
}

const rssArticle = {
  articleId: "rss-1",
  sourceId: "source-a",
  sourceName: "来源甲",
  category: "宏观",
  originalUrl: "https://news.example/1",
  title: "RSS 标题",
  author: "作者",
  publishedAtMs: 1_700_000_000_000,
  firstSeenAtMs: 1_700_000_000_100,
} satisfies RssArticleResource;

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, reject, resolve };
}

function binding(items: TransferStationBinding["state"]["items"] = []): TransferStationBinding {
  return {
    state: { ...initialTransferStationState(), items, loadStatus: "ready" },
    actions: {
      add: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
      retry: vi.fn(async () => undefined),
      resolve: vi.fn(),
      dismissFailure: vi.fn(),
    },
  };
}

function OcclusionProbe() {
  const present = useOverlayOcclusionPresent();
  return <output aria-label="原生表面遮挡状态">{present ? "遮挡" : "无遮挡"}</output>;
}

describe("TransferStation", () => {
  it("hides a station capability that is unavailable while preserving real load failures", async () => {
    const unavailable = binding();
    unavailable.state.loadFailure = failure("transfer_station_unavailable");
    const { rerender } = render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={unavailable} />
    </>);

    expect(screen.queryByRole("alert")).toBeNull();
    const dataTransfer = transfer();
    fireEvent.dragStart(
      screen.getByRole("button", { name: "RSS 标题，来源甲" }).closest("article")!,
      { dataTransfer },
    );
    expect(screen.queryByRole("button", { name: /放入中转站/ })).toBeNull();

    const failed = binding();
    failed.state.loadFailure = failure("transfer_station_storage_failed");
    rerender(<TransferStation binding={failed} />);
    expect(await screen.findByRole("alert"))
      .toHaveTextContent("中转站操作未完成。");
  });

  it("shows the exact retained add diagnostic and no generic duplicate", () => {
    const current = binding();
    current.state.addFailure = failure("transfer_add_unavailable");
    render(<TransferStation binding={current} />);

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("本次操作未完成。");
    expect(alert).not.toHaveTextContent("transfer_add_unavailable message");
    expect(alert).not.toHaveTextContent("raw_transfer_add_unavailable");
    expect(screen.getByText("raw_transfer_add_unavailable")).not.toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("keeps valid drag feedback active across the trigger's internal layers", async () => {
    render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={binding()} />
    </>);
    const dataTransfer = transfer();
    const row = screen.getByRole("button", { name: "RSS 标题，来源甲" })
      .closest("article")!;
    fireEvent.dragStart(row, { dataTransfer });

    const target = await screen.findByRole("button", { name: /放入中转站/ });
    const dropBoundary = target.closest<HTMLElement>(
      ".transfer-station-trigger-wrap",
    )!;
    const internalLayer = target.querySelector<HTMLElement>(
      ".catalyst-glass-icon__front",
    )!;

    fireEvent.dragOver(dropBoundary, { dataTransfer });
    expect(target).toHaveClass("is-active");

    const leaveWithin = new Event("dragleave", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperties(leaveWithin, {
      dataTransfer: { value: dataTransfer },
      relatedTarget: { value: internalLayer },
    });
    fireEvent(dropBoundary, leaveWithin);
    expect(target).toHaveClass("is-active");

    fireEvent.dragLeave(dropBoundary, {
      dataTransfer,
      relatedTarget: document.body,
    });
    expect(target).not.toHaveClass("is-active");
  });

  it("accepts a real source row and stays visible until the add is authoritative", async () => {
    const current = binding();
    const add = deferred();
    current.actions.add = vi.fn(() => add.promise);
    render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={current} />
    </>);
    expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();

    const dataTransfer = transfer();
    const row = screen.getByRole("button", { name: "RSS 标题，来源甲" })
      .closest("article")!;
    fireEvent.dragStart(row, { dataTransfer });
    const target = await screen.findByRole("button", { name: /放入中转站/ });
    expect(target).toHaveClass("transfer-station-trigger");
    expect(target).toHaveStyle({ fontSize: `${44 / 4.5}px` });
    expect(target).not.toHaveClass("is-active");
    expect(target.querySelector(".catalyst-glass-icon__label")).toBeNull();
    expect(target.querySelector<HTMLElement>(".catalyst-glass-icon__back")
      ?.getAttribute("style")).toContain(
        "color-mix(in srgb, var(--cw-accent) 72%, var(--cw-surface))",
      );
    expect(document.querySelector(".transfer-station-drop-target")).toBeNull();
    expect(document.querySelector(".transfer-station-accepting")).toBeNull();
    fireEvent.click(target);
    expect(screen.queryByRole("region", { name: "中转站暂存内容" })).toBeNull();

    fireEvent.dragEnter(target, { dataTransfer });
    expect(target).toHaveClass("is-active");
    expect(target.closest(".transfer-station")).toHaveClass("is-drop-active");

    fireEvent.dragLeave(target, { dataTransfer });
    expect(target).not.toHaveClass("is-active");

    fireEvent.dragEnter(target, { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(current.actions.add).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /正在接收 1 个条目/ }))
      .toBeInTheDocument();
    expect(document.querySelector(".transfer-station-accepting")).toBeNull();

    add.resolve();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();
    });
  });

  it("counts concurrent adds without inserting optimistic items", async () => {
    const current = binding();
    const first = deferred();
    const second = deferred();
    current.actions.add = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={current} />
    </>);
    const row = screen.getByRole("button", { name: "RSS 标题，来源甲" })
      .closest("article")!;

    for (const dataTransfer of [transfer(), transfer()]) {
      fireEvent.dragStart(row, { dataTransfer });
      fireEvent.drop(
        await screen.findByRole("button", { name: /放入中转站|正在接收/ }),
        { dataTransfer },
      );
    }
    expect(screen.getByRole("button", { name: /正在接收 2 个条目/ }))
      .toBeInTheDocument();

    first.resolve();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /正在接收 1 个条目/ }))
        .toBeInTheDocument();
    });
    second.resolve();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();
    });
  });

  it("keeps a failed acceptance visible until dismissal or a later eligible drag", async () => {
    const current = binding();
    const add = deferred();
    current.actions.add = vi.fn(() => add.promise);
    render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={current} />
    </>);
    const row = screen.getByRole("button", { name: "RSS 标题，来源甲" })
      .closest("article")!;
    const dataTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.drop(
      await screen.findByRole("button", { name: /放入中转站/ }),
      { dataTransfer },
    );
    add.reject(new Error("offline"));

    expect(await screen.findByRole("alert"))
      .toHaveTextContent("未能放入中转站");
    fireEvent.dragStart(row, { dataTransfer: transfer() });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.dragEnd(row);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();
    });

    const laterAdd = deferred();
    current.actions.add = vi.fn(() => laterAdd.promise);
    const laterTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer: laterTransfer });
    fireEvent.drop(
      await screen.findByRole("button", { name: /放入中转站/ }),
      { dataTransfer: laterTransfer },
    );
    laterAdd.reject(new Error("still offline"));
    expect(await screen.findByRole("alert"))
      .toHaveTextContent("未能放入中转站");
    fireEvent.click(screen.getByRole("button", { name: "关闭接收错误" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();
    });
  });

  it("ignores an older drop failure after a newer drop succeeds", async () => {
    const current = binding();
    const older = deferred();
    const newer = deferred();
    current.actions.add = vi.fn()
      .mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => newer.promise);
    render(<>
      <RssArticleRow article={rssArticle} onOpen={vi.fn()} />
      <TransferStation binding={current} />
    </>);
    const row = screen.getByRole("button", { name: "RSS 标题，来源甲" })
      .closest("article")!;
    const firstTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer: firstTransfer });
    fireEvent.drop(
      await screen.findByRole("button", { name: /放入中转站/ }),
      { dataTransfer: firstTransfer },
    );
    const secondTransfer = transfer();
    fireEvent.dragStart(row, { dataTransfer: secondTransfer });
    fireEvent.drop(
      screen.getByRole("button", { name: /正在接收 1 个条目/ }),
      { dataTransfer: secondTransfer },
    );

    newer.resolve();
    await act(async () => undefined);
    older.reject(new Error("stale offline"));
    await act(async () => undefined);

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("delegates toggle and dismissal to the real popover trigger", async () => {
    const current = binding([{
      id: "ready-1",
      sourceKind: "file",
      title: "报告.pdf",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 2,
    }]);
    render(<><TransferStation binding={current} /><OcclusionProbe /></>);
    expect(screen.getByLabelText("原生表面遮挡状态")).toHaveTextContent("无遮挡");

    const trigger = screen.getByRole("button", { name: /中转站，1 个条目/ });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(await screen.findByRole("region", { name: "中转站暂存内容" }))
      .toBeVisible();
    expect(screen.getByLabelText("原生表面遮挡状态")).toHaveTextContent("遮挡");
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "中转站暂存内容" })).toBeNull();
    });
    expect(screen.getByLabelText("原生表面遮挡状态")).toHaveTextContent("无遮挡");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(await screen.findByRole("region", { name: "中转站暂存内容" }))
      .toBeVisible();
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "中转站暂存内容" })).toBeNull();
    });

    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    const region = await screen.findByRole("region", { name: "中转站暂存内容" });
    fireEvent.keyDown(region, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "中转站暂存内容" })).toBeNull();
    });
    expect(trigger).toHaveFocus();
  });

  it("does not reopen stale list state after membership becomes empty", async () => {
    const first = binding([{
      id: "ready-1",
      sourceKind: "file",
      title: "报告.pdf",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 2,
    }]);
    const { rerender } = render(<TransferStation binding={first} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，1 个条目/ }));
    expect(await screen.findByRole("region", { name: "中转站暂存内容" }))
      .toBeVisible();

    rerender(<TransferStation binding={binding()} />);
    expect(screen.queryByRole("button", { name: /中转站/ })).toBeNull();

    const later = binding([{
      id: "ready-2",
      sourceKind: "file",
      title: "后来加入.pdf",
      status: "ready",
      error: null,
      createdAt: 3,
      updatedAt: 4,
    }]);
    rerender(<TransferStation binding={later} />);
    expect(screen.queryByRole("region", { name: "中转站暂存内容" })).toBeNull();
    expect(screen.getByRole("button", { name: /中转站，1 个条目/ }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("keeps nonempty items, opens the list, retries and deletes in place", () => {
    const current = binding([{
      id: "item-1",
      sourceKind: "brokerReport",
      title: "行业研报",
      status: "failed",
      error: {
        code: "broker_report_unavailable",
        message: "研报准备失败",
        retryable: true,
      },
      createdAt: 1,
      updatedAt: 2,
    }]);
    render(<TransferStation binding={current} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，1 个条目/ }));
    expect(screen.getByText("行业研报")).toBeInTheDocument();
    expect(screen.getByText("研报准备失败")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试 行业研报" }));
    fireEvent.click(screen.getByRole("button", { name: "移除 行业研报" }));
    expect(current.actions.retry).toHaveBeenCalledWith("item-1");
    expect(current.actions.remove).toHaveBeenCalledWith("item-1");
  });

  it("keeps ready items after drag-out and writes only the station reference", () => {
    const current = binding([{
      id: "ready-1",
      sourceKind: "file",
      title: "报告.pdf",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 2,
    }]);
    render(<TransferStation binding={current} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，1 个条目/ }));
    const row = screen.getByRole("article", { name: /报告.pdf/ });
    const dataTransfer = transfer();

    fireEvent.dragStart(row, { dataTransfer });

    expect(screen.getByRole("region", { name: "中转站暂存内容" }))
      .toBeInTheDocument();
    expect(screen.getByRole("button", { name: /中转站，1 个条目/ }))
      .toHaveAttribute("aria-expanded", "true");
    expect(readTransferStationItem(dataTransfer)).toEqual({
      version: 1,
      itemId: "ready-1",
    });
    expect(current.actions.remove).not.toHaveBeenCalled();
    expect(row).toHaveAttribute("draggable", "true");
  });

  it("shows and dismisses current-Composer feedback on its ready item", () => {
    const current = binding([{
      id: "ready-1",
      sourceKind: "file",
      title: "报告.pdf",
      status: "ready",
      error: null,
      createdAt: 1,
      updatedAt: 2,
    }]);
    const dismiss = vi.fn();
    render(
      <TransferStation
        binding={current}
        composerErrors={{ "ready-1": "这个文件已在当前对话中。" }}
        onDismissComposerError={dismiss}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /中转站，1 个条目/ }));

    expect(screen.getByRole("alert"))
      .toHaveTextContent("这个文件已在当前对话中。请调整当前对话后重新拖入。");
    fireEvent.click(screen.getByRole("button", { name: "关闭 报告.pdf 的对话提示" }));
    expect(dismiss).toHaveBeenCalledWith("ready-1");
  });

  it("does not drag preparing or failed items and confirms before clear", () => {
    const current = binding([
      {
        id: "preparing-1",
        sourceKind: "brokerReport",
        title: "准备中的研报",
        status: "preparing",
        error: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "failed-1",
        sourceKind: "rss",
        title: "失败的文章",
        status: "failed",
        error: { code: "unavailable", message: "暂时无法读取", retryable: false },
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    render(<TransferStation binding={current} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，2 个条目/ }));

    expect(screen.getByRole("article", { name: /准备中的研报/ }))
      .toHaveAttribute("draggable", "false");
    expect(screen.getByRole("article", { name: /失败的文章/ }))
      .toHaveAttribute("draggable", "false");
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(current.actions.clear).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(current.actions.clear).toHaveBeenCalledTimes(1);
  });

  it("keeps a 1000-item station DOM bounded while paging in both directions", async () => {
    const current = binding(manyItems(1_000));
    render(<TransferStation binding={current} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，1000 个条目/ }));
    expect(screen.getByText("1000 个暂存条目")).toBeInTheDocument();
    expect(screen.getByText("1 / 20")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: /文件 0/ })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(50);

    for (let page = 0; page < 4; page += 1) {
      fireEvent.click(screen.getByRole("button", { name: "中转站下一页" }));
    }
    expect(screen.getByText("5 / 20")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: /文件 200/ })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(50);

    fireEvent.click(screen.getByRole("button", { name: "中转站上一页" }));
    expect(screen.getByText("4 / 20")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: /文件 150/ })).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(50);
  });

  it("keeps the active item anchored across snapshot reorder and deletion", () => {
    const items = manyItems(500);
    const { rerender } = render(<TransferStation binding={binding(items)} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，500 个条目/ }));
    for (let page = 0; page < 6; page += 1) {
      fireEvent.click(screen.getByRole("button", { name: "中转站下一页" }));
    }
    expect(screen.getByText("7 / 10")).toBeInTheDocument();

    const reordered = [
      ...items.slice(0, 150),
      items[300],
      ...items.slice(150, 300),
      ...items.slice(301),
    ];
    rerender(<TransferStation binding={binding(reordered)} />);
    expect(screen.getByText("4 / 10")).toBeInTheDocument();

    rerender(<TransferStation binding={binding(
      reordered.filter((item) => item.id !== "item-300"),
    )} />);
    expect(screen.getByText("4 / 10")).toBeInTheDocument();
  });

  it("resets the display window when account or service authority changes", () => {
    const items = manyItems(120);
    const first = binding(items);
    first.authorityKey = "service-1:account-a";
    const { rerender } = render(<TransferStation binding={first} />);
    fireEvent.click(screen.getByRole("button", { name: /中转站，120 个条目/ }));
    fireEvent.click(screen.getByRole("button", { name: "中转站下一页" }));
    expect(screen.getByText("2 / 3")).toBeInTheDocument();

    const nextAuthority = binding(items);
    nextAuthority.authorityKey = "service-2:account-b";
    rerender(<TransferStation binding={nextAuthority} />);

    expect(screen.getByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "中转站上一页" })).toBeDisabled();
  });
});

function manyItems(count: number): TransferStationBinding["state"]["items"] {
  return Array.from({ length: count }, (_, index) => ({
    id: `item-${index}`,
    sourceKind: "file" as const,
    title: `文件 ${index}`,
    status: "ready" as const,
    error: null,
    createdAt: index,
    updatedAt: index,
  }));
}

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
