import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { MeetingFileResource } from "../../../local-backend/meeting";
import { MeetingPreview } from "./MeetingPreview";

vi.mock("../../preview/DocumentPreview", () => ({
  DocumentPreview: ({ target }: { target: { name: string } }) => (
    <div aria-label={`预览内容：${target.name}`} />
  ),
}));

afterEach(cleanup);

describe("MeetingPreview", () => {
  it("keeps preview local, provides back/download, and exposes AI edit only for minutes", () => {
    const onBack = vi.fn();
    const onEdit = vi.fn();
    const onExport = vi.fn();
    const view = render(
      <MeetingPreview
        file={file("minutes")}
        onBack={onBack}
        onEdit={onEdit}
        onExport={onExport}
      />,
    );

    expect(screen.getByLabelText("预览内容：minutes.docx")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "AI 修改" }));
    fireEvent.click(screen.getByRole("button", { name: "下载文件" }));
    fireEvent.click(screen.getByRole("button", { name: "返回文件列表" }));
    expect(onEdit).toHaveBeenCalledOnce();
    expect(onExport).toHaveBeenCalledOnce();
    expect(onBack).toHaveBeenCalledOnce();

    view.rerender(
      <MeetingPreview
        file={file("transcript")}
        onBack={onBack}
        onEdit={onEdit}
        onExport={onExport}
      />,
    );
    expect(screen.queryByRole("button", { name: "AI 修改" })).not.toBeInTheDocument();
  });
});

function file(kind: "minutes" | "transcript"): MeetingFileResource {
  return {
    byteSize: 10,
    createdAtMs: 1,
    exportPath: `/trusted/${kind}.${kind === "minutes" ? "docx" : "md"}`,
    fileId: kind,
    kind,
    mimeType: kind === "minutes"
      ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      : "text/markdown",
    name: `${kind}.${kind === "minutes" ? "docx" : "md"}`,
    previewPath: `/trusted/${kind}.${kind === "minutes" ? "docx" : "md"}`,
  };
}
