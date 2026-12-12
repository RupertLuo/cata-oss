import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationItem } from "../conversation/ConversationItem";
import { EvidenceGroup } from "./EvidenceGroup";
import type { EvidenceReference } from "./evidence-reference";
import type { EvidenceReviewStatus } from "./evidence-review";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const refs: EvidenceReference[] = Array.from({ length: 23 }, (_, index) => ({
  version: 1,
  title: `指标 ${index + 1}`,
  quote: String(index + 1),
  source: {
    type: "artifact",
    path: `sources/file-${index % 3}.xlsx`,
    digest: String((index % 3) + 1).repeat(64),
    table: { sheet: "记录", row: index + 2, column: 3 },
  },
}));
function status(
  path: string,
  digest: string,
  reviewed = path.endsWith("0.xlsx"),
): EvidenceReviewStatus {
  return {
    artifactId: path,
    digest,
    hasNewerVersion: false,
    hasOtherVersions: false,
    review: {
      artifactId: path,
      digest,
      revision: 1,
      reviewed,
      updatedAt: reviewed ? 123 : null,
    },
  };
}
const fence = (ref: EvidenceReference) =>
  `\n\n\`\`\`cata-evidence\n${JSON.stringify(ref)}\n\`\`\``;

it("folds 23 citations into three files, deduplicates review reads, and preserves direct numeric and exact citation links", async () => {
  const read = vi.fn(async (_thread, source) =>
    status(source.path, source.digest),
  );
  const resolve = vi.fn(async (_thread, source) => ({
    path: `/snapshot/${source.path}`,
    digest: source.digest,
  }));
  const setReviewed = vi.fn(async (_thread, source, request) =>
    status(source.path, source.digest, request.reviewed),
  );
  vi.stubGlobal("catalystDesktop", {
    evidence: { status: read, resolve, setReviewed },
  });
  const open = vi.fn();
  const number = `[1](<cata-evidence:${encodeURIComponent(JSON.stringify(refs[0]))}>)`;
  render(
    <ConversationItem
      item={{
        id: "reply",
        kind: "agentMessage",
        state: "completed",
        text: `结果 ${number}。${refs.map(fence).join("")}`,
      }}
      threadId="owned"
      turnState="completed"
      surface="main"
      onOpenFilePath={open}
    />,
  );
  const toggle = screen.getByRole("button", { name: /来源 3 份 · 23 处引用/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryAllByRole("complementary")).toHaveLength(0);
  await screen.findByText("已人工核对 1/3");
  expect(read).toHaveBeenCalledTimes(3);
  fireEvent.click(screen.getByRole("link", { name: "1" }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  fireEvent.click(toggle);
  expect(screen.getAllByRole("complementary")).toHaveLength(3);
  expect(read).toHaveBeenCalledTimes(3);
  const citation = screen.getByRole("link", {
    name: /指标 17 · 记录 · 第 18 行第 3 列/,
  });
  fireEvent.click(citation);
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  const anchor = JSON.parse(
    decodeURIComponent(open.mock.calls[1][0].split("#cata-evidence=")[1]),
  );
  expect(anchor).toMatchObject({
    quote: "17",
    table: { sheet: "记录", row: 18, column: 3 },
    digest: "2".repeat(64),
  });
  fireEvent.click(screen.getAllByRole("button", { name: "标记人工已核对" })[0]);
  await screen.findByText("已人工核对 2/3");
  expect(setReviewed).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(3);
});

it("preserves prose boundaries between separate source groups", async () => {
  render(
    <ConversationItem
      item={{
        id: "reply",
        kind: "agentMessage",
        state: "completed",
        text: `第一段${fence(refs[0])}\n\n第二段的解释${fence(refs[1])}`,
      }}
      threadId="owned"
      turnState="completed"
      surface="main"
    />,
  );
  expect(
    screen.getAllByRole("button", { name: /来源 1 份 · 1 处引用/ }),
  ).toHaveLength(2);
  expect(screen.getByText("第二段的解释")).toBeInTheDocument();
});

it("keeps failed review reads unknown and reuses retry without fabricating reviewed counts", async () => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(status("sources/file-0.xlsx", "1".repeat(64), true));
  vi.stubGlobal("catalystDesktop", {
    evidence: { status: read, setReviewed: vi.fn() },
  });
  render(
    <EvidenceGroup
      references={[refs[0], refs[3]]}
      threadId="owned"
      ready
      unavailable={false}
    />,
  );
  await screen.findByText("已核对 0 · 部分状态未知");
  fireEvent.click(screen.getByRole("button", { name: /来源 1 份 · 2 处引用/ }));
  expect(read).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
  await screen.findByText("已人工核对 1/1");
  expect(read).toHaveBeenCalledTimes(2);
});

it("ignores old-thread review responses and keeps unfinished evidence unavailable", async () => {
  let finishOld!: (status: EvidenceReviewStatus) => void;
  const read = vi.fn((thread: string) =>
    thread === "old"
      ? new Promise<EvidenceReviewStatus>((resolve) => {
          finishOld = resolve;
        })
      : Promise.resolve(status("sources/file-0.xlsx", "1".repeat(64), false)),
  );
  vi.stubGlobal("catalystDesktop", {
    evidence: { status: read, setReviewed: vi.fn() },
  });
  const view = render(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="old"
      ready
      unavailable={false}
    />,
  );
  view.rerender(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="new"
      ready
      unavailable={false}
    />,
  );
  await screen.findByText("已人工核对 0/1");
  await act(async () =>
    finishOld(status("sources/file-0.xlsx", "1".repeat(64), true)),
  );
  expect(screen.getByText("已人工核对 0/1")).toBeInTheDocument();
  view.rerender(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="new"
      ready={false}
      unavailable
      onOpenFilePath={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: /来源 1 份 · 1 处引用/ }));
  expect(
    within(screen.getByRole("region", { name: "引用来源" })).getByRole("link", {
      name: /指标 1/,
    }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(read).toHaveBeenCalledTimes(2);
});

it("applies a successful review response while folded without refetching or reopening the section", async () => {
  let finishSave!: (value: EvidenceReviewStatus) => void;
  const read = vi.fn(async () =>
    status("sources/file-0.xlsx", "1".repeat(64), false),
  );
  const save = vi.fn(
    () =>
      new Promise<EvidenceReviewStatus>((resolve) => {
        finishSave = resolve;
      }),
  );
  vi.stubGlobal("catalystDesktop", {
    evidence: { status: read, setReviewed: save },
  });
  render(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="owned"
      ready
      unavailable={false}
    />,
  );
  await screen.findByText("已人工核对 0/1");
  const toggle = screen.getByRole("button", { name: /来源 1 份 · 1 处引用/ });
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: "标记人工已核对" }));
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("complementary")).toBeNull();
  await act(async () =>
    finishSave(status("sources/file-0.xlsx", "1".repeat(64), true)),
  );
  await screen.findByText("已人工核对 1/1");
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(
    screen.getByRole("button", { name: "撤销人工核对" }),
  ).toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
});

it("discards a retained review response when the task changes during save", async () => {
  let finishSave!: (value: EvidenceReviewStatus) => void;
  const read = vi.fn(async () =>
    status("sources/file-0.xlsx", "1".repeat(64), false),
  );
  vi.stubGlobal("catalystDesktop", {
    evidence: {
      status: read,
      setReviewed: vi.fn(
        () =>
          new Promise<EvidenceReviewStatus>((resolve) => {
            finishSave = resolve;
          }),
      ),
    },
  });
  const view = render(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="old"
      ready
      unavailable={false}
    />,
  );
  await screen.findByText("已人工核对 0/1");
  const toggle = screen.getByRole("button", { name: /来源 1 份 · 1 处引用/ });
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole("button", { name: "标记人工已核对" }));
  fireEvent.click(toggle);
  view.rerender(
    <EvidenceGroup
      references={[refs[0]]}
      threadId="new"
      ready
      unavailable={false}
    />,
  );
  await screen.findByText("已人工核对 0/1");
  await act(async () =>
    finishSave(status("sources/file-0.xlsx", "1".repeat(64), true)),
  );
  expect(screen.getByText("已人工核对 0/1")).toBeInTheDocument();
  expect(screen.queryByRole("complementary", { hidden: true })).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});
