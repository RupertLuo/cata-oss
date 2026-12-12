// Boundary: Workbench Renderer artifact surface verification; uses projected resources and never invokes Runtime or Local Backend services.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ArtifactResource } from "../../local-backend/contracts";
import { LocalApiError } from "../../local-backend/local-api-error";
import { ArtifactSurface } from "./ArtifactSurface";
import type { Deliverable, DeliverableTurnGroup } from "./artifact-model";
import { readTransferSource } from "../../platform/transfer-station-drag";

afterEach(cleanup);

const artifact: ArtifactResource = {
  id: "artifact-1", digest: "a".repeat(64), name: "report.md", size: 12,
  mimeType: "text/markdown", createdAt: 10,
  sourceRelativePath: "report.md", captureKind: "autoCreated",
  completionStatus: "incomplete", finalizedAt: 11,
  materializedPath: "/app-data/artifacts/thread-1/turn-1/artifact-1/report.md",
  provenance: {
    threadId: "thread-1", turnId: "turn-1", quickstartId: null,
    configVersion: null, skillReleases: [], },
};

const deliverable = (overrides: Partial<Deliverable> = {}): Deliverable => ({
  artifact,
  key: "d:/work/report.md",
  name: "report.md",
  path: "D:/work/report.md",
  turnId: "turn-1",
  ...overrides,
});

const groups = (...deliverables: Deliverable[]): DeliverableTurnGroup[] => [
  { turnId: "turn-1", turnNumber: 1, deliverables },
];

describe("ArtifactSurface", () => {
  it("lists the linked files under a readable turn heading", async () => {
    const download = vi.fn(async () => ({ status: "saved" as const, path: "/tmp/report.md" }));
    render(<ArtifactSurface groups={groups(deliverable())} onDownload={download} />);

    expect(screen.getByText(/未完成/)).toBeVisible();
    expect(screen.getByRole("button", { name: "打开 report.md" })
      .querySelector(".file-type-icon"))
      .toHaveAttribute("data-file-icon", "markdown");

    expect(screen.queryByRole("region", { name: "产物预览" })).not.toBeInTheDocument();
    // The raw turn id is an internal handle; the heading counts turns instead.
    expect(screen.getByText("第 1 轮")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "下载 report.md" }));
    await waitFor(() => expect(download).toHaveBeenCalledWith(artifact));
  });

  it("opens the live file even when a frozen capture backs the row", async () => {
    // The capture is a point-in-time copy; opening it showed stale — sometimes empty — content for
    // a file the agent had since rewritten. The link's path is the deliverable, so open that.
    const openFilePath = vi.fn(async () => undefined);
    const download = vi.fn(async () => ({ status: "saved" as const, path: "/tmp/model.xlsx" }));

    render(
      <ArtifactSurface
        groups={groups(deliverable({
          artifact: { ...artifact, id: "artifact-office", name: "model.xlsx" },
          key: "d:/work/model.xlsx",
          name: "model.xlsx",
          path: "D:/work/model.xlsx",
        }))}
        onDownload={download}
        onOpenFilePath={openFilePath}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开 model.xlsx" }));
    await waitFor(() => expect(openFilePath).toHaveBeenCalledWith("D:/work/model.xlsx"));
    // The frozen copy still backs the download, which is the one thing it is good for.
    expect(screen.getAllByRole("button", { name: "下载 model.xlsx" })).toHaveLength(1);
  });

  it("opens an unbacked link by path and offers no download for it", async () => {
    const openFilePath = vi.fn(async () => undefined);
    render(
      <ArtifactSurface
        groups={groups(deliverable({ artifact: undefined }))}
        onDownload={vi.fn(async () => undefined)}
        onOpenFilePath={openFilePath}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "打开 report.md" }));
    await waitFor(() => expect(openFilePath).toHaveBeenCalledWith("D:/work/report.md"));
    // No frozen copy to save, so the row falls back to the right-click file actions.
    expect(screen.queryByRole("button", { name: "下载 report.md" })).not.toBeInTheDocument();
  });

  it("drags completed live paths but not incomplete captures", () => {
    const values = new Map<string, string>();
    const setDragImage = vi.fn();
    const dataTransfer = {
      effectAllowed: "uninitialized",
      get types() { return [...values.keys()]; },
      getData: (type: string) => values.get(type) ?? "",
      setData: (type: string, value: string) => values.set(type, value),
      setDragImage,
    } as unknown as DataTransfer;
    const view = render(
      <ArtifactSurface
        groups={groups(
          deliverable(),
          deliverable({
            artifact: { ...artifact, id: "complete", completionStatus: "complete" },
            key: "d:/work/final.pdf",
            name: "final.pdf",
            path: "D:/work/final.pdf",
          }),
        )}
        onDownload={vi.fn(async () => undefined)}
      />,
    );
    const rows = [...view.container.querySelectorAll(".artifact-row")];
    expect(rows[0]).toHaveAttribute("draggable", "false");
    expect(rows[1]).toHaveAttribute("draggable", "true");
    fireEvent.dragStart(rows[1], { dataTransfer });
    expect(readTransferSource(dataTransfer)).toEqual({
      kind: "file",
      absolutePath: "D:/work/final.pdf",
    });
    expect(setDragImage).toHaveBeenCalledTimes(1);
    expect(setDragImage.mock.calls[0]?.[0]).toHaveTextContent("final.pdf文件");
  });

  it("says the conversation has no deliverables rather than blaming intermediates", () => {
    render(<ArtifactSurface groups={[]} onDownload={vi.fn(async () => undefined)} />);
    expect(screen.getByText("这条对话还没有产物。")).toBeVisible();
  });

  it("keeps the newer download diagnostic when failures settle in reverse", async () => {
    let rejectOlder!: (error: unknown) => void;
    let rejectNewer!: (error: unknown) => void;
    const download = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOlder = reject; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectNewer = reject; }));
    render(<ArtifactSurface groups={groups(deliverable())} onDownload={download} />);
    const button = screen.getByRole("button", { name: "下载 report.md" });
    fireEvent.click(button);
    fireEvent.click(button);

    rejectNewer(new LocalApiError(0, {
      code: "newer_save_failed",
      message: "Newer save failed.",
      diagnostic: { source: "native", rawCode: null, rawMessage: "newer destination denied", rawAction: null },
    }));
    expect(await screen.findByRole("alert")).toHaveAttribute("data-error-code", "newer_save_failed");
    rejectOlder(new LocalApiError(0, {
      code: "older_save_failed",
      message: "Older save failed.",
      diagnostic: { source: "native", rawCode: null, rawMessage: "older destination denied", rawAction: null },
    }));

    await waitFor(() => expect(screen.getByRole("alert"))
      .toHaveAttribute("data-error-code", "newer_save_failed"));
    expect(screen.getByLabelText("原始错误信息")).toHaveTextContent("newer destination denied");
  });
});
