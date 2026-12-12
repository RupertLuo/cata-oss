// Renderer flow with an owned preload fixture; no native files or real account.
// Proves explicit draft import, retry and retired-session handling, not macOS UI.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SharedFilesInbox } from "./SharedFilesInbox";
import type { TurnAttachment } from "../../local-backend/contracts";
import type { SharedBatch } from "../../platform/share-inbox";

const attachments: TurnAttachment[] = [{ name: "项目预算讨论.txt", path: "/fixture/项目预算讨论.txt", kind: "file" }];
const original = window.catalystDesktop;
afterEach(() => { cleanup(); window.catalystDesktop = original; });
function bridge() {
  const shareInbox = {
    list: vi.fn(async (): Promise<SharedBatch[]> => [{ id: "batch", title: "项目预算讨论", preview: "小林 · 2026年9月23日 08:44\n周五确认。", messageCount: 1, expanded: true, files: [{ name: "项目预算讨论.txt", size: 81 }], imported: false }]),
    attachments: vi.fn(async () => attachments), acknowledge: vi.fn(async () => {}),
    reveal: vi.fn(async () => {}), settings: vi.fn(async () => {}), onChange: vi.fn(() => () => {}),
  };
  window.catalystDesktop = { ...original, shareInbox };
  return shareInbox;
}

it("receives a share without starting a turn and imports only after the user's click", async () => {
  const native = bridge();
  const onImport = vi.fn();
  render(<SharedFilesInbox enabled onImport={onImport} />);
  const add = await screen.findByRole("button", { name: "加入新任务草稿" });
  expect(screen.getByRole("heading", { name: "聊天记录已就绪" })).toBeInTheDocument();
  expect(screen.getByText("项目预算讨论.txt")).toBeInTheDocument();
  expect(screen.getByText(/周五确认/u)).toBeInTheDocument();
  expect(onImport).not.toHaveBeenCalled();
  fireEvent.click(add);
  await waitFor(() => expect(native.acknowledge).toHaveBeenCalledWith("batch"));
  expect(onImport).toHaveBeenCalledExactlyOnceWith(attachments, null);
});

it("shows fallback and keeps the original archive available when expansion fails", async () => {
  const native = bridge();
  native.list.mockResolvedValue([{ id: "zip", title: "Zip archive.zip", files: [{ name: "Zip archive.zip", size: 100 }], imported: false, warning: "暂时无法自动解压，可以将原始压缩包加入任务。" }]);
  render(<SharedFilesInbox enabled onImport={vi.fn()} />);
  expect(await screen.findByText(/暂时无法自动解压/u)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "加入新任务草稿" })).toBeEnabled();
});

it("keeps an unsuccessful draft import pending and allows retry", async () => {
  const native = bridge();
  const onImport = vi.fn().mockImplementationOnce(() => { throw new Error("附件已满"); });
  render(<SharedFilesInbox enabled onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "加入新任务草稿" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("附件已满");
  expect(native.acknowledge).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "加入新任务草稿" }));
  await waitFor(() => expect(native.acknowledge).toHaveBeenCalledOnce());
});

it("does not import an in-flight read after the receiving session is retired", async () => {
  const native = bridge();
  let finish!: (value: TurnAttachment[]) => void;
  native.attachments.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const onImport = vi.fn();
  const view = render(<SharedFilesInbox enabled onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "加入新任务草稿" }));
  view.rerender(<SharedFilesInbox enabled={false} onImport={onImport} />);
  finish(attachments);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onImport).not.toHaveBeenCalled();
  expect(native.acknowledge).not.toHaveBeenCalled();
});

const targets = [{ id: "current", title: "当前讨论", project: "产品" }, { id: "other", title: "客户回访", project: "销售" }];

it("defaults to the current conversation without creating a new task", async () => {
  const native = bridge();
  const onImport = vi.fn();
  render(<SharedFilesInbox enabled threads={targets} currentThreadId="current" onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "加入所选对话" }));
  await waitFor(() => expect(native.acknowledge).toHaveBeenCalledOnce());
  expect(onImport).toHaveBeenCalledExactlyOnceWith(attachments, "current");
});

it("searches by project and adds files to the explicitly chosen conversation", async () => {
  bridge();
  const onImport = vi.fn();
  render(<SharedFilesInbox enabled threads={targets} currentThreadId="current" onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "选择目标对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索目标对话" }), { target: { value: "销售" } });
  expect(screen.queryByRole("button", { name: /当前讨论.*产品/u })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /客户回访.*销售/u }));
  fireEvent.click(screen.getByRole("button", { name: "加入所选对话" }));
  await waitFor(() => expect(onImport).toHaveBeenCalledExactlyOnceWith(attachments, "other"));
});

it("can choose a new task while viewing an existing conversation", async () => {
  bridge();
  const onImport = vi.fn();
  render(<SharedFilesInbox enabled threads={targets} currentThreadId="current" onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "选择目标对话" }));
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  fireEvent.click(screen.getByRole("button", { name: "加入新任务草稿" }));
  await waitFor(() => expect(onImport).toHaveBeenCalledExactlyOnceWith(attachments, null));
});

it("does not acknowledge or redirect a share if its selected conversation disappears during attachment loading", async () => {
  const native = bridge();
  let finish!: (value: TurnAttachment[]) => void;
  native.attachments.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const onImport = vi.fn();
  const view = render(<SharedFilesInbox enabled threads={targets} currentThreadId="current" onImport={onImport} />);
  fireEvent.click(await screen.findByRole("button", { name: "加入所选对话" }));
  view.rerender(<SharedFilesInbox enabled threads={[targets[1]]} currentThreadId="other" onImport={onImport} />);
  finish(attachments);
  expect(await screen.findByRole("alert")).toHaveTextContent("该对话暂不可用");
  expect(onImport).not.toHaveBeenCalled();
  expect(native.acknowledge).not.toHaveBeenCalled();
});
