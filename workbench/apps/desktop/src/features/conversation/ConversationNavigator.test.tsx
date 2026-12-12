import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ArtifactResource } from "../../local-backend/contracts";
import type { DeliverableTurnGroup } from "../artifacts/artifact-model";
import { ConversationNavigator } from "./ConversationNavigator";

const artifact: ArtifactResource = {
  id: "artifact-1",
  digest: "a".repeat(64),
  name: "report.pdf",
  size: 2048,
  mimeType: "application/pdf",
  materializedPath: "/artifacts/report.pdf",
  sourceRelativePath: "report.pdf",
  captureKind: "autoCreated",
  completionStatus: "complete",
  createdAt: 10,
  finalizedAt: 11,
  provenance: {
    threadId: "thread-1",
    turnId: "turn-1",
    quickstartId: null,
    configVersion: null,
    skillReleases: [],
  },
};

const deliverableGroups: DeliverableTurnGroup[] = [{
  turnId: "turn-1",
  turnNumber: 1,
  deliverables: [{
    artifact,
    key: "d:/work/report.pdf",
    name: "report.pdf",
    path: "D:/work/report.pdf",
    turnId: "turn-1",
  }],
}];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ConversationNavigator", () => {
  it("opens mutually exclusive history and artifact popovers", async () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(520);
    const locate = vi.fn();
    const open = vi.fn(async () => undefined);
    const download = vi.fn(async () => undefined);
    render(
      <ConversationNavigator
        deliverableGroups={deliverableGroups}
        instructions={[
          { id: "user-1", sequence: 1, text: "分析行业报告" },
          { id: "user-2", sequence: 2, text: "生成一页摘要" },
        ]}
        onDownloadArtifact={download}
        onLocateInstruction={locate}
        onOpenFilePath={open}
      />,
    );

    const history = screen.getByRole("button", { name: "历史指令" });
    expect(history).toHaveTextContent("历史2");
    expect(history).toHaveAttribute("title", "查看并定位 2 条历史指令");
    expect(history).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(history);
    expect(history).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "历史指令" })).toBeVisible();
    });
    const historyScroll = screen.getByRole("region", { name: "历史指令" })
      .querySelector<HTMLElement>(".conversation-navigator-scroll");
    await waitFor(() => expect(historyScroll?.scrollTop).toBe(520));
    const instructionButtons = screen.getAllByRole("button", { name: /定位到指令/ });
    expect(instructionButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "定位到指令 1：分析行业报告",
      "定位到指令 2：生成一页摘要",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "定位到指令 2：生成一页摘要" }));
    expect(locate).toHaveBeenCalledWith("user-2");
    expect(screen.queryByRole("region", { name: "历史指令" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "对话文件" }));
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "对话产物" })).toBeVisible();
    });
    fireEvent.click(screen.getByRole("button", { name: "打开 report.pdf" }));
    // The live file at the linked path, not the frozen capture.
    expect(open).toHaveBeenCalledWith("D:/work/report.pdf");
    fireEvent.click(screen.getByRole("button", { name: "下载 report.pdf" }));
    expect(download).toHaveBeenCalledWith(artifact);
  });

  it("keeps empty entry points visible without opening a popover", () => {
    render(
      <ConversationNavigator
        deliverableGroups={[]}
        instructions={[]}
        onDownloadArtifact={vi.fn()}
        onLocateInstruction={vi.fn()}
      />,
    );

    const history = screen.getByRole("button", { name: "历史指令" });
    const artifacts = screen.getByRole("button", { name: "对话文件" });
    expect(history).toBeVisible();
    expect(artifacts).toBeVisible();
    expect(history).toBeDisabled();
    expect(artifacts).toBeDisabled();
    fireEvent.click(history);
    expect(screen.queryByRole("region", { name: "历史指令" })).not.toBeInTheDocument();
    fireEvent.click(artifacts);
    expect(screen.queryByRole("region", { name: "对话产物" })).not.toBeInTheDocument();
  });

  it("keeps the controls in the remounted toolbar and restores focus after Escape", async () => {
    function ToolbarFixture() {
      const target = useRef<HTMLDivElement>(null);
      const [revision, setRevision] = useState(0);
      return (
        <>
          <header data-testid="toolbar" key={revision}><div ref={target} /></header>
          <main data-testid="chat-body">
            <ConversationNavigator
              containerRef={target}
              deliverableGroups={deliverableGroups}
              instructions={[{ id: "user-1", sequence: 1, text: "研究报告" }]}
              onDownloadArtifact={vi.fn()}
              onLocateInstruction={vi.fn()}
            />
          </main>
          <button onClick={() => setRevision((value) => value + 1)}>重新挂载工具区</button>
        </>
      );
    }
    render(<ToolbarFixture />);
    const oldToolbar = screen.getByTestId("toolbar");
    expect(within(oldToolbar).getByRole("button", { name: "对话文件" })).toHaveTextContent("文件1");
    expect(within(screen.getByTestId("chat-body")).queryByRole("group", { name: "对话导航" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新挂载工具区" }));
    expect(oldToolbar).not.toBeInTheDocument();
    const history = within(screen.getByTestId("toolbar")).getByRole("button", { name: "历史指令" });
    history.focus();
    fireEvent.click(history);
    const region = await screen.findByRole("region", { name: "历史指令" });
    expect(document.getElementById(history.getAttribute("aria-controls")!)).toContainElement(region);
    fireEvent.keyDown(region, { key: "Escape" });
    await waitFor(() => expect(history).toHaveAttribute("aria-expanded", "false"));
    await waitFor(() => expect(history).toHaveFocus());
    expect(screen.getAllByRole("button", { name: "历史指令" })).toHaveLength(1);
    fireEvent.click(history);
    expect(history).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(history, { pointerType: "mouse", button: 0 });
    fireEvent.click(history);
    await waitFor(() => expect(history).toHaveAttribute("aria-expanded", "false"));
  });

  it("offers a local retry when artifact loading fails", () => {
    const retry = vi.fn();
    render(
      <ConversationNavigator
        artifactLoadFailed
        deliverableGroups={[]}
        instructions={[]}
        onDownloadArtifact={vi.fn()}
        onLocateInstruction={vi.fn()}
        onRetryArtifacts={retry}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "文件加载失败" }));
    expect(screen.getByRole("alert")).toHaveTextContent("产物加载失败");
    fireEvent.click(screen.getByRole("button", { name: "重试加载产物" }));
    expect(retry).toHaveBeenCalledOnce();
  });
});
