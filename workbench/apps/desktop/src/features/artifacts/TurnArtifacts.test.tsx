import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactResource } from "../../local-backend/contracts";
import { initialTransferStationState } from "../../state/transfer-station/state";
import { LibraryProvider } from "../library/LibraryContext";
import type { TransferStationBinding } from "../transfer-station";
import { TurnArtifacts } from "./TurnArtifacts";
import type { Deliverable } from "./artifact-model";

afterEach(cleanup);
const file = (name: string): Deliverable => ({
  key: name,
  name,
  path: `/long/private/task/${name}`,
  turnId: "turn",
});

describe("TurnArtifacts", () => {
  it("previews through the original owner, hides absolute paths, and never invents unknown file sizes", () => {
    const onOpen = vi.fn();
    render(
      <TurnArtifacts
        deliverables={[file("工单.xlsx")]}
        draggable
        onOpenFilePath={onOpen}
      />,
    );
    expect(screen.getByRole("region", { name: "交付文件 1 个" })).toBeVisible();
    expect(screen.getByText("XLSX")).toBeVisible();
    expect(screen.queryByText(/long\/private/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ (B|KB|MB)/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开 工单.xlsx" }));
    fireEvent.click(screen.getByRole("button", { name: "预览产物 工单.xlsx" }));
    expect(onOpen.mock.calls).toEqual([
      ["/long/private/task/工单.xlsx"],
      ["/long/private/task/工单.xlsx"],
    ]);
  });

  it("shows three files initially and expands the full list without losing actions", () => {
    render(
      <TurnArtifacts
        deliverables={["a.pdf", "b.docx", "c.xlsx", "d.pptx"].map(file)}
        draggable
        onOpenFilePath={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("button", { name: /^预览产物/ })).toHaveLength(
      3,
    );
    fireEvent.click(screen.getByRole("button", { name: "查看其余 1 个文件" }));
    expect(
      screen.getByRole("button", { name: "预览产物 d.pptx" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "收起文件" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "收起文件" }));
    expect(
      screen.queryByRole("button", { name: "预览产物 d.pptx" }),
    ).not.toBeInTheDocument();
  });

  it("saves a right-clicked deliverable to the library as its linked file", async () => {
    const saveLibrary = renderInLibrary(file("工单.xlsx"));
    fireEvent.contextMenu(screen.getByRole("button", { name: "打开 工单.xlsx" }));
    expect(await screen.findByRole("menuitem", { name: "收藏" })).toBeVisible();
    // The file tree offers the same actions under the same names, in this order.
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "预览",
      "用默认程序打开",
      "打开方式…",
      "复制路径",
      "复制文件内容",
      "在文件夹中显示",
      "加入 Readlist",
      "收藏",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "加入 Readlist" }));
    await waitFor(() =>
      expect(saveLibrary).toHaveBeenCalledWith(
        { kind: "file", absolutePath: "/long/private/task/工单.xlsx" },
        false,
        undefined,
      ),
    );
  });

  it("does not offer to save a deliverable whose capture is incomplete", async () => {
    renderInLibrary({ ...file("草稿.md"), artifact: incompleteArtifact });
    fireEvent.contextMenu(screen.getByRole("button", { name: "打开 草稿.md" }));
    expect(await screen.findByRole("menuitem", { name: "预览" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "加入 Readlist" })).not.toBeInTheDocument();
  });
});

const incompleteArtifact: ArtifactResource = {
  id: "artifact-1", digest: "a".repeat(64), name: "草稿.md", size: 12,
  mimeType: "text/markdown", createdAt: 10,
  sourceRelativePath: "草稿.md", captureKind: "autoCreated",
  completionStatus: "incomplete", finalizedAt: 11,
  materializedPath: "/app-data/artifacts/thread-1/turn-1/artifact-1/草稿.md",
  provenance: {
    threadId: "thread-1", turnId: "turn-1", quickstartId: null,
    configVersion: null, skillReleases: [],
  },
};

function renderInLibrary(deliverable: Deliverable) {
  const saveLibrary = vi.fn(async () => {});
  const binding: TransferStationBinding = {
    state: { ...initialTransferStationState(), loadStatus: "ready" },
    actions: {
      add: vi.fn(),
      remove: vi.fn(),
      clear: vi.fn(),
      dismissFailure: vi.fn(),
      retry: vi.fn(),
      resolve: vi.fn(),
      saveLibrary,
    },
  };
  render(
    <LibraryProvider binding={binding} onOpenLibrary={vi.fn()} renderFilePreview={() => null}>
      <TurnArtifacts deliverables={[deliverable]} draggable onOpenFilePath={vi.fn()} />
    </LibraryProvider>,
  );
  return saveLibrary;
}
