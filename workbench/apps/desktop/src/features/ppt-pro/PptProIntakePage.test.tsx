// Boundary: Renderer tests for create-new PPT Pro intake interactions.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PptProFile, PptProTemplate } from "../../local-backend/ppt-pro/contracts";
import {
  DEFAULT_PPT_PRO_DRAFT,
  type PptProDraft,
} from "./ppt-pro-model";
import { PptProIntakePage } from "./PptProIntakePage";

const template: PptProTemplate = {
  id: "personal-template-1",
  kind: "personal",
  displayName: "机构灰白",
  sourceSha256: "a".repeat(64),
  sizeBytes: 1024,
  status: "ready",
  availableRoles: ["cover", "body"],
};
const file = (name: string): PptProFile => ({
  id: `file-${"b".repeat(64)}`,
  name,
  sha256: "c".repeat(64),
  sizeBytes: 42,
});

afterEach(cleanup);

function Harness({
  available = true,
  onPickReferences = async () => [],
  onImportReferences = async () => [],
  onChooseRevision,
  onReleaseReference,
  onSubmit = vi.fn(),
}: {
  available?: boolean;
  onPickReferences?: () => Promise<PptProFile[]>;
  onImportReferences?: (files: File[]) => Promise<PptProFile[]>;
  onChooseRevision?: () => void;
  onReleaseReference?: (fileId: string) => void;
  onSubmit?: (draft: PptProDraft) => Promise<void>;
}) {
  const [draft, setDraft] = useState(DEFAULT_PPT_PRO_DRAFT);
  return (
    <PptProIntakePage
      available={available}
      draft={draft}
      errors={{}}
      onDraftChange={setDraft}
      onImportReferences={onImportReferences}
      onChooseRevision={onChooseRevision}
      onPickReferences={onPickReferences}
      onReleaseReference={onReleaseReference}
      onSubmit={(otherRequirements) => onSubmit({ ...draft, otherRequirements })}
      templates={[template]}
    />
  );
}

describe("PptProIntakePage", () => {
  it("keeps the screenshot section order and supports exact-page priority", () => {
    render(<Harness />);
    expect(screen.getByText(
      "支持上传各类型格式文件，可从文件夹/微信直接拖入",
    )).toBeVisible();
    expect(screen.getByText(
      "1–4 页按整稿总页数；5 页及以上指正文页，默认另加封面、封底；目录、章节页仅在明确要求时另加",
    )).toBeVisible();
    expect(document.querySelector(".ppt-pro-composer .composer")).toBeInTheDocument();
    expect(screen.getAllByTestId("ppt-pro-section").map((section) =>
      section.getAttribute("aria-label"))).toEqual([
      "应用场景",
      "突出重点",
      "页数",
      "模板",
      "PPT 参考资料（可选）",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "10–20 页" }));
    expect(screen.getByRole("button", { name: "10–20 页" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(screen.getByLabelText("具体页数"), { target: { value: "18" } });
    expect(screen.getByLabelText("具体页数")).toHaveValue(18);
    expect(screen.getByRole("button", { name: "10–20 页" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    fireEvent.click(screen.getByRole("button", { name: "自适应" }));
    expect(screen.getByRole("button", { name: "自适应" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByLabelText("具体页数")).toHaveValue(null);
  });

  it("rejects a negative exact page count immediately", () => {
    render(<Harness />);
    const input = screen.getByLabelText("具体页数");

    fireEvent.change(input, { target: { value: "-1" } });

    expect(input).toHaveValue(null);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("具体页数需为 1–200 页的整数");
  });

  it("keeps reference PPTX separate from template selection and submits confirmed input", async () => {
    const onSubmit = vi.fn(async () => undefined);
    render(<Harness
      onPickReferences={async () => [file("行业资料.pptx")]}
      onSubmit={onSubmit}
    />);

    fireEvent.click(screen.getByRole("button", { name: "行业与公司研究" }));
    fireEvent.click(screen.getByRole("button", { name: "竞争格局" }));
    fireEvent.click(screen.getByRole("button", { name: "机构灰白" }));
    fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));
    await screen.findByText("行业资料.pptx");
    expect(screen.getByRole("button", { name: "机构灰白" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.change(screen.getByLabelText("其他要求"), {
      target: { value: "突出投资结论" },
    });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      scenario: "industryCompanyResearch",
      focuses: ["competitiveLandscape"],
      template: { type: "template", templateId: "personal-template-1" },
      referenceFiles: [expect.objectContaining({ name: "行业资料.pptx" })],
      otherRequirements: "突出投资结论",
    })));
  });

  it("reports and releases an unsupported file returned by the native picker", async () => {
    const onReleaseReference = vi.fn();
    render(<Harness
      onPickReferences={async () => [file("notes.txt")]}
      onReleaseReference={onReleaseReference}
    />);

    fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("不支持 .txt 格式");
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    expect(onReleaseReference).toHaveBeenCalledWith(file("notes.txt").id);
  });

  it("reports a native picker failure without discarding the current intake", async () => {
    render(<Harness onPickReferences={async () => {
      throw new Error("picker failed");
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "行业与公司研究" }));
    fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("无法选择参考资料，请重试");
    expect(screen.getByRole("button", { name: "行业与公司研究" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("rejects an unsupported reference drop without claiming it is not local", async () => {
    const unsupported = new File(["binary"], "source.rar", {
      type: "application/vnd.rar",
    });
    const onImportReferences = vi.fn(async () => []);
    render(<Harness onImportReferences={onImportReferences} />);

    fireEvent.drop(screen.getByRole("button", { name: "上传参考资料" }), {
      dataTransfer: {
        files: [unsupported],
        items: [],
        types: ["Files"],
      },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("不支持 .rar 格式");
    expect(screen.getByRole("alert")).not.toHaveTextContent("下载到本机");
    expect(onImportReferences).not.toHaveBeenCalled();
  });

  it("offers a non-blocking revision-route hint when a PPTX is used as reference", async () => {
    const onChooseRevision = vi.fn();
    render(<Harness
      onChooseRevision={onChooseRevision}
      onPickReferences={async () => [file("现有原稿.pptx")]}
    />);

    fireEvent.click(screen.getByRole("button", { name: "上传参考资料" }));
    const hint = await screen.findByRole("status", { name: "现有 PPT 路径提示" });
    expect(hint).toHaveTextContent("保留原稿并只修改其中几页");
    fireEvent.click(screen.getByRole("button", { name: "切换到修改现有 PPT" }));

    expect(onChooseRevision).toHaveBeenCalledOnce();
  });

  it("does not expose a model selector and disables send when PPT Pro is unavailable", () => {
    render(<Harness available={false} />);
    expect(screen.queryByText(/GPT|模型/u)).not.toBeInTheDocument();
    expect(screen.getByText("PPT Pro 当前不可用")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("accepts file drops exposed by Finder or WeChat as DataTransfer items", async () => {
    const dropped = new File(["research"], "微信行业资料.pdf", { type: "application/pdf" });
    const onImportReferences = vi.fn(async () => [file(dropped.name)]);
    render(<Harness onImportReferences={onImportReferences} />);

    const dropTarget = screen.getByRole("button", { name: "上传参考资料" });
    const transfer = {
      files: [],
      items: [{ kind: "file", getAsFile: () => dropped }],
      types: ["Files"],
      dropEffect: "none",
    };
    fireEvent.dragOver(dropTarget, { dataTransfer: transfer });
    expect(dropTarget).toHaveAttribute("data-drop-active", "true");
    expect(screen.getByText("松开即可添加")).toBeInTheDocument();
    fireEvent.drop(dropTarget, { dataTransfer: transfer });

    expect(await screen.findByText("微信行业资料.pdf")).toBeInTheDocument();
    expect(onImportReferences).toHaveBeenCalledWith([dropped]);
    expect(dropTarget).not.toHaveAttribute("data-drop-active");
  });

  it("explains when a dragged WeChat payload is not a file", async () => {
    render(<Harness />);
    const dropTarget = screen.getByRole("button", { name: "上传参考资料" });
    fireEvent.drop(dropTarget, {
      dataTransfer: { files: [], items: [], types: ["text/plain"] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "请从系统文件管理器或微信拖入文件或图片",
    );
  });
});
