import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationItem } from "./ConversationItem";
import type { EvidenceReference } from "../evidence/evidence-reference";
import { parseEvidenceHref } from "../evidence/evidence-reference";
import { previewTargetFromPathLink } from "../preview/preview-format";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const evidence: EvidenceReference = {
  version: 1,
  title: "年度报告",
  quote: "利润为 12 百万元",
  period: "FY2025",
  unit: "million",
  currency: "CNY",
  source: {
    type: "artifact",
    path: "input/report.pdf",
    digest: "a".repeat(64),
    page: 2,
  },
};
const href = (reference: unknown) =>
  `cata-evidence:${encodeURIComponent(JSON.stringify(reference))}`;
const item = (reference: unknown = evidence) => ({
  id: "reply",
  kind: "agentMessage" as const,
  state: "completed" as const,
  text: `利润为 [12 百万元](${href(reference)})。另一个未引用的数字 12。 [网页](https://example.com/) [模型](/workspace/model.xlsx)`,
});
const snapshot = {
  path: "/immutable/report.pdf",
  digest: "a".repeat(64),
  hasNewerVersion: false,
};

it("renders malformed and partial citations without leaking their payload or breaking the following table", () => {
  const text = 'Email [91.7%](<cata-evidence:%7B%22source%22%3A%broken>)。\n\n| 渠道 | 结论 |\n| --- | --- |\n| Email | 未达标 |';
  const view = render(<ConversationItem item={{ ...item(), text }} surface="main" threadId="owned" turnState="completed" />);
  expect(view.container.textContent).toContain("91.7%");
  expect(screen.getByText("来源暂不可用")).toBeVisible();
  expect(view.container.textContent).not.toContain("%7B");
  expect(view.container.textContent).not.toContain("cata-evidence");
  expect(screen.getByRole("table")).toBeVisible();
  expect(screen.queryAllByRole("link")).toHaveLength(0);
});

it("uses the Runtime's 16384-character destination limit without exposing uncapturable links", () => {
  const remaining = 16_384 - href({ ...evidence, quote: "" }).length;
  const quote =
    "利".repeat(Math.floor(remaining / 9)) + "x".repeat(remaining % 9);
  const atLimit = { ...evidence, quote };
  const overLimit = { ...evidence, quote: `${quote}x` };
  expect(quote.length).toBeLessThan(2000);
  expect(href(atLimit)).toHaveLength(16_384);
  expect(parseEvidenceHref(href(atLimit))).toEqual(atLimit);
  expect(parseEvidenceHref(href(overLimit))).toBeNull();
  const view = render(
    <ConversationItem
      item={item(atLimit)}
      threadId="owned"
      turnState="completed"
      surface="main"
    />,
  );
  expect(screen.getByRole("link", { name: "12 百万元" })).toBeInTheDocument();
  view.rerender(
    <ConversationItem
      item={item(overLimit)}
      threadId="owned"
      turnState="completed"
      surface="main"
    />,
  );
  expect(screen.queryByRole("link", { name: "12 百万元" })).toBeNull();
});

it.each(["main", "side"] as const)(
  "opens a cited number via the immutable snapshot on the %s surface",
  async (surface) => {
    const resolve = vi.fn(async () => snapshot),
      open = vi.fn();
    vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
    render(
      <ConversationItem
        item={item()}
        surface={surface}
        threadId="owned"
        turnState="completed"
        onOpenFilePath={open}
      />,
    );
    const link = screen.getByRole("link", { name: "12 百万元" });
    expect(link).toHaveAttribute("href", href(evidence));
    expect(link).not.toHaveAttribute("data-file-path");
    expect(link).not.toHaveAttribute("data-inapp-link");
    expect(screen.getByRole("link", { name: "网页" })).toHaveAttribute(
      "data-inapp-link",
      "true",
    );
    expect(screen.getByRole("link", { name: "模型" })).toHaveAttribute(
      "data-file-path",
      "/workspace/model.xlsx",
    );
    fireEvent.click(link);
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(resolve).toHaveBeenCalledWith("owned", {
      version: 1,
      path: "input/report.pdf",
      digest: "a".repeat(64),
    });
    expect(previewTargetFromPathLink(open.mock.calls[0][0])).toMatchObject({
      path: "/immutable/report.pdf",
      evidence: {
        title: "年度报告",
        quote: evidence.quote,
        page: 2,
        digest: "a".repeat(64),
      },
    });
  },
);

it("links a computed result to the model formula cell and retains its original snapshot when a newer one exists", async () => {
  const model = {
    ...evidence,
    quote: "12",
    source: {
      type: "artifact",
      path: "models/model.xlsx",
      digest: "a".repeat(64),
      table: { sheet: "Summary", row: 3, column: 2 },
    },
  };
  const resolve = vi.fn(async () => ({
      ...snapshot,
      path: "/immutable/model.xlsx",
      hasNewerVersion: true,
    })),
    open = vi.fn();
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  const tableItem = {
    ...item(model),
    text: `| 指标 | 计算结果 |\n| --- | --- |\n| 利润 | [12 百万元](${href(model)}) |`,
  };
  render(
    <ConversationItem
      item={tableItem}
      surface="main"
      threadId="owned"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  expect(screen.getByRole("cell", { name: "12 百万元" })).toContainElement(
    screen.getByRole("link", { name: "12 百万元" }),
  );
  fireEvent.click(screen.getByRole("link", { name: "12 百万元" }));
  await screen.findByText("已打开引用时的旧快照");
  expect(previewTargetFromPathLink(open.mock.calls[0][0])).toMatchObject({
    path: "/immutable/model.xlsx",
    evidence: {
      table: model.source.table,
      quote: "12",
      digest: "a".repeat(64),
    },
  });
});

it("waits for completion and disables unavailable artifacts", async () => {
  const resolve = vi.fn(async () => snapshot),
    open = vi.fn();
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  const view = render(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="owned"
      turnState="inProgress"
      onOpenFilePath={open}
    />,
  );
  fireEvent.click(screen.getByRole("link", { name: "12 百万元" }));
  expect(screen.getByText("待任务完成后定位")).toBeInTheDocument();
  expect(resolve).not.toHaveBeenCalled();
  view.rerender(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="owned"
      turnState="failed"
      onOpenFilePath={open}
    />,
  );
  fireEvent.click(screen.getByRole("link", { name: "12 百万元" }));
  expect(screen.getByText("来源快照不可用")).toBeInTheDocument();
  expect(resolve).not.toHaveBeenCalled();
  view.rerender(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="owned"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  fireEvent.click(screen.getByRole("link", { name: "12 百万元" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
});

it("allows retry without ever opening the model path or a mismatched digest", async () => {
  const resolve = vi
    .fn()
    .mockRejectedValueOnce(new Error("snapshot expired"))
    .mockResolvedValueOnce({ ...snapshot, digest: "b".repeat(64) })
    .mockResolvedValue(snapshot);
  const open = vi.fn();
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  render(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="owned"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  const link = screen.getByRole("link", { name: "12 百万元" });
  fireEvent.click(link);
  await screen.findByText("来源快照不可用，点击重试");
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(link);
  await screen.findByText("来源快照不可用，点击重试");
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(link);
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(open.mock.calls[0][0]).toMatch(
    /^\/immutable\/report.pdf#cata-evidence=/,
  );
});

it("discards an in-flight resolution after switching tasks", async () => {
  let complete!: (value: typeof snapshot) => void;
  const resolve = vi.fn(
      () =>
        new Promise<typeof snapshot>((done) => {
          complete = done;
        }),
    ),
    open = vi.fn();
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  const view = render(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="old"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  fireEvent.click(screen.getByRole("link", { name: "12 百万元" }));
  expect(screen.getByRole("link", { name: "12 百万元" })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  view.rerender(
    <ConversationItem
      item={item()}
      surface="main"
      threadId="new"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  await act(async () => complete(snapshot));
  expect(open).not.toHaveBeenCalled();
});

it("rejects malformed/executable evidence and never treats the scheme as an image or file URL", () => {
  const resolve = vi.fn(),
    open = vi.fn();
  vi.stubGlobal("catalystDesktop", { evidence: { resolve } });
  for (const invalid of [
    { ...evidence, source: { ...evidence.source, path: "../report.pdf" } },
    { ...evidence, source: { type: "web", url: "javascript:alert(1)" } },
    { ...evidence, source: { ...evidence.source, digest: "bad" } },
  ]) {
    expect(parseEvidenceHref(href(invalid))).toBeNull();
    const view = render(
      <ConversationItem
        item={item(invalid)}
        surface="main"
        threadId="owned"
        turnState="completed"
        onOpenFilePath={open}
      />,
    );
    expect(screen.queryByRole("link", { name: "12 百万元" })).toBeNull();
    view.unmount();
  }
  expect(parseEvidenceHref("cata-evidence:%broken")).toBeNull();
  render(
    <ConversationItem
      item={{ ...item(), text: `![not an image](${href(evidence)})` }}
      surface="main"
      threadId="owned"
      turnState="completed"
      onOpenFilePath={open}
    />,
  );
  expect(screen.queryByRole("img")).toBeNull();
  expect(resolve).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});
