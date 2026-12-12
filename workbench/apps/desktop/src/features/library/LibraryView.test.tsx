import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { LibraryProvider, useLibrary } from "./LibraryContext";
import type { HomeFeedResource } from "../../local-backend/selected-channel/home/feed";
import { LibraryView } from "./LibraryView";
import { initialTransferStationState } from "../../state/transfer-station/state";
import type { TransferStationItem } from "../../local-backend/transfer-station";
import type { TransferStationBinding } from "../transfer-station";
import { Composer } from "../composer/Composer";
import type { TurnAttachment } from "../../local-backend/contracts/conversation";
const item = (id: string, favorite = false): TransferStationItem => ({
  id,
  sourceKind: "rss",
  sourceKey: `rss:${id}`,
  title: `${id} 研究资料`,
  createdAt: 1,
  updatedAt: 1,
  status: "ready",
  error: null,
  inReadlist: true,
  favoritedAt: favorite ? 2 : null,
});
const collectionFeed: HomeFeedResource = {
  revision: 1, events: [], status: "ready", failure: null, sourceWarnings: [], updatedAtMs: 1,
  flash: { items: [], updatedAtMs: 1, failure: null },
  savedCollections: [{ savedAt: 100, event: {
    id: "event-apple", title: "苹果折叠手机", category: "科技", heat: 60, score: 60, reason: "已收藏",
    summary: "两家来源报道苹果新品", analysis: {
      title: "不用于显示的模型标题", category: "科技", summary: "折叠手机事件总结", sourceIds: ["rss:a", "wechat:b"],
      facts: [{ text: "已发布新品", sourceIds: ["rss:a"] }],
      implications: [{ text: "可能影响供应链", sourceIds: ["wechat:b"], confidence: "low" }],
      disagreements: [], questions: ["出货量待核实"], tags: [], importance: 60,
    },
    sources: [
      { id: "a", kind: "rss", sourceName: "行业媒体", title: "行业报道", url: "https://example.com/a", summary: "行业来源的摘要", publishedAt: 1 },
      { id: "b", kind: "wechat", sourceName: "科技公众号", title: "公众号报道", url: "https://example.com/b", summary: "公众号来源的摘要", publishedAt: 2, imageUrl: "https://example.com/photo.jpg" },
    ],
  } }],
};
const readFeed = vi.fn(async (_signal?: AbortSignal) => collectionFeed);
const feedbackFeed = vi.fn(async () => ({ ...collectionFeed, savedCollections: [] }));
const change = vi.fn(async () => {});
const save = vi.fn(async () => {});
const send = vi.fn(async (..._args: unknown[]) => {});
function SourceRow() {
  const library = useLibrary();
  return (
    <button
      onContextMenu={(event) =>
        library?.openSourceMenu(event, {
          kind: "rss",
          articleId: "new",
          canonicalUrl: "https://example.com/new",
        })
      }
    >
      来源资料
    </button>
  );
}
function HomeFeedUnsave() {
  const library = useLibrary();
  return (
    <button onClick={() => library?.receiveFeed({ ...collectionFeed, revision: 2, savedCollections: [] })}>
      首页取消收藏集合
    </button>
  );
}
const inspectManagedCopy = async (path: string): Promise<TurnAttachment | null> => ({ name: "transfer_123.pdf", path, kind: "file" });
function Harness({ composer = false, attachment = false, collections = false, noFavorites = false, startClosed = false, inspect = inspectManagedCopy }: { composer?: boolean; attachment?: boolean; collections?: boolean; noFavorites?: boolean; startClosed?: boolean; inspect?: (path: string) => Promise<TurnAttachment | null> }) {
  const [open, setOpen] = useState(!startClosed);
  const [items, setItems] = useState(attachment
    ? [{ ...item("A"), sourceKind: "file" as const, title: "original-report.pdf" }]
    : noFavorites
      ? [item("A")]
      : [item("A"), item("B", true)]);
  const binding: TransferStationBinding = {
    state: { ...initialTransferStationState(), loadStatus: "ready", items },
    actions: {
      add: vi.fn(),
      remove: vi.fn(),
      clear: vi.fn(),
      dismissFailure: vi.fn(),
      retry: vi.fn(),
      saveLibrary: save,
      resolve: async (id) => attachment ? ({
        kind: "attachment", path: "/managed/transfer_123.pdf",
      }) : ({
        kind: "quote",
        title: id,
        text: `${id} 原文与来源`,
      }),
      changeLibrary: async (ids, action, confirm) => {
        await change();
        setItems((old) =>
          old.flatMap((entry) => {
            if (!ids.includes(entry.id)) return [entry];
            const next = {
              ...entry,
              ...(action === "favorite"
                ? { favoritedAt: 10 }
                : action === "unfavorite"
                  ? { favoritedAt: null }
                  : { inReadlist: false }),
            };
            return next.inReadlist === false &&
              next.favoritedAt == null &&
              confirm
              ? []
              : [next];
          }),
        );
      },
    },
  };
  return (
    <LibraryProvider
      renderFilePreview={(_path, title) => <p>{title}</p>}
      binding={binding}
      readFeed={collections ? readFeed : undefined}
      feedbackFeed={collections ? feedbackFeed : undefined}
      onOpenLibrary={vi.fn()}
    >
      {open ? <LibraryView compact={composer} /> : null}
      <button onClick={() => setOpen(current => !current)}>切换资料库</button>
      <SourceRow />
      <HomeFeedUnsave />
      {composer ? (
        <Composer
          capabilities={[]}
          disabled={false}
          focusRevision={0}
          onPrewarm={async () => {}}
          onSend={send}
          onInspectAttachment={inspect}
          onResolveTransferStationItem={binding.actions.resolve}
        />
      ) : null}
    </LibraryProvider>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});
describe("library integration", () => {
  it("lists collections beside single favorites and sends every source as one removable quote", async () => {
    render(<Harness composer collections />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    const add = await screen.findByRole("button", { name: "加入对话 集合 苹果折叠手机" });
    expect(screen.getByText("B 研究资料")).toBeVisible();
    expect(screen.queryByRole("group", { name: "收藏类型" })).toBeNull();
    fireEvent.click(add);
    await screen.findByRole("button", { name: "移除引用" });
    expect(await screen.findByRole("button", { name: "取消加入 集合 苹果折叠手机" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "取消加入 集合 苹果折叠手机" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "移除引用" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "加入对话 集合 苹果折叠手机" }));
    await screen.findByRole("button", { name: "移除引用" });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(send).toHaveBeenCalled());
    const prompt = send.mock.calls[0][0];
    for (const text of ["收藏事件集合：苹果折叠手机", "折叠手机事件总结", "已发布新品 [1]", "可能影响供应链 [2]", "https://example.com/a", "https://example.com/b", "https://example.com/photo.jpg", "出货量待核实"]) expect(prompt).toContain(text);
    expect(change).not.toHaveBeenCalled();
    expect(feedbackFeed).not.toHaveBeenCalled();
  });
  it("adds a loaded collection without waiting for another feed read", async () => {
    render(<Harness composer collections />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    const add = await screen.findByRole("button", { name: "加入对话 集合 苹果折叠手机" });
    readFeed.mockImplementation(() => new Promise<HomeFeedResource>(() => {}));
    onTestFinished(() => { readFeed.mockImplementation(async () => collectionFeed); });
    fireEvent.click(add);
    expect(await screen.findByRole("button", { name: "移除引用" })).toBeVisible();
    expect(await screen.findByRole("button", { name: "取消加入 集合 苹果折叠手机" })).toHaveAttribute("aria-pressed", "true");
  });
  it("withdraws a collection from the sidebar once the home feed reports it removed", async () => {
    render(<Harness composer collections />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    await screen.findByRole("button", { name: "加入对话 集合 苹果折叠手机" });
    fireEvent.click(screen.getByRole("button", { name: "首页取消收藏集合" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "加入对话 集合 苹果折叠手机" })).toBeNull());
    expect(screen.queryByRole("button", { name: "移除引用" })).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps a newer home feed removal when an older sidebar read finishes later", async () => {
    let finishOldRead!: () => void;
    readFeed.mockImplementationOnce(() => new Promise<HomeFeedResource>(resolve => { finishOldRead = () => resolve(collectionFeed); }));
    render(<Harness composer collections />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    fireEvent.click(screen.getByRole("button", { name: "首页取消收藏集合" }));
    await act(async () => finishOldRead());
    expect(screen.queryByRole("button", { name: "加入对话 集合 苹果折叠手机" })).toBeNull();
  });
  it("stops calling the favorites list loading once a home feed snapshot answers it", async () => {
    readFeed.mockImplementation(() => new Promise<HomeFeedResource>(() => {}));
    onTestFinished(() => { readFeed.mockImplementation(async () => collectionFeed); });
    render(<Harness collections noFavorites />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    expect(screen.getByText("正在加载资料…")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "首页取消收藏集合" }));
    expect(await screen.findByText("还没有收藏")).toBeVisible();
    expect(readFeed).toHaveBeenCalledTimes(1);
  });
  it("keeps a successful home snapshot when the earlier library read later fails", async () => {
    let rejectOldRead!: () => void;
    readFeed.mockImplementationOnce(() => new Promise<HomeFeedResource>((_resolve, reject) => {
      rejectOldRead = () => reject(new Error("late read failure"));
    }));
    render(<Harness collections noFavorites />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    fireEvent.click(screen.getByRole("button", { name: "首页取消收藏集合" }));
    await act(async () => { rejectOldRead(); });
    expect(screen.getByText("还没有收藏")).toBeVisible();
    expect(screen.queryByText("集合暂时无法加载，请稍后重试。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "切换资料库" }));
    fireEvent.click(screen.getByRole("button", { name: "切换资料库" }));
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    expect(screen.queryByText("集合暂时无法加载，请稍后重试。")).toBeNull();
    expect(readFeed).toHaveBeenCalledTimes(1);
  });
  it("answers the favorites tab from the home feed snapshot without reading the feed again", async () => {
    render(<Harness collections noFavorites startClosed />);
    fireEvent.click(screen.getByRole("button", { name: "首页取消收藏集合" }));
    fireEvent.click(screen.getByRole("button", { name: "切换资料库" }));
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    expect(await screen.findByText("还没有收藏")).toBeVisible();
    expect(readFeed).not.toHaveBeenCalled();
  });
  it("keeps one saved collection read alive instead of restarting it on every visit", async () => {
    let finishRead!: () => void;
    readFeed.mockImplementationOnce(signal => new Promise<HomeFeedResource>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
      finishRead = () => resolve(collectionFeed);
    }));
    render(<Harness collections noFavorites />);
    fireEvent.click(screen.getByRole("button", { name: "切换资料库" }));
    fireEvent.click(screen.getByRole("button", { name: "切换资料库" }));
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    await act(async () => finishRead());
    expect(await screen.findByRole("button", { name: "取消收藏集合 苹果折叠手机" })).toBeVisible();
    expect(readFeed).toHaveBeenCalledTimes(1);
  });
  it("removes a collection from the same favorite list without touching single articles", async () => {
    render(<Harness collections />);
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    fireEvent.click(await screen.findByRole("button", { name: "取消收藏集合 苹果折叠手机" }));
    await waitFor(() => expect(screen.queryByText("苹果折叠手机")).toBeNull());
    expect(feedbackFeed).toHaveBeenCalledWith("event-apple", "unsave");
    expect(screen.getByText("B 研究资料")).toBeVisible();
    expect(change).not.toHaveBeenCalled();
  });
  it("shows the item as being added until the conversation accepts it", async () => {
    let finish!: () => void;
    const inspect = (path: string) => new Promise<TurnAttachment | null>(resolve => { finish = () => resolve({ name: "transfer_123.pdf", path, kind: "file" }); });
    render(<Harness composer attachment inspect={inspect} />);
    fireEvent.click(screen.getByRole("button", { name: "加入对话 original-report.pdf" }));
    expect(await screen.findByRole("button", { name: "正在加入 original-report.pdf" })).toBeDisabled();
    await act(async () => finish());
    expect(await screen.findByRole("button", { name: "取消加入 original-report.pdf" })).toBeEnabled();
  });
  it("keeps the original file label while sending the inspected managed copy", async () => {
    render(<Harness composer attachment />);
    fireEvent.click(screen.getByRole("button", { name: "加入对话 original-report.pdf" }));
    expect(await screen.findByRole("button", { name: "移除 original-report.pdf" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "移除 transfer_123.pdf" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith(
      "查看这些资料", [],
      [{ name: "transfer_123.pdf", path: "/managed/transfer_123.pdf", kind: "file" }],
      "high", "ask",
    ));
  });
  it("preserves favorites when removing Readlist membership and resets search on tab change", async () => {
    render(<Harness />);
    fireEvent.click(
      screen.getByRole("button", { name: "移出 Readlist B 研究资料" }),
    );
    await waitFor(() => expect(screen.queryByText("B 研究资料")).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    expect(screen.getByText("B 研究资料")).toBeVisible();
    expect(screen.queryByText("A 研究资料")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "搜索资料" }), {
      target: { value: "不存在" },
    });
    expect(screen.getByText("没有符合条件的资料")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Readlist/ }));
    expect(screen.getByRole("textbox", { name: "搜索资料" })).toHaveValue("");
  });
  it("confirms mixed bulk deletion once and cancellation preserves everything", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择全部资料" }));
    fireEvent.click(screen.getByRole("button", { name: "批量移出" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "1 份资料将由另一归属保留，1 份资料将从资料库彻底删除",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "批量移出" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(screen.queryByText("A 研究资料")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: /收藏/ }));
    expect(screen.getByText("B 研究资料")).toBeVisible();
  });
  it("synchronizes sidebar and Composer reference removal without changing membership", async () => {
    render(<Harness composer />);
    fireEvent.click(
      screen.getByRole("button", { name: "加入对话 A 研究资料" }),
    );
    await screen.findByRole("button", { name: "移除引用" });
    expect(
      await screen.findByRole("button", { name: "取消加入 A 研究资料" }),
    ).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(
      screen.getByRole("button", { name: "取消加入 A 研究资料" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "移除引用" })).toBeNull(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "加入对话 A 研究资料" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "移除引用" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "加入对话 A 研究资料" }),
      ).toHaveAttribute("aria-pressed", "false"),
    );
    expect(change).not.toHaveBeenCalled();
  });
  it("saves a source as both Readlist and favorite through its context menu", async () => {
    render(<Harness />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "来源资料" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "收藏" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        {
          kind: "rss",
          articleId: "new",
          canonicalUrl: "https://example.com/new",
        },
        true,
        undefined,
      ),
    );
  });
});
